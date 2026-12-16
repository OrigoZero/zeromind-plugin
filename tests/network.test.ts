import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetch, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import {
  bypassesProxy,
  certificateAuthorities,
  isLoopback,
  newDispatcher,
  noAnswer,
  proxyConfigured,
  unreachableReason,
} from "../src/network.js";
import { LocalEngineClient } from "../src/local-engine.js";
import { describeRendererCheckFailure, launchableEngine } from "../src/engine-launch.js";

// An engine start checks this computer and puts back what the engine lacks;
// here it is counted, so no test runs the system's package manager.
const repairs = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/runtime-repair.js", async (original) => ({
  ...(await original<typeof import("../src/runtime-repair.js")>()),
  repairRuntime: async () => {
    repairs.count++;
    return undefined;
  },
}));

let dir: string;
const saved: Record<string, string | undefined> = {};
const VARS = ["ZEROMIND_CONFIG_DIR", "ZEROMIND_ISSUER", "ZERO_ENGINE_DIR", "ZERO_ENGINE_BIN"];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-network-"));
  for (const name of VARS) saved[name] = process.env[name];
});

afterEach(() => {
  for (const name of VARS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A stand-in target, and a stand-in proxy that records each CONNECT. The proxy
 * tunnels a CONNECT for the host name `target.test` to the target, answers
 * each host in `refuse` with its status, and drops every other tunnel without an
 * answer, the way a proxy that cannot reach a host does.
 */
async function startProxy(
  refuse: Record<string, number> = {},
): Promise<{ servers: Server[]; url: string; targetPort: number; seen: string[] }> {
  const seen: string[] = [];
  const target = createServer((req, res) => res.end(`target saw ${req.url}`));
  const proxy = createServer((_req, res) => res.end("plain request"));
  proxy.on("connect", (req, client, head) => {
    seen.push(req.url ?? "");
    const [host, port] = (req.url ?? "").split(":");
    if (refuse[host]) return client.end(`HTTP/1.1 ${refuse[host]} Refused\r\n\r\n`);
    if (host !== "target.test") return client.destroy();
    const upstream = connect(Number(port), "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  for (const server of [target, proxy])
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const port = (server: Server) => (server.address() as { port: number }).port;
  return { servers: [target, proxy], url: `http://127.0.0.1:${port(proxy)}`, targetPort: port(target), seen };
}

it("sends a request through the proxy the environment names, and past it for NO_PROXY", async () => {
  const proxy = await startProxy();
  try {
    for (let round = 0; round < 2; round++) {
      const env = { HTTP_PROXY: proxy.url, NO_PROXY: "localhost" };
      expect(proxyConfigured(env)).toBe(true);
      const answer = await fetch(`http://target.test:${proxy.targetPort}/path-${round}`, {
        dispatcher: newDispatcher(env),
        signal: AbortSignal.timeout(10000),
      });
      expect(await answer.text()).toBe(`target saw /path-${round}`);
      expect(proxy.seen.at(-1)).toBe(`target.test:${proxy.targetPort}`);
      const before = proxy.seen.length;
      // Named in NO_PROXY, the host is looked up here, where it does not exist.
      await expect(
        fetch(`http://target.test:${proxy.targetPort}/`, {
          dispatcher: newDispatcher({ ...env, NO_PROXY: "localhost,.test" }),
          signal: AbortSignal.timeout(10000),
        }),
      ).rejects.toThrow();
      expect(proxy.seen.length).toBe(before);
    }
    expect(proxyConfigured({})).toBe(false);
  } finally {
    for (const server of proxy.servers) server.close();
  }
});

it("reaches this computer directly whatever NO_PROXY says, and fails fast where nothing listens (#96)", async () => {
  const proxy = await startProxy();
  const dead = createServer();
  await new Promise<void>((ready) => dead.listen(0, "127.0.0.1", ready));
  const deadPort = (dead.address() as { port: number }).port;
  await new Promise<void>((closed) => dead.close(() => closed()));
  try {
    for (const noProxy of [undefined, "localhost", "example.com"]) {
      const env = { HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, ...(noProxy ? { NO_PROXY: noProxy } : {}) };
      for (const host of ["127.0.0.1", "localhost"]) {
        const answer = await fetch(`http://${host}:${proxy.targetPort}/engine`, {
          dispatcher: newDispatcher(env),
          signal: AbortSignal.timeout(5000),
        });
        expect(await answer.text()).toBe("target saw /engine");
      }
      const started = Date.now();
      await expect(
        fetch(`http://127.0.0.1:${deadPort}/engine/mcp`, {
          method: "POST",
          body: "{}",
          dispatcher: newDispatcher(env),
          signal: AbortSignal.timeout(5000),
        }),
      ).rejects.toThrow(/fetch failed/);
      expect(Date.now() - started).toBeLessThan(2000);
    }
    expect(proxy.seen).toEqual([]);
  } finally {
    for (const server of proxy.servers) server.close();
  }
});

it("a local engine's call answers behind a proxy that cannot reach this computer (#96)", async () => {
  const proxy = await startProxy();
  const engine = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { id } = JSON.parse(body) as { id: number };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "2" }] } }));
    });
  });
  await new Promise<void>((ready) => engine.listen(0, "127.0.0.1", ready));
  const previous = getGlobalDispatcher();
  setGlobalDispatcher(newDispatcher({ HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url }));
  try {
    const client = new LocalEngineClient({
      name: "probe",
      pid: process.pid,
      keeper: process.pid,
      port: (engine.address() as { port: number }).port,
      token: "t",
      softwareRendering: true,
      log: "/dev/null",
      startedAt: new Date().toISOString(),
    });
    for (let round = 0; round < 2; round++)
      expect((await client.callTool("execute", { code: "return 1 + 1" })).text).toBe("2");
    expect(proxy.seen).toEqual([]);
  } finally {
    setGlobalDispatcher(previous);
    engine.close();
    for (const server of proxy.servers) server.close();
  }
});

