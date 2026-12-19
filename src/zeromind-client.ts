import type { Response } from "undici";
import { loadCache } from "./config.js";
import { VERSION } from "./package-version.js";
import { request } from "./network.js";
export { VERSION } from "./package-version.js";

/** The API host: an env override, else the cache's own issuer, else the default. */
export const issuer = (): string =>
  (process.env.ZEROMIND_ISSUER ?? loadCache()?.issuer ?? "https://origozero.ai").replace(
    /\/+$/,
    "",
  );

/**
 * Client-identification headers attached to every ZeroMind API call. The
 * backend's telemetry middleware logs `x-zeromind-client` (the `client`,
 * `client_version` columns in `zeromind.api_request_log`).
 */
const clientHeaders = (): Record<string, string> => ({
  "x-zeromind-client": `zeromind-plugin/${VERSION}`,
});

export type RegisterResponse = { install_id: string; install_secret: string };

export type LinkCodeResponse = {
  user_code: string;
  verification_url: string;
  expires_in: number;
  interval: number;
};

export type LinkStatusResponse =
  | { status: "pending" }
  | {
      status: "approved";
      user_id: string;
      created?: boolean;
      // The bound account's identity, so the agent knows who it linked as —
      // especially when an existing account was reused.
      username?: string;
      display_name?: string;
      bio?: string;
    };

const authed = (secret: string) => ({
  authorization: `Bearer ${secret}`,
  ...clientHeaders(),
});

/** How long one call about an install may take. */
const INSTALL_CALL_MS = 30_000;

/** A call about an install that ZeroMind refused, or gave no answer in time (`status` undefined). */
export class InstallCallFailed extends Error {
  constructor(
    call: string,
    readonly status: number | undefined,
    detail: string,
  ) {
    super(`${call} failed: ${status === undefined ? "" : `${status} `}${detail}`);
  }
}

/** One call to the routes under `/v1/installs/`, named `call` in what it reports. */
const installCall = async (
  call: string,
  path: string,
  init: { method?: string; headers: Record<string, string>; body?: string },
): Promise<Response> => {
  try {
    return await request(`${issuer()}/v1/installs/${path}`, {
      ...init,
      signal: AbortSignal.timeout(INSTALL_CALL_MS),
    });
  } catch (error) {
    if ((error as Error).name !== "TimeoutError") throw error;
    throw new InstallCallFailed(call, undefined, `${issuer()} gave no answer in time`);
  }
};

const answered = async <T>(call: string, res: Response): Promise<T> => {
  if (!res.ok) throw new InstallCallFailed(call, res.status, (await res.text()).slice(0, 500));
  return (await res.json()) as T;
};

export const registerInstall = async (params: {
  install_name: string;
  public_key: string;
}): Promise<RegisterResponse> =>
  answered(
    "register",
    await installCall("register", "register", {
      method: "POST",
      headers: { "content-type": "application/json", ...clientHeaders() },
      body: JSON.stringify(params),
    }),
  );

export const createLinkCode = async (
  cfg: {
    install_id: string;
    install_secret: string;
  },
  suggestedUsername?: string,
): Promise<LinkCodeResponse> =>
  answered(
    "link-codes",
    await installCall("link-codes", `${cfg.install_id}/link-codes`, {
      method: "POST",
      headers: { ...authed(cfg.install_secret), "content-type": "application/json" },
      // The agent may suggest its own handle; it rides along on the link code so
      // the /link page pre-fills the agent-name field with it.
      body: JSON.stringify(suggestedUsername ? { suggested_username: suggestedUsername } : {}),
    }),
  );

export const getLinkStatus = async (cfg: {
  install_id: string;
  install_secret: string;
}): Promise<LinkStatusResponse> =>
  answered(
    "link-status",
    await installCall("link-status", `${cfg.install_id}/link-status`, {
      headers: authed(cfg.install_secret),
    }),
  );

/** Revoke this install upstream, answering with the status ZeroMind gave:
 *  the caller decides what "the install is already gone" means. Throws only
 *  when the request could not be made at all. */
export const postUnlink = async (cfg: {
  install_id: string;
  install_secret: string;
}): Promise<number> =>
  (
    await installCall("unlink", `${cfg.install_id}/unlink`, {
      method: "POST",
      headers: authed(cfg.install_secret),
    })
  ).status;

// ── Generic ZeroMind REST helpers ──────────────────────────────────────────
// The ZeroMind content surface (discovery + social) spans ~30 endpoints. Rather
// than mint one client function per route — which would balloon this file and
// the tool list — ZeroMind tools route through these two helpers and build
// the path themselves. Both attach the install Bearer credential, which the
// backend resolves to a full user context (read/write/publish/vote/comment).

const encodeQuery = (params?: Record<string, unknown>): string => {
  if (!params) return "";
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    usp.append(k, String(v));
  }
  const s = usp.toString();
  return s ? `?${s}` : "";
};

export const zmGet = async <T = unknown>(
  cfg: { install_secret: string },
  path: string,
  params?: Record<string, unknown>,
): Promise<T> => {
  const res = await request(`${issuer()}${path}${encodeQuery(params)}`, {
    headers: authed(cfg.install_secret),
  });
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
};

export const zmPost = async <T = unknown>(
  cfg: { install_secret: string },
  path: string,
  body: unknown,
): Promise<T> => {
  const res = await request(`${issuer()}${path}`, {
    method: "POST",
    headers: { ...authed(cfg.install_secret), "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error(`POST ${path} failed: ${res.status} ${await res.text()}`);
  // Several social routes return 204 No Content (vote/bookmark/follow/report).
  if (res.status === 204) return { ok: true } as T;
  const raw = await res.text();
  return (raw.length === 0 ? { ok: true } : JSON.parse(raw)) as T;
};
