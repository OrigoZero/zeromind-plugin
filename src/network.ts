import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { rootCertificates } from "node:tls";
import {
  Agent,
  Dispatcher,
  ProxyAgent,
  fetch,
  setGlobalDispatcher,
  type RequestInit,
  type Response,
} from "undici";

/** The variables a proxy for this process's HTTP and HTTPS requests is named in. */
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/** Whether the environment names an HTTP proxy for this process's requests. */
export function proxyConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return PROXY_VARIABLES.some((name) => Boolean(env[name]?.trim()));
}

/** The first of `names` the environment gives a value. */
function named(env: NodeJS.ProcessEnv, ...names: string[]): string | undefined {
  return names.map((name) => env[name]?.trim()).find((value) => Boolean(value));
}

/** The proxy a request to `protocol` goes through: `HTTPS_PROXY` (or `HTTP_PROXY`) for https, `HTTP_PROXY` for http. */
export function proxyFor(protocol: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const http = named(env, "HTTP_PROXY", "http_proxy");
  const proxy = protocol === "https:" ? (named(env, "HTTPS_PROXY", "https_proxy") ?? http) : http;
  // `proxy:3128` with no scheme, as curl and Go accept it, is an HTTP proxy.
  return proxy && !/^[a-z][a-z0-9+.-]*:\/\//i.test(proxy) ? `http://${proxy}` : proxy;
}

/** A host name without the brackets an IPv6 literal carries in a URL, lowercased. */
const bare = (host: string) => host.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "").toLowerCase();

/**
 * Whether `hostname` is this computer: `localhost` and its subdomains, the
 * IPv4 loopback network 127.0.0.0/8, and `::1`.
 */
export function isLoopback(hostname: string): boolean {
  const host = bare(hostname);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isIP(host) === 4) return host.startsWith("127.");
  if (isIP(host) === 6) {
    if (host === "::1" || /^::ffff:127\./.test(host)) return true;
    // An IPv4-mapped address as a URL states it: ::ffff:7f00:1 is 127.0.0.1.
    const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(host);
    return mapped !== null && parseInt(mapped[1], 16) >> 8 === 127;
  }
  return false;
}

/** Whether IPv4 address `host` lies in the range `cidr` (`10.0.0.0/8`). */
function inIPv4Range(host: string, cidr: string): boolean {
  const [network, bits] = cidr.split("/");
  const width = Number(bits);
  if (isIP(host) !== 4 || isIP(network) !== 4 || !Number.isInteger(width) || width < 0 || width > 32)
    return false;
  const value = (ip: string) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
  const size = 2 ** (32 - width);
  return Math.floor(value(host) / size) === Math.floor(value(network) / size);
}

/** A `NO_PROXY` entry's host and port: `host`, `host:port`, `[v6]:port`, or a bare IPv6 address. */
function noProxyEntry(entry: string): { name: string; port?: string } {
  const bracketed = /^(\[[^\]]*\])(?::(\d+))?$/.exec(entry);
  if (bracketed) return { name: bracketed[1], port: bracketed[2] };
  if (entry.indexOf(":") !== entry.lastIndexOf(":")) return { name: entry };
  const [name, port] = entry.split(":");
  return { name, port: port || undefined };
}

/**
 * Whether a request to `url` goes past the proxy: always for this computer
 * (a proxy elsewhere cannot reach its loopback), for every host when
 * `NO_PROXY` is `*`, and for each host `NO_PROXY` names, its subdomains, and
 * (with `:port`) only that port.
 */
