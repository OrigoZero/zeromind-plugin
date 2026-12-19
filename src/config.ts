import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { withReplacementLock, writeAtomicOwnerOnly } from "./replacement-lock.js";

/** The machine's link, in the shape the Zero engine reads and writes at the same path. */
export type SessionCache = {
  session_token?: string;
  issuer?: string;
  install_id?: string;
  install_secret?: string;
  install_private_key?: string;
  install_name?: string;
  /** The account the file signs in as. */
  user_id?: string;
  /** The agent `install_secret` was approved as, recorded where that approval was read. */
  install_user_id?: string;
  username?: string;
};

export const cacheDir = (): string => {
  if (process.env.ZEROMIND_CONFIG_DIR) return process.env.ZEROMIND_CONFIG_DIR;
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(appdata, "zero");
  }
  const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(xdg, "zero");
};

/**
 * The data directory, where large things this CLI downloads live: the engine's
 * own data root (the engine keeps its library and caches there too), or
 * `ZERO_DATA_DIR`.
 */
export const dataDir = (): string => process.env.ZERO_DATA_DIR || defaultDataDir();

/** The data directory this platform names, before `ZERO_DATA_DIR`. */
export const defaultDataDir = (): string => {
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(appdata, "OrigoZero", "Zero", "data");
  }
  if (process.platform === "darwin")
    return join(homedir(), "Library", "Application Support", "dev.OrigoZero.Zero");
  const xdg = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(xdg, "zero");
};

export const cachePath = (): string => join(cacheDir(), "session.json");

const loadCacheAt = (p: string): SessionCache | undefined => {
  if (!existsSync(p)) return undefined;
  const raw = readFileSync(p, "utf8");
  try {
    return JSON.parse(raw) as SessionCache;
  } catch {
    throw new Error(`${p} is not valid JSON; fix or move it, then run zeromind link again`);
  }
};

export const loadCache = (): SessionCache | undefined => loadCacheAt(cachePath());

/** The session file one change reads, replaces or removes, and the lock it holds. */
type CacheFile = {
  current: SessionCache | undefined;
  /** Replace the file in one step; a reader always sees one whole version. */
  write: (next: SessionCache) => SessionCache;
  remove: () => void;
};

/**
 * Change the session file under the lock the engine and the proxy take for
 * every change of it, so a change another process makes meanwhile is kept.
 * The file is named once, as the change starts: the lock, the read and the
 * write are all of that one file.
 */
const changeCache = <T>(change: (file: CacheFile) => T): Promise<T> => {
  const path = cachePath();
  return withReplacementLock(path, () =>
    change({
      current: loadCacheAt(path),
      write: (next) => {
        writeAtomicOwnerOnly(path, JSON.stringify(next, null, 2));
        return next;
      },
      remove: () => rmSync(path, { force: true }),
    }),
  );
};

/**
 * Change the session file by a function of what it holds at the moment of the
 * change, under the lock. `decide` answers the file's next content, or
 * `undefined` to leave it as it is; the answer is what the file then holds.
 */
export const reviseCache = (
  decide: (current: SessionCache | undefined) => SessionCache | undefined,
): Promise<SessionCache | undefined> =>
  changeCache((file) => {
    const next = decide(file.current);
    return next === undefined ? file.current : file.write(next);
  });

/** The fields the machine's link owns. The rest of the cache — the engine's
 *  own session and the issuer it signed in against — is not this CLI's to
 *  throw away. */
const INSTALL_FIELDS = [
  "install_id",
  "install_secret",
  "install_private_key",
  "install_name",
  "install_user_id",
] as const;

/**
 * Remove the machine's link from the cache and leave everything else in it.
 * A `session_token` that is the install secret under another name is that
 * same credential and goes with it; a file left holding nothing is deleted.
 * A file that holds another install than `secret`'s by now is left as it is.
 */
export const clearInstall = (secret: string): Promise<SessionCache | undefined> =>
  changeCache((file) => {
    const cache = file.current;
    if (!cache || installSecret(cache) !== secret) return cache;
    const next: SessionCache = { ...cache };
    for (const field of INSTALL_FIELDS) delete next[field];
    const own = !cache.session_token || cache.session_token === secret;
    if (own) delete next.session_token;
    // The file's account goes with the link unless it is the person's beside it.
    if (own || cache.user_id === approvedUser(cache)) {
      delete next.user_id;
      delete next.username;
    }
    if (Object.keys(next).length === 0) {
      file.remove();
      return undefined;
    }
    return file.write(next);
  });

/** The install secret: its own field, else a session token that has the install shape. */
export const installSecret = (c: SessionCache | undefined): string | undefined =>
  c?.install_secret ?? (c?.session_token?.startsWith("ins_sec_") ? c.session_token : undefined);

/** The label the installs this CLI registers carry in the approver's list of installs. */
export const INSTALL_NAME = "zero-cli";

/**
 * The user a cache records its install as approved as. Files from before
 * `install_user_id` record it as `user_id`, which beside a person's own
 * session names that person in a file this CLI registered its install in.
 */
export const approvedUser = (cache: SessionCache | undefined): string | undefined => {
  if (!cache) return undefined;
  const beside = cache.session_token && cache.session_token !== installSecret(cache);
  return (
    cache.install_user_id ??
    (beside && cache.install_name === INSTALL_NAME ? undefined : cache.user_id)
  );
};
