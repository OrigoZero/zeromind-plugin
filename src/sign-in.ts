// The one way this computer signs in to ZeroMind: an install registered here,
// approved by a person with a code in their browser, and kept in
// `session.json`, the file the Zero engine reads and writes too. `zero login`
// and `zeromind link` both come through `signIn`, and every way out through
// `revoke`.

import * as crypto from "node:crypto";
import {
  approvedUser,
  clearInstall,
  INSTALL_NAME,
  installSecret,
  loadCache,
  reviseCache,
  type SessionCache,
} from "./config.js";
import { statePath } from "./cli-state.js";
import { checkedEndpoint } from "./endpoint.js";
import { noAnswer } from "./network.js";
import { LockHeld, withReplacementLock } from "./replacement-lock.js";
import {
  createLinkCode,
  getLinkStatus,
  InstallCallFailed,
  issuer,
  postUnlink,
  registerInstall,
} from "./zeromind-client.js";

/** How long a second sign-in waits for the one that is under way. */
const SIGN_IN_WAIT_MS = 30_000;

/** The install this computer holds, and the agent it is approved as (its handle when ZeroMind said). */
export type SignedIn = { cache: SessionCache; username?: string; already: boolean };

export type SignInOptions = {
  /** The handle the approval page offers for the agent. */
  username?: string;
  out: (line: string) => void;
  /** Opens the approval page; a sign-in without it prints the address alone. */
  open?: (url: string) => Promise<void>;
  wait?: (ms: number) => Promise<void>;
  /** How long to wait for another sign-in on this computer. */
  lockWaitMs?: number;
};

/** The credential the install routes take, read off a cache. */
export const credentials = (cache: SessionCache): { install_id: string; install_secret: string } => ({
  install_id: cache.install_id ?? "",
  install_secret: installSecret(cache) ?? "",
});

/** A status that says the service could not answer now, so asking again can succeed. */
const temporary = (error: unknown): boolean =>
  noAnswer(error) ||
  (error instanceof InstallCallFailed &&
    (error.status === undefined ||
      error.status === 408 ||
      error.status === 429 ||
      error.status >= 500));

/** The machine's one install: the one the cache holds, else one registered now. */
export const ensureRegistered = async (): Promise<SessionCache> => {
  const held = loadCache();
  if (held?.install_id && installSecret(held)) return { ...held, install_secret: installSecret(held) };
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const { install_id, install_secret } = await registerInstall({
    install_name: INSTALL_NAME,
    public_key: publicKey.export({ format: "pem", type: "spki" }).toString(),
  });
  // The registration is a network call made outside the file's lock; the file
  // is read again under it, so an install the engine or the proxy registered
  // meanwhile is kept and this one is left unused.
  const written = await reviseCache((current) => {
    if (current?.install_id && installSecret(current)) return undefined;
    const { install_user_id: _earlier, ...rest } = current ?? {};
    return {
      ...rest,
      install_id,
      install_secret,
      install_private_key: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      install_name: INSTALL_NAME,
      // A file with no session of its own signs in as this install.
      ...(rest.session_token ? {} : { session_token: install_secret }),
    };
  });
  return { ...written, install_secret: installSecret(written) };
};

/**
 * Record that the install `secret` belongs to is approved as `userId`. The
 * file's own user is that agent only where the install is also the file's
 * session: a person's session beside it keeps the user it names. A file that
 * holds another install by now is left as it is.
 */
const recordApproval = async (
  secret: string,
  userId: string,
  username: string | undefined,
): Promise<SessionCache | undefined> => {
  const approve = (current: SessionCache | undefined): SessionCache | undefined => {
    if (!current || installSecret(current) !== secret) return undefined;
    const own = !current.session_token || current.session_token === secret;
    const next = {
      ...current,
      install_user_id: userId,
      ...(own ? { user_id: userId, ...(username ? { username } : {}) } : {}),
    };
    return JSON.stringify(next) === JSON.stringify(current) ? undefined : next;
  };
  const held = loadCache();
  return approve(held) === undefined ? held : reviseCache(approve);
};

/** A credential is checked, replaced and revoked at the service that gave it, and no other. */
const assertSameService = (cache: SessionCache): void => {
  if (cache.issuer && cache.issuer.replace(/\/+$/, "") !== issuer())
    throw new Error(
      `This computer is signed in to ${cache.issuer}, not ${issuer()}. Set ZEROMIND_CONFIG_DIR to a folder of its own for ${issuer()}, or ZEROMIND_ISSUER to ${cache.issuer}.`,
    );
};