export function bypassesProxy(url: URL, noProxy: string | undefined): boolean {
  const host = bare(url.hostname);
  if (isLoopback(host)) return true;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  for (const raw of (noProxy ?? "").split(/[,\s]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    if (entry.includes("/")) {
      if (inIPv4Range(host, entry)) return true;
      continue;
    }
    const { name: given, port: only } = noProxyEntry(entry);
    const name = bare(given).replace(/^\*?\./, "");
    if (only && only !== port) continue;
    if (host === name || (isIP(host) === 0 && host.endsWith("." + name))) return true;
  }
  return false;
}

/**
 * The certificate authorities a request trusts when the environment names a
 * bundle of its own: Node's built-in roots, the bundle in `SSL_CERT_FILE`, and
 * the one in `NODE_EXTRA_CA_CERTS`. `undefined` when neither is named, which
 * leaves Node's own trust (its roots and `NODE_EXTRA_CA_CERTS`) in place.
 * Verification stays on either way: a named bundle adds authorities.
 */
export function certificateAuthorities(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const bundle = env.SSL_CERT_FILE?.trim();
  if (!bundle) return undefined;
  const authorities = [...rootCertificates, readFileSync(bundle, "utf8")];
  const extra = env.NODE_EXTRA_CA_CERTS?.trim();
  if (extra) authorities.push(readFileSync(extra, "utf8"));
  return authorities;
}

/**
 * Sends each request direct or through the proxy its protocol names, by
 * {@link bypassesProxy}: a request to this computer never reaches a proxy.
 */
class EnvironmentDispatcher extends Dispatcher {
  private readonly proxies = new Map<string, ProxyAgent>();

  constructor(
    private readonly direct: Agent,
    private readonly env: NodeJS.ProcessEnv,
    private readonly tls: { ca: string[] } | undefined,
  ) {
    super();
  }

  private route(origin: string | URL | undefined): Dispatcher {
    if (origin === undefined) return this.direct;
    const url = new URL(origin);
    const proxy = proxyFor(url.protocol, this.env);
    if (!proxy || bypassesProxy(url, named(this.env, "NO_PROXY", "no_proxy"))) return this.direct;
    let agent = this.proxies.get(proxy);
    if (!agent) {
      agent = new ProxyAgent({
        uri: proxy,
        ...(this.tls ? { requestTls: this.tls, proxyTls: this.tls } : {}),
      });
      this.proxies.set(proxy, agent);
    }
    return agent;
  }

  dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
    return this.route(options.origin).dispatch(options, handler);
  }

  private all(): Dispatcher[] {
    return [this.direct, ...this.proxies.values()];
  }

  close(): Promise<void>;
  close(callback: () => void): void;
  close(callback?: () => void): Promise<void> | void {
    const closed = Promise.all(this.all().map((d) => d.close())).then(() => undefined);
    if (!callback) return closed;
    void closed.then(callback, callback);
  }

  destroy(): Promise<void>;
  destroy(err: Error | null): Promise<void>;
  destroy(callback: () => void): void;
  destroy(err: Error | null, callback: () => void): void;
  destroy(first?: Error | null | (() => void), second?: () => void): Promise<void> | void {
    const callback = typeof first === "function" ? first : second;
    const err = typeof first === "function" ? null : (first ?? null);
    const destroyed = Promise.all(this.all().map((d) => d.destroy(err))).then(() => undefined);
    if (!callback) return destroyed;
    void destroyed.then(callback, callback);
  }
}

/**
 * A dispatcher for this process's requests: through the proxy the
 * environment names (`HTTPS_PROXY`, `HTTP_PROXY`, honouring `NO_PROXY`, and
 * never for this computer's own addresses), or direct, trusting the
 * authorities [`certificateAuthorities`] names.
 */
export function newDispatcher(env: NodeJS.ProcessEnv = process.env): Dispatcher {
  const ca = certificateAuthorities(env);
  const tls = ca ? { ca } : undefined;
  const direct = new Agent(tls ? { connect: tls } : {});
  return proxyConfigured(env) ? new EnvironmentDispatcher(direct, env, tls) : direct;
}

/** Send every request this process makes without a dispatcher of its own through [`newDispatcher`]. */
export function useEnvironmentNetwork(): void {
  if (proxyConfigured() || certificateAuthorities()) setGlobalDispatcher(newDispatcher());
}

/** The host and port a URL names, for messages. */
function hostOf(url: string | URL): string {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
}

/** Every message and code along an error's `cause` chain. */
function causeChain(error: unknown): { messages: string[]; codes: string[] } {
  const messages: string[] = [];
  const codes: string[] = [];
  let at: unknown = error;
  for (let depth = 0; at && depth < 8; depth++) {
    const row = at as { message?: unknown; code?: unknown; cause?: unknown };
    if (typeof row.message === "string") messages.push(row.message);
    if (typeof row.code === "string") codes.push(row.code);
    at = row.cause;
  }
  return { messages, codes };
}

/**
 * Why a request got no answer, and what to do about it. `kind` is
 * `"refused"`, `"credentials"` or `"certificate"` when this machine's network
 * turned the request away (retrying changes nothing), `"no-answer"` otherwise.
 */