it("prints no warning of its own when a proxy is named (#100)", async () => {
  const warnings: string[] = [];
  const listen = (warning: Error) => warnings.push(warning.message);
  process.on("warning", listen);
  const proxy = await startProxy();
  try {
    const dispatcher = newDispatcher({ HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, NO_PROXY: "localhost" });
    await (await fetch(`http://target.test:${proxy.targetPort}/`, { dispatcher })).text();
    await dispatcher.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(warnings).toEqual([]);
  } finally {
    process.off("warning", listen);
    for (const server of proxy.servers) server.close();
  }
});

it("names the host a proxy refused, the proxy's answer, and what to allow (#99)", async () => {
  const proxy = await startProxy({ "origozero.test": 403, "auth.test": 407, "down.test": 502 });
  try {
    const env = { HTTPS_PROXY: proxy.url };
    const url = "https://origozero.test/engine/updates/releases.linux.json";
    const error = await fetch(url, { dispatcher: newDispatcher(env), signal: AbortSignal.timeout(5000) }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(noAnswer(error)).toBe(true);
    const reason = unreachableReason(url, error, env);
    expect(reason.kind).toBe("refused");
    expect(reason.detail).toBe(`the proxy ${proxy.url.replace("http://", "")} refused origozero.test (HTTP 403)`);
    expect(reason.fix).toContain("allow origozero.test");
    expect(reason.fix).toContain("allowed domains");
    // A host that does not answer is told apart from one the network refused.
    const silent = unreachableReason(
      "https://origozero.test/",
      Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) }),
      {},
    );
    expect(silent).toMatchObject({ kind: "no-answer", detail: "origozero.test did not answer (ECONNRESET)" });
    const answered = async (host: string) =>
      unreachableReason(
        `https://${host}/`,
        await fetch(`https://${host}/`, { dispatcher: newDispatcher(env), signal: AbortSignal.timeout(5000) }).then(
          () => undefined,
          (e: unknown) => e,
        ),
        env,
      );
    // A proxy that asks for credentials, or could not reach the host, is not an allowlist.
    expect(await answered("auth.test")).toMatchObject({ kind: "credentials" });
    expect((await answered("auth.test")).fix).toContain("HTTPS_PROXY=http://<user>:<password>@");
    const down = await answered("down.test");
    expect(down).toMatchObject({ kind: "no-answer" });
    expect(down.detail).toContain("answered HTTP 502 for down.test");
    expect(down.fix).not.toContain("allowlist: allow");
    // A proxy named without a scheme is an HTTP proxy.
    const bareEnv = { HTTPS_PROXY: proxy.url.replace("http://", "") };
    const refusedBare = await fetch("https://origozero.test/", {
      dispatcher: newDispatcher(bareEnv),
      signal: AbortSignal.timeout(5000),
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(unreachableReason("https://origozero.test/", refusedBare, bareEnv).kind).toBe("refused");
  } finally {
    for (const server of proxy.servers) server.close();
  }
});

