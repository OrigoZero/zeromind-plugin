// The platform's egress proxy. Plain HTTP is forwarded; CONNECT is tunnelled,
// or with TLS=intercept opened with this proxy's own certificate authority
// (as ChatGPT's and Muse's egress do) and re-encrypted to the origin.
//
//   ALLOW  comma list of host suffixes, or "*" (default)
//   DENY   comma list of host suffixes refused even under ALLOW=*
//   TLS    "intercept" or "none" (default)
//   STATE  folder for ca.pem (read by the client) and hosts.json (what was asked)
//
// Every request is one log line; hosts.json lists each host asked for, in the
// order first asked, with whether it was allowed and how many times.

import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The proxy sits on an internal network (the client's) and an outside one; the
// internal network's resolver knows no outside names, so a name the system
// cannot find is asked of public resolvers.
const outside = new dns.Resolver();
outside.setServers(["1.1.1.1", "8.8.8.8"]);
function lookup(host, options, callback) {
  if (typeof options === "function") [callback, options] = [options, {}];
  dns.lookup(host, { family: 4, all: Boolean(options?.all) }, (error, address, family) => {
    if (!error) return callback(null, address, family);
    outside.resolve4(host, (failure, addresses) => {
      if (failure) return callback(failure);
      if (options?.all) return callback(null, addresses.map((a) => ({ address: a, family: 4 })));
      callback(null, addresses[0], 4);
    });
  });
}
process.on("SIGTERM", () => process.exit(0));

const list = (value) => (value ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const allow = list(process.env.ALLOW || "*");
const deny = list(process.env.DENY);
const intercept = process.env.TLS === "intercept";
const state = process.env.STATE || "/state";
mkdirSync(state, { recursive: true });

const matches = (host, entries) =>
  entries.some((entry) => {
    const name = entry.replace(/^\*?\./, "");
    return host === name || host.endsWith("." + name);
  });
const allowed = (host) => !matches(host, deny) && (allow.includes("*") || matches(host, allow));

const asked = new Map();
const note = (host, ok) => {
  const row = asked.get(host) ?? { host, allowed: ok, requests: 0 };
  row.requests++;
  asked.set(host, row);
  writeFileSync(join(state, "hosts.json"), JSON.stringify([...asked.values()], null, 2));
};
const started = Date.now();
const log = (...parts) => console.log(((Date.now() - started) / 1000).toFixed(1).padStart(7), ...parts);

// The authority, and a certificate per host it signs.
const ca = { key: join(state, "ca.key"), cert: join(state, "ca.pem") };
const leafKey = join(state, "leaf.key");
if (intercept && !existsSync(ca.cert)) {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3", "-subj", "/CN=Matrix egress proxy CA",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
    "-keyout", ca.key, "-out", ca.cert], { stdio: "ignore" });
  execFileSync("openssl", ["genrsa", "-out", leafKey, "2048"], { stdio: "ignore" });
}
const contexts = new Map();
function contextFor(host) {
  let context = contexts.get(host);
  if (context) return context;
  const base = join(state, `leaf-${host.replace(/[^a-z0-9.-]/g, "_")}`);
  const san = net.isIP(host) ? `IP:${host}` : `DNS:${host}`;
  writeFileSync(`${base}.ext`, `subjectAltName=${san}\nextendedKeyUsage=serverAuth\n`);
  execFileSync("openssl", ["req", "-new", "-key", leafKey, "-subj", `/CN=${host}`, "-out", `${base}.csr`], { stdio: "ignore" });
  execFileSync("openssl", ["x509", "-req", "-in", `${base}.csr`, "-CA", ca.cert, "-CAkey", ca.key, "-CAcreateserial",
    "-days", "2", "-extfile", `${base}.ext`, "-out", `${base}.pem`], { stdio: "ignore" });
  context = tls.createSecureContext({ key: readFileSync(leafKey), cert: readFileSync(`${base}.pem`) + readFileSync(ca.cert) });
  contexts.set(host, context);
  return context;
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url);
  } catch {
    res.writeHead(400);
    return res.end();
  }
  const host = url.hostname.toLowerCase();
  const ok = allowed(host);
  note(host, ok);
  if (!ok) {
    log("DENY HTTP", host, url.pathname);
    res.writeHead(403);
    return res.end("blocked by the egress allowlist\n");
  }
  const upstream = http.request(
    { host, lookup, port: url.port || 80, path: url.pathname + url.search, method: req.method, headers: req.headers },
    (answer) => {
      log("HTTP", host, url.pathname, answer.statusCode);
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    },
  );
  upstream.on("error", (error) => {
    log("ERR HTTP", host, error.code);
    res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
});

server.on("connect", (req, client, head) => {
  const [rawHost, rawPort] = (req.url ?? "").split(/:(?=\d+$)/);
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  const port = Number(rawPort) || 443;
  const ok = allowed(host);
  note(host, ok);
  client.on("error", () => {});
  if (!ok) {
    log("DENY CONNECT", `${host}:${port}`);
    return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  }
  if (!intercept) {
    const upstream = net.connect({ port, host, lookup }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", (error) => {
      log("ERR CONNECT", `${host}:${port}`, error.code);
      client.destroy();
    });
    upstream.on("close", () => client.destroy());
    log("CONNECT", `${host}:${port}`);
    return;
  }
  // Open the client's TLS with a certificate this proxy's authority signed,
  // then speak TLS to the origin and pass the plain bytes between them.
  client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length) client.unshift(head);
  const opened = new tls.TLSSocket(client, {
    isServer: true,
    secureContext: contextFor(host),
    ALPNProtocols: ["http/1.1"],
  });
  opened.on("error", (error) => log("ERR TLS client", host, error.code ?? error.message));
  const origin = tls.connect({ host, port, lookup, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ["http/1.1"] });
  origin.on("secureConnect", () => log("INTERCEPT", `${host}:${port}`));
  origin.on("error", (error) => {
    log("ERR TLS origin", `${host}:${port}`, error.code ?? error.message);
    opened.destroy();
  });
  opened.pipe(origin);
  origin.pipe(opened);
  opened.on("close", () => origin.destroy());
  origin.on("close", () => opened.destroy());
});

server.listen(3128, "0.0.0.0", () =>
  log(`proxy up allow=${allow.join(",")} deny=${deny.join(",") || "-"} tls=${intercept ? "intercept" : "tunnel"}`),
);