/** The sign-in this computer already holds, or `undefined` when a person has to approve one. */
const heldSignIn = async (): Promise<SignedIn | undefined> => {
  const held = loadCache();
  const secret = installSecret(held);
  if (!held || !secret) return undefined;
  assertSameService(held);
  const cache = { ...held, install_secret: secret };
  const recorded = approvedUser(held) !== undefined;
  let status: Awaited<ReturnType<typeof getLinkStatus>>;
  try {
    if (!held.install_id) throw new InstallCallFailed("link-status", undefined, "no install_id");
    status = await getLinkStatus(credentials(cache));
  } catch (error) {
    // 401: the service holds no install with this secret, so it can never be approved.
    if (error instanceof InstallCallFailed && error.status === 401) {
      if (!held.issuer && process.env.ZEROMIND_ISSUER)
        throw new Error(
          `${issuer()} does not know this computer's sign-in, which may belong to another service. Set ZEROMIND_CONFIG_DIR to a folder of its own for ${issuer()}, or run zeromind unlink first.`,
        );
      await clearInstall(secret);
      return undefined;
    }
    // The sign-in stands whether or not this call reaches ZeroMind.
    if (recorded) return { cache, already: true };
    throw error;
  }
  if (status.status !== "approved") return undefined;
  const { user_id, username } = status;
  // The service has the approval; a file that cannot be written loses only the note of it.
  await recordApproval(secret, user_id, username).catch(() => undefined);
  return { cache: { ...cache, install_user_id: user_id }, username, already: true };
};

/** Ask a person to approve this computer's install, and wait for it. */
const requestApproval = async (options: SignInOptions): Promise<SignedIn> => {
  const { out } = options;
  const wait = options.wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const cache = await ensureRegistered();
  const secret = installSecret(cache)!;
  const code = await createLinkCode(credentials(cache), options.username);
  const url = new URL(checkedEndpoint(code.verification_url));
  url.searchParams.set("user_code", code.user_code);
  out(`Approve this computer's agent identity (code ${code.user_code}):\n${url.href}`);
  if (options.open) {
    try {
      await options.open(url.href);
    } catch {
      out("Open the approval URL in your browser. The CLI will wait here.");
    }
  }
  const interval = Math.max(1, code.interval ?? 5) * 1000;
  const deadline = Date.now() + (code.expires_in ?? 900) * 1000;
  let unanswered: Error | undefined;
  while (Date.now() < deadline) {
    try {
      const status = await getLinkStatus(credentials(cache));
      if (status.status === "approved") {
        const written = await recordApproval(secret, status.user_id, status.username);
        if (installSecret(written) !== secret)
          throw new Error(
            "Another program changed this computer's ZeroMind sign-in meanwhile; run the command again.",
          );
        return { cache: { ...written, install_secret: secret }, username: status.username, already: false };
      }
      // The service can answer more than the type models.
      if ((status.status as string) !== "pending")
        throw new Error(`The approval was declined or ended (${String(status.status)})`);
      unanswered = undefined;
    } catch (error) {
      // A moment without network must not lose an approval the person is giving.
      if (!temporary(error)) throw error;
      unanswered = error as Error;
    }
    await wait(interval);
  }
  if (unanswered) throw unanswered;
  throw new Error("The code expired before it was approved; run the command again for a fresh one.");
};

/**
 * Sign this computer in: the sign-in it holds, else one a person approves now.
 * One sign-in runs at a time on a computer, since a second code for the same
 * install ends the first; a second one waits, and finds the first one's result.
 */
export const signIn = async (options: SignInOptions): Promise<SignedIn> => {
  const held = await heldSignIn();
  if (held) return held;
  let turn = false;
  const notice = setTimeout(
    () => options.out("Waiting for another sign-in on this computer to finish..."),
    2000,
  );
  try {
    return await withReplacementLock(
      statePath("sign-in"),
      async () => {
        turn = true;
        clearTimeout(notice);
        return (await heldSignIn()) ?? (await requestApproval(options));
      },
      { waitMs: options.lockWaitMs ?? SIGN_IN_WAIT_MS },
    );
  } catch (error) {
    // Once it is this command's turn, a held lock is the session file's, and says so itself.
    if (turn || !(error instanceof LockHeld)) throw error;
    throw new Error(
      "Another sign-in on this computer is waiting for its approval. Approve it, or stop it, then run the command again.",
      { cause: error },
    );
  } finally {
    clearTimeout(notice);
  }
};

/** What a revoke found upstream. */
export type RevokeOutcome = "revoked" | "already-revoked";

/** A status meaning ZeroMind holds no such install: clearing it here is then
 *  the whole job, and refusing to do it would strand the machine. */
const ALREADY_GONE = new Set([401, 403, 404]);

/**
 * Revoke an install upstream. One that cannot be revoked, because the network
 * is down or ZeroMind is failing, is an error, and its caller keeps the
 * credential so the command can be run again.
 */
export const revoke = async (install: SessionCache): Promise<RevokeOutcome> => {
  let status: number;
  try {
    status = await postUnlink(credentials(install));
  } catch (error) {
    throw new Error(
      `Could not revoke this computer's sign-in, which is kept as it was: ${(error as Error).message} Run the command again once ZeroMind is reachable.`,
      { cause: error },
    );
  }
  if (status < 300) return "revoked";
  if (ALREADY_GONE.has(status)) return "already-revoked";
  throw new Error(
    `ZeroMind answered ${status}, so this computer's sign-in is kept as it was. Run the command again once ZeroMind is reachable.`,
  );
};

/** Revoke the machine's install, then take it out of the cache. */
export const unlink = async (cache: SessionCache): Promise<RevokeOutcome> => {
  assertSameService(cache);
  const outcome = await revoke(cache);
  await clearInstall(credentials(cache).install_secret);
  return outcome;
};