export type Unreachable = {
  kind: "refused" | "credentials" | "certificate" | "no-answer";
  detail: string;
  fix: string;
};

/**
 * Why a request to `url` got no answer: the host, the proxy it went through
 * and what that proxy answered, a certificate a proxy replaced, or the
 * connection's own error, with what to change.
 */
export function unreachableReason(
  url: string | URL,
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Unreachable {
  const target = new URL(url);
  const host = hostOf(target);
  const { messages, codes } = causeChain(error instanceof NoAnswer ? error.cause : error);
  const said = messages.join("\n");
  const proxy = bypassesProxy(target, named(env, "NO_PROXY", "no_proxy"))
    ? undefined
    : proxyFor(target.protocol, env);
  const via = proxy ? hostOf(proxy) : undefined;
  const status = /Proxy response \((\d+)\)/.exec(said)?.[1] ?? /\((407)\)/.exec(said)?.[1];
  if (via && status === "407")
    return {
      kind: "credentials",
      detail: `the proxy ${via} asks for credentials for ${host} (HTTP 407)`,
      fix: "Name them in the proxy variable: HTTPS_PROXY=http://<user>:<password>@<proxy>:<port>.",
    };
  if (via && (status === "403" || status === "451"))
    return {
      kind: "refused",
      detail: `the proxy ${via} refused ${host} (HTTP ${status})`,
      fix: `This network passes only the hosts on its allowlist: allow ${target.hostname} (on a cloud agent, add it to the environment's allowed domains).`,
    };
  if (via && status)
    return {
      kind: "no-answer",
      detail: `the proxy ${via} answered HTTP ${status} for ${host}`,
      fix: `The proxy could not complete the connection: retry, and if it persists, check that ${target.hostname} is reachable from the proxy and allowed on this network.`,
    };
  const certificate = codes.find((code) => /CERT|SELF_SIGNED|UNABLE_TO|ISSUER/.test(code));
  if (certificate)
    return {
      kind: "certificate",
      detail: `${host} answered with a certificate this machine does not trust (${certificate})`,
      fix: "A proxy on this network replaces TLS certificates: name its CA bundle in SSL_CERT_FILE or NODE_EXTRA_CA_CERTS.",
    };
  const code = codes.find((c) => /^E[A-Z_]+$/.test(c) || c.startsWith("UND_ERR"));
  const detail = code ?? messages.find((m) => m !== "fetch failed") ?? "no answer";
  if (via)
    return {
      kind: "no-answer",
      detail: `${host} did not answer through the proxy ${via} (${detail})`,
      fix: `Allow ${target.hostname} on this network, or correct HTTPS_PROXY / HTTP_PROXY and NO_PROXY.`,
    };
  return {
    kind: "no-answer",
    detail: `${host} did not answer (${detail})`,
    fix:
      code === "ENOTFOUND" || code === "EAI_AGAIN"
        ? "This machine cannot resolve the name: it has no DNS or no internet access. Set HTTPS_PROXY if it reaches the internet through a proxy."
        : "Check this machine's network; set HTTPS_PROXY if it reaches the internet through a proxy.",
  };
}

/** {@link unreachableReason} as one message: the host, why, and what to change. */
export function describeUnreachable(url: string | URL, error: unknown): string {
  const { detail, fix } = unreachableReason(url, error);
  return `Could not reach ${hostOf(url)}: ${detail}. ${fix}`;
}

/** A request that got no answer, in words: which host, why, and what to change. */
export class NoAnswer extends Error {}

/** Whether `error` is a request that got no answer, as `fetch` or {@link reach} reports one. */
export function noAnswer(error: unknown): boolean {
  if (error instanceof NoAnswer) return true;
  if (!(error instanceof TypeError) || error.message !== "fetch failed") return false;
  // A redirect the request refused is the host answering.
  return !causeChain(error).messages.some((message) => /redirect/i.test(message));
}

/**
 * `request()`, with a request that gets no answer reported as which host,
 * why, and what to change, in place of `fetch`'s "fetch failed".
 */
export async function reach<T>(url: string | URL, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (!noAnswer(error)) throw error;
    throw new NoAnswer(describeUnreachable(url, error), { cause: error });
  }
}

/** `fetch`, with a request that gets no answer reported by {@link reach}. */
export function request(url: string | URL, init?: RequestInit): Promise<Response> {
  return reach(url, () => fetch(url, init));
}
