// A guest: the ZeroMind identity this CLI makes for a computer where nobody
// has signed in, so `zero new` makes a real world in ZeroMind and `zero
// publish` hands back a link anyone can play, with no account. ZeroMind holds
// a guest to its limits (a few worlds, a lifetime, a small credit grant) and
// turns it into an account when someone claims its world.
//
// The guest's session lives in `guest.json` beside the CLI's other state,
// readable by this user only, and is reused until it nears its end.

import { createHash } from "node:crypto";
import { issuer } from "./zeromind-client.js";
import { readState, saveState } from "./cli-state.js";
import type { RequestInit, Response } from "undici";
import { noAnswer, request, unreachableReason } from "./network.js";
import { VERSION } from "./package-version.js";

const FILE = "guest.json";

/** A guest this CLI holds. */
export type Guest = {
  issuer: string;
  user_id: string;
  session_token: string;
  expires_at: string;
};

/** ZeroMind did not answer, answered as broken, or makes no guests: the CLI works without it. */
export class ZeroMindUnavailable extends Error {}

/** A refusal ZeroMind gave a guest, by the name of the limit (`worlds`, `visibility`, `mint_rate`, ...). */
export class GuestRefused extends Error {
  constructor(
    message: string,
    readonly limit: string | undefined,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A guest close to its end is not reused: its worlds would end with it. */
const REUSE_MARGIN_MS = 24 * 3600 * 1000;

const headers = (token?: string): Record<string, string> => ({
  "content-type": "application/json",
  "x-zeromind-client": `zeromind-plugin/${VERSION}`,
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

type ErrorBody = {
  error?: { code?: string; message?: string; details?: Record<string, unknown> };
};

async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  try {
    return ((await response.json()) as ErrorBody).error;
  } catch {
    return undefined;
  }
}

/** One call to ZeroMind; a call that gets no answer, or a 5xx, is {@link ZeroMindUnavailable}. */
async function call(path: string, init: RequestInit): Promise<Response> {
  const url = `${issuer()}${path}`;
  let response: Response;
  try {
    response = await request(url, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    if (noAnswer(error)) throw new ZeroMindUnavailable((error as Error).message, { cause: error });
    if ((error as Error).name === "TimeoutError")
      throw new ZeroMindUnavailable(`${unreachableReason(url, error).detail}: no answer in 30 s`);
    throw error;
  }
  if (response.status >= 500)
    throw new ZeroMindUnavailable(`${new URL(url).host} answered ${response.status} to ${path}`);
  return response;
}

/**
 * The proof of work ZeroMind asks of a guest mint when many come from one
 * address: a nonce for which SHA-256 of `zeromind-guest:<stamp>:<nonce>`
 * starts with `bits` zero bits. It costs a computer about a second, which a
 * person starting one game never notices and someone minting thousands pays.
 */
export function solveMintProof(bits: number, stamp: number): string {
  const prefix = `zeromind-guest:${stamp}:`;
  for (let nonce = 0; ; nonce++) {
    const digest = createHash("sha256").update(prefix + nonce).digest();
    if (leadingZeroBits(digest) >= bits) return String(nonce);
  }
}

/** The zero bits `digest` starts with. */
export function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

async function mint(log: (line: string) => void): Promise<Guest> {
  // The agent behind this CLI builds with its own model: its guest takes no
  // credits, so it runs no paid service and no DotBot turn of ours.
  let body: Record<string, unknown> = { credits: false };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await call("/v1/auth/guest", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(body),
    });
    if (response.ok) {
      const minted = (await response.json()) as {
        user_id?: string;
        session_token?: string;
        expires_at?: string;
      };
      if (!minted.user_id || !minted.session_token || !minted.expires_at)
        throw new ZeroMindUnavailable("ZeroMind answered a guest with no session");
      const guest = {
        issuer: issuer(),
        user_id: minted.user_id,
        session_token: minted.session_token,
        expires_at: minted.expires_at,
      };
      saveState(FILE, guest);
      return guest;
    }
    // Guests switched off on this deployment.
    if (response.status === 404) throw new ZeroMindUnavailable("ZeroMind makes no guests here");
    const error = await errorOf(response);
    const proof = error?.details?.proof as { bits?: unknown } | undefined;
    if (
      attempt === 0 &&
      response.status === 429 &&
      error?.details?.limit === "mint_rate" &&
      typeof proof?.bits === "number" &&
      proof.bits > 0 &&
      proof.bits <= 32
    ) {
      // Many guests came from this address (a cloud whose agents share it):
      // ZeroMind takes one more with a proof of work.
      log("Many guests started from this network lately; proving this one is wanted (a few seconds).");
      const stamp = Math.floor(Date.now() / 1000);
      body = { ...body, proof: { stamp, nonce: solveMintProof(proof.bits, stamp) } };
      continue;
    }
    throw new GuestRefused(
      error?.message ?? `ZeroMind refused a guest (${response.status})`,
      typeof error?.details?.limit === "string" ? error.details.limit : undefined,
      response.status,
    );
  }
  throw new GuestRefused("ZeroMind refused a guest with its proof of work", "mint_rate", 429);
}

/** The guest this CLI holds, while it lives and ZeroMind still knows it. */
async function cachedGuest(): Promise<Guest | undefined> {
  const cached = readState<Guest>(FILE);
  if (!cached?.session_token || cached.issuer !== issuer()) return undefined;
  if (Date.parse(cached.expires_at) - Date.now() < REUSE_MARGIN_MS) return undefined;
  const response = await call("/v1/me/guest", { headers: headers(cached.session_token) });
  if (response.status === 401) return undefined;
  if (!response.ok) return undefined;
  const status = (await response.json()) as { guest?: boolean };
  return status.guest === true ? cached : undefined;
}

/**
 * The guest this CLI works as: the one it holds, else a new one. `fresh`
 * mints a new one whatever is held (the held one keeps its worlds, and its
 * claim link still claims them).
 */
export async function guestSession(
  log: (line: string) => void,
  fresh = false,
): Promise<{ guest: Guest; minted: boolean }> {
  const cached = fresh ? undefined : await cachedGuest();
  if (cached) return { guest: cached, minted: false };
  return { guest: await mint(log), minted: true };
}

/** The guest this CLI holds, as stored, whatever ZeroMind says of it now. */
export function storedGuest(): Guest | undefined {
  const cached = readState<Guest>(FILE);
  return cached?.session_token && cached.issuer === issuer() ? cached : undefined;
}

async function refusal(response: Response, what: string): Promise<GuestRefused> {
  const error = await errorOf(response);
  return new GuestRefused(
    error?.message ?? `${what} was refused (${response.status})`,
    typeof error?.details?.limit === "string" ? error.details.limit : undefined,
    response.status,
  );
}

/** Make a world the guest owns, in ZeroMind, that starts empty in whichever engine opens it first. */
export async function createGuestWorld(
  guest: Guest,
  name: string,
): Promise<{ guid: string; name: string }> {
  const response = await call("/v1/worlds", {
    method: "POST",
    headers: headers(guest.session_token),
    body: JSON.stringify({ name, start: "empty" }),
  });
  if (!response.ok) throw await refusal(response, "Making the world");
  const body = (await response.json()) as { world?: { guid?: string; name?: string } };
  if (!body.world?.guid) throw new ZeroMindUnavailable("ZeroMind answered a world with no guid");
  return { guid: body.world.guid, name: body.world.name ?? name };
}

/** What sharing a guest's world answers. */
export type Shared = {
  play_url: string;
  claim_url?: string;
  expires_at?: string;
  visibility?: string;
};

/**
 * Share the guest's world by link: ZeroMind makes it unlisted (playable by
 * anyone with the link, listed nowhere) until the guest ends, and answers the
 * link that plays it and the link that claims it into an account.
 */
export async function shareGuestWorld(guest: Guest, world: string): Promise<Shared> {
  const response = await call(`/v1/worlds/${encodeURIComponent(world)}/share`, {
    method: "POST",
    headers: headers(guest.session_token),
    body: "{}",
  });
  if (response.status === 404)
    throw new GuestRefused(
      "ZeroMind does not share a guest's world by link here",
      "visibility",
      404,
    );
  if (!response.ok) throw await refusal(response, "Sharing the world");
  const shared = (await response.json()) as Partial<Shared>;
  if (typeof shared.play_url !== "string")
    throw new ZeroMindUnavailable("ZeroMind shared the world but answered no play link");
  return shared as Shared;
}