it("a redirect the request refused is an answer, not a host that did not answer", async () => {
  const redirect = createServer((_req, res) => {
    res.writeHead(302, { location: "/elsewhere" });
    res.end();
  });
  await new Promise<void>((ready) => redirect.listen(0, "127.0.0.1", ready));
  try {
    const url = `http://127.0.0.1:${(redirect.address() as { port: number }).port}/`;
    const error = await fetch(url, { redirect: "error" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(noAnswer(error)).toBe(false);
  } finally {
    redirect.close();
  }
});

it("a local engine that does not answer says why at once (#96)", async () => {
  const dead = createServer();
  await new Promise<void>((ready) => dead.listen(0, "127.0.0.1", ready));
  const port = (dead.address() as { port: number }).port;
  await new Promise<void>((closed) => dead.close(() => closed()));
  const client = new LocalEngineClient({
    name: "probe",
    pid: process.pid,
    keeper: process.pid,
    port,
    token: "t",
    softwareRendering: true,
    log: "/tmp/local-engine.log",
    startedAt: "",
  });
  const started = Date.now();
  await expect(client.callTool("execute", { code: "return 1" })).rejects.toThrow(
    `The local engine "probe" did not answer: 127.0.0.1:${port} did not answer (ECONNREFUSED)`,
  );
  expect(Date.now() - started).toBeLessThan(2000);
});

it("decides which hosts go past the proxy", () => {
  const past = (url: string, noProxy?: string) => bypassesProxy(new URL(url), noProxy);
  for (const loopback of ["http://127.0.0.1:1/", "http://127.4.5.6/", "http://localhost/", "http://a.localhost/", "http://[::1]:8/"])
    expect(past(loopback)).toBe(true);
  expect(past("https://origozero.ai/")).toBe(false);
  expect(past("https://origozero.ai/", "*")).toBe(true);
  expect(past("https://api.origozero.ai/", "origozero.ai")).toBe(true);
  expect(past("https://api.origozero.ai/", ".origozero.ai")).toBe(true);
  expect(past("https://api.origozero.ai/", "*.origozero.ai")).toBe(true);
  expect(past("https://notorigozero.ai/", "origozero.ai")).toBe(false);
  expect(past("https://origozero.ai/", "origozero.ai:8443")).toBe(false);
  expect(past("https://origozero.ai:8443/", "origozero.ai:8443")).toBe(true);
  expect(past("http://10.0.0.5/", "10.0.0.5")).toBe(true);
  expect(past("http://110.0.0.5/", "0.0.5")).toBe(false);
  expect(past("http://[fd00::1]:80/", "fd00::1")).toBe(true);
  expect(isLoopback("128.0.0.1")).toBe(false);
  expect(past("http://[::ffff:127.0.0.1]:8/")).toBe(true);
  expect(past("http://[::ffff:128.0.0.1]:8/")).toBe(false);
  expect(past("http://localhost.:8/")).toBe(true);
  expect(past("http://10.2.3.4/", "10.0.0.0/8")).toBe(true);
  expect(past("http://11.2.3.4/", "10.0.0.0/8")).toBe(false);
  expect(past("http://172.17.0.9/", "localhost,172.16.0.0/12")).toBe(true);
});

it("adds a named certificate bundle to the built-in authorities and keeps verification", () => {
  const bundle = join(dir, "proxy-ca.pem");
  writeFileSync(bundle, "-----BEGIN CERTIFICATE-----\nproxy\n-----END CERTIFICATE-----\n");
  expect(certificateAuthorities({})).toBeUndefined();
  const authorities = certificateAuthorities({ SSL_CERT_FILE: bundle })!;
  expect(authorities.length).toBe(rootCertificates.length + 1);
  expect(authorities.at(-1)).toContain("proxy");
});

it("launches the installed engine, naming why, when the release feed cannot be read", async () => {
  process.env.ZEROMIND_CONFIG_DIR = join(dir, "config");
  process.env.ZERO_ENGINE_DIR = join(dir, "engines");
  delete process.env.ZERO_ENGINE_BIN;
  // A loopback port nothing listens on.
  process.env.ZEROMIND_ISSUER = "http://127.0.0.1:9";
  mkdirSync(process.env.ZERO_ENGINE_DIR, { recursive: true });
  writeFileSync(
    join(process.env.ZERO_ENGINE_DIR, "current.json"),
    JSON.stringify({ binary: process.execPath, version: "0.0.1", platform: "test", sha256: "00" }),
  );
  repairs.count = 0;
  for (let round = 0; round < 2; round++) {
    const lines: string[] = [];
    expect(await launchableEngine(undefined, (line) => lines.push(line))).toBe(process.execPath);
    expect(lines.join("\n")).toMatch(/Could not check for a newer engine \(.+\); launching the installed 0\.0\.1\./);
  }
  // Each start checked what the engine needs from this computer.
  expect(repairs.count).toBe(2);
});

it("names the glibc an engine needs when the loader refuses it", () => {
  const message = describeRendererCheckFailure(
    "native: /lib/x86_64-linux-gnu/libm.so.6: version `GLIBC_2.43' not found (required by native)",
  );
  expect(message).toContain("it needs glibc 2.43 or newer");
  expect(describeRendererCheckFailure("adapter refused")).toContain("Headless renderer check failed: adapter refused");
});
