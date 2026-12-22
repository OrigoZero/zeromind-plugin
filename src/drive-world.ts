// `zero open <path>` for a path on the World Drive: the drive mounts a person's
// worlds as folders, `<root>/<runtime>/<world title>/<branch folder>/{committed,live}`
// (`<root>` is the drive's folder, by default `%USERPROFILE%\Zero`, the one that holds
// `.zeromind-drive.json`), and each world folder holds a read-only `.zeromind-world.json` naming the
// world (only its guid, runtime, issuer and branches are read; other fields are
// ignored). A path at or below such a folder opens that world on that branch.
//
// The drive's root holds `.zeromind-drive.json`; it is no world and no game folder.
//
// Finding either marker reads the world marker and then the drive marker of each
// folder on the way up from the path, and stops at the first found; no folder is
// listed, since the drive fetches a folder's contents on demand.

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import * as nodePath from "node:path";
import { issuer } from "./zeromind-client.js";

/** What this module asks of the computer: the file system, the path rules and the platform. */
export type DriveHost = {
  /** The path functions of the platform the paths are written for. */
  path: nodePath.PlatformPath;
  platform: NodeJS.Platform;
  cwd: () => string;
  /** The person's home folder, which `~` stands for. */
  home: () => string;
  /** The text of a file; an error carries the system's `code`. */
  readText: (file: string) => string;
  exists: (path: string) => boolean;
  isDirectory: (path: string) => boolean;
};

/** This computer. */
export const realHost: DriveHost = {
  path: nodePath,
  platform: process.platform,
  cwd: () => process.cwd(),
  home: () =>
    process.env.HOME ??
    (process.platform === "win32" ? process.env.USERPROFILE : undefined) ??
    homedir(),
  readText: (file) => readFileSync(file, "utf8"),
  exists: (path) => existsSync(path),
  isDirectory: (path) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
};

/** The file the drive writes into each world folder. */
export const DRIVE_MARKER = ".zeromind-world.json";

/** The file the drive writes into its root. */
export const DRIVE_ROOT_MARKER = ".zeromind-drive.json";

/** The runtime whose worlds `zero open` starts, and the name of their folder in the drive. */
const DRIVE_RUNTIME = "zero";

/** What the marker names about its world. */
export type DriveMarker = {
  guid: string;
  runtime: string;
  /** The ZeroMind site the drive's account is signed in to, as this CLI's `issuer()` names one. */
  issuer: string;
  /** Each branch folder's name, mapped to the branch's own name. */
  branches: Record<string, string>;
};

/** A path found inside a drive world. */
export type DriveLocation = {
  /** The world folder, the nearest folder at or above the path that holds the marker. */
  worldDir: string;
  marker: DriveMarker;
  /**
   * The first name below the world folder on the way to the path; none when the
   * path is the world folder itself.
   */
  branchFolder?: string;
};

/** The value flags `zero open` takes, whose next argument is never the world. */
const VALUE_FLAGS = new Set([
  "--branch",
  "--session",
  "--bin",
  "--width",
  "--height",
  "--idle-minutes",
  "--scenario",
  "--scenario-seconds",
  "--scenario-frame-rate",
  "--report",
]);

const REWRITTEN =
  "The World Drive rewrites it on its next refresh; if it stays like this, restart the drive.";

/** The marker in `dir`, when `dir` holds one. */
function readMarker(dir: string, host: DriveHost): DriveMarker | undefined {
  const file = host.path.join(dir, DRIVE_MARKER);
  let raw: string;
  try {
    raw = host.readText(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A level without the marker: not a file there, or no folder to read it in.
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
    throw new Error(
      `${file} cannot be read: ${(error as Error).message}. Check that the World Drive is mounted and readable, then run the command again.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not valid JSON. ${REWRITTEN}`);
  }
  const m = parsed as Partial<DriveMarker> | null;
  const branches = m?.branches;
  const text = (value: unknown): value is string => typeof value === "string" && value !== "";
  if (
    !m ||
    typeof m !== "object" ||
    !text(m.guid) ||
    !text(m.runtime) ||
    !text(m.issuer) ||
    !branches ||
    typeof branches !== "object" ||
    Array.isArray(branches) ||
    !Object.values(branches).every((name) => typeof name === "string")
  )
    throw new Error(
      `${file} does not name a world (it needs guid, runtime, issuer and branches). ${REWRITTEN}`,
    );
  return {
    guid: m.guid,
    runtime: m.runtime,
    issuer: m.issuer,
    branches: branches as Record<string, string>,
  };
}

/**
 * The drive root marker in `dir`: its issuer, or nothing when `dir` holds none.
 * A marker that is there and damaged is an error that tells what to open instead.
 */
function readDriveRoot(dir: string, host: DriveHost): { issuer: string } | undefined {
  const file = host.path.join(dir, DRIVE_ROOT_MARKER);
  let raw: string;
  try {
    raw = host.readText(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
    throw new Error(
      `${file} cannot be read: ${(error as Error).message}. Check that the World Drive is mounted and readable, then run the command again.`,
    );
  }
  let parsed: { kind?: unknown; issuer?: unknown } | null = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Not JSON: `parsed` stays empty and is refused below as a damaged marker.
  }
  if (
    !parsed ||
    parsed.kind !== "zeromind-drive" ||
    typeof parsed.issuer !== "string" ||
    !parsed.issuer
  )
    throw new Error(
      `${file} is not a valid World Drive marker (it needs kind "zeromind-drive" and issuer), and ${dir} holds it, so ${dir} is the root of a World Drive, not a world. ${openingAWorld(dir, host)} ${REWRITTEN}`,
    );
  return { issuer: parsed.issuer };
}

/** What the walk up from a path finds first: the world folder it is in, or the root of the drive. */
export type DriveHit =
  | ({ kind: "world" } & DriveLocation)
  | { kind: "drive"; root: string; issuer: string };

/**
 * The drive folder `path` is in: the first folder at or above it that holds a
 * world marker (a world) or a drive marker (the root of the drive, above every
 * world). Answers nothing for a path with neither above it. Reads only the
 * markers of the path's ancestors.
 */
export function findDriveHit(path: string, host: DriveHost = realHost): DriveHit | undefined {
  const { path: p } = host;
  const absolute = p.resolve(path);
  let dir = absolute;
  for (;;) {
    const marker = readMarker(dir, host);
    if (marker) {
      const below = p.relative(dir, absolute);
      const branchFolder = below === "" ? undefined : below.split(p.sep)[0];
      return { kind: "world", worldDir: dir, marker, ...(branchFolder ? { branchFolder } : {}) };
    }
    const root = readDriveRoot(dir, host);
    if (root) return { kind: "drive", root: dir, issuer: root.issuer };
    const parent = p.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The ZeroMind this CLI is signed in to, or nothing when that cannot be read. */
function signedInOrNothing(signedInTo: string | (() => string)): string | undefined {
  try {
    return typeof signedInTo === "function" ? signedInTo() : signedInTo;
  } catch {
    return undefined;
  }
}

/** The refusal of a path that is the drive's root or a folder between the root and the worlds. */
function driveRootRefusal(
  hit: { root: string; issuer: string },
  signedInTo: string | (() => string),
  host: DriveHost,
): Error {
  const signedIn = signedInOrNothing(signedInTo);
  const opening = openingAWorld(hit.root, host);
  if (signedIn !== undefined && !sameIssuer(hit.issuer, signedIn))
    return new Error(
      `${hit.root} is a World Drive of ${hit.issuer}, not a world; this CLI is signed in to ${signedIn}, and the worlds of this drive open when it is signed in to ${hit.issuer}. ${opening}`,
    );
  return new Error(`${hit.root} is a World Drive, not a world. ${opening}`);
}

/**
 * What to open instead of a drive's root: a world folder, found by its title or by
 * a grep for the title in the worlds' WORLD.txt files. The grep path is written with
 * forward slashes, which every shell that has grep takes (Git Bash eats a backslash),
 * and its root is quoted.
 */
function openingAWorld(root: string, host: DriveHost): string {
  const where = host.path.join(root, DRIVE_RUNTIME, "<world>");
  const forward = host.platform === "win32" ? root.replace(/\\/g, "/") : root;
  // The root is quoted (a path with a space or a parenthesis is one argument); the glob is not.
  const quotedRoot = `"${forward.replace(/[\\"$`]/g, "\\$&")}"`;
  return `Open a world folder ${where} instead, found by its title or with grep -l "Title: <title>" ${quotedRoot}/${DRIVE_RUNTIME}/*/WORLD.txt.`;
}

/**
 * Refuses a folder a game kept on this computer would live in when it is in a
 * World Drive: a drive holds worlds, never a local game, and a folder taken for
 * one would hold every world of the drive. `asked` says which command asks, so the
 * refusal names a way out that command has: `zero new` takes `--dir`, and a kept
 * game that `zero open` starts again has a folder to move.
 */
export function assertOutsideDrive(
  path: string,
  host: DriveHost = realHost,
  asked: "new" | "reopen" = "new",
): void {
  const hit = findDriveHit(path, host);
  if (!hit) return;
  const resolved = host.path.resolve(path);
  const where = hit.kind === "world" ? hit.worldDir : hit.root;
  const world =
    hit.kind === "drive"
      ? `open a world folder ${host.path.join(hit.root, DRIVE_RUNTIME, "<world>")} with zero open`
      : `run zero open ${hit.worldDir}`;
  const instead =
    asked === "new"
      ? `Pass --dir <folder outside the drive> to keep the game on this computer, or ${world} to work on a world.`
      : `Move the game's folder outside the drive, or ${world} to work on a world.`;
  throw new Error(
    `${resolved} is inside a World Drive (${where}); a game kept on this computer lives in a folder outside the drive. ${instead}`,
  );
}

/**
 * An issuer as it is compared: its origin, since a site's scheme and host are
 * case-insensitive and a trailing slash names the same site. Text that is no URL
 * is compared as written, less trailing slashes.
 */
const issuerKey = (issuer: string): string => {
  const written = issuer.replace(/\/+$/, "");
  try {
    const { origin } = new URL(issuer);
    // A URL with no origin (not http or https) is compared as written.
    return origin === "null" ? written : origin;
  } catch {
    return written;
  }
};

const sameIssuer = (a: string, b: string): boolean => issuerKey(a) === issuerKey(b);

/** Where in `args` `zero open` takes its world or path from. */
function targetIndex(args: string[]): number | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--world") return args[i + 1] === undefined ? undefined : i + 1;
    if (VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (!a.startsWith("-")) return i;
  }
  return undefined;
}

/**
 * Whether an argument is written as a path rather than as a world's name: an
 * absolute path (a drive root and a UNC share included), `~`, or one that
 * starts with `./` or `../` (or, where the platform's separator is a
 * backslash, `.\` or `..\`). `owner/name` is a name.
 */
const writtenAsPath = (given: string, host: DriveHost): boolean =>
  host.path.isAbsolute(given) || startsWithPathMarker(given, host);

/** `~` alone, or `~`, `.` or `..` followed by a separator of the platform. */
const startsWithPathMarker = (given: string, host: DriveHost): boolean => {
  const sep = host.platform === "win32" ? "[\\\\/]" : "/";
  return new RegExp(`^(~($|${sep})|\\.{1,2}${sep})`).test(given);
};

/** A name as folders compare it: NFC, and without case where the platform folds case. */
const folded = (name: string, platform: NodeJS.Platform): string => {
  const nfc = name.normalize("NFC");
  return platform === "win32" || platform === "darwin" ? nfc.toLowerCase() : nfc;
};

/**
 * `zero open`'s arguments for the world a drive path names: the path replaced
 * by the world's guid, and `--branch <branch>` added when the path is in a
 * branch folder. A file directly in the world folder names the world folder, which
 * opens the default branch. Answers nothing when the argument is no path inside
 * a drive, which leaves the arguments to the rest of `zero open`. Throws, naming
 * what to do next, for a path of a drive that no world opens from: the drive's
 * root and the folders between it and the worlds, a world of another runtime or
 * another ZeroMind, an unknown branch folder, and a flag that cannot go with the branch.
 *
 * `signedInTo` is read only once a drive is found: to compare a world's issuer,
 * and to word the refusal of a drive's root (a damaged session file then only
 * leaves the wording plain). A path outside any drive never reads it, so a damaged
 * session file does not stop an ordinary `zero open`.
 */
export function driveOpenArgs(
  args: string[],
  signedInTo: string | (() => string) = issuer,
  host: DriveHost = realHost,
): string[] | undefined {
  const at = targetIndex(args);
  if (at === undefined) return undefined;
  const given = args[at];
  // A guid, a URL or a name is no path; a path is something that is there.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(given)) return undefined;
  const p = host.path;
  const typed =
    given.startsWith("~") && startsWithPathMarker(given, host)
      ? host.home() + given.slice(1)
      : given;
  const path = p.resolve(p.isAbsolute(typed) ? typed : p.join(host.cwd(), typed));
  const there = host.exists(path);
  if (!there && !writtenAsPath(given, host)) return undefined;
  const hit = findDriveHit(path, host);
  if (!hit) return undefined;
  if (hit.kind === "drive") throw driveRootRefusal(hit, signedInTo, host);
  const found = hit;
  const { marker, worldDir } = found;
  if (!there)
    throw new Error(
      `${path} does not exist, in the world folder ${worldDir}. Check the path, or run zero open ${worldDir} to open the world's default branch.`,
    );

  if (marker.runtime !== "zero")
    throw new Error(
      `${worldDir} is a world that runs on ${marker.runtime}; zero open starts Zero engines. Open a world in the drive's zero folder, or open this one with the tools of ${marker.runtime}.`,
    );
  const signedIn = typeof signedInTo === "function" ? signedInTo() : signedInTo;
  if (!sameIssuer(marker.issuer, signedIn))
    throw new Error(
      `${worldDir} is a world in ${marker.issuer}; this CLI is signed in to ${signedIn}. To open it, set ZEROMIND_ISSUER to ${marker.issuer} and run zero login in the same shell (bash: export ZEROMIND_ISSUER=${marker.issuer}; PowerShell: $env:ZEROMIND_ISSUER = "${marker.issuer}"). zero login does not keep the ZeroMind, so set the variable in every shell that runs zero open, or open a world of ${signedIn}.`,
    );

  let branchFolder: string | undefined;
  let branch: string | undefined;
  if (found.branchFolder !== undefined) {
    const wanted = folded(found.branchFolder, host.platform);
    const known = Object.keys(marker.branches);
    const same = known.filter((k) => folded(k, host.platform) === wanted);
    const exact =
      same.length > 1
        ? same.filter((k) => k.normalize("NFC") === found.branchFolder!.normalize("NFC"))
        : same;
    if (exact.length === 1) {
      branchFolder = exact[0];
      branch = marker.branches[branchFolder];
    } else if (same.length > 1)
      throw new Error(
        `${found.branchFolder} names more than one branch folder of ${worldDir} (${same.map((k) => `"${k}"`).join(", ")}) on this computer. Pass the folder's name as the drive spells it.`,
      );
    else if (
      host.exists(p.join(worldDir, found.branchFolder)) &&
      !host.isDirectory(p.join(worldDir, found.branchFolder))
    ) {
      // A file in the world folder (WORLD.txt, the marker) names the world folder.
    } else
      throw new Error(
        `${found.branchFolder} is not a branch folder of the world folder ${worldDir}. It has ${
          known.length
            ? `the branch folders ${known.map((k) => `"${k}"`).join(", ")}`
            : "no branch folders"
        }. Pass the world folder (its default branch) or one of those branch folders.`,
      );
  }

  const rewritten = [...args];
  const flag = args.indexOf("--branch");
  if (flag !== -1 && (args[flag + 1] === undefined || args[flag + 1].startsWith("--")))
    throw new Error("--branch takes a branch name: zero open <path> --branch <branch>.");
  const asked = flag === -1 ? undefined : args[flag + 1];
  if (asked !== undefined && branch !== undefined && asked !== branch)
    throw new Error(
      `--branch ${asked} names a different branch than the path, which is in the branch folder "${branchFolder}" (the branch ${branch}). Drop --branch, or pass the folder of the branch ${asked}, or the world folder.`,
    );
  const named = branch ?? asked;
  // `--dry-run`, and a `--play` the CLI does not launch and follow itself (headless, on a named
  // executable, or running a scenario), go to the opener of the world's page, which takes no
  // branch; `--dry-run` previews that opener whatever else is asked. A managed `--play` starts an
  // engine and opens the branch.
  const managedPlay =
    args.includes("--play") && ["--headless", "--scenario", "--bin"].some((f) => args.includes(f));
  const refused = [
    ...(args.includes("--play") && !managedPlay ? ["--play"] : []),
    ...(args.includes("--dry-run") ? ["--dry-run"] : []),
  ];
  if (named !== undefined && refused.length)
    throw new Error(
      `${branch !== undefined ? `The path is in the branch folder "${branchFolder}" (the branch ${named})` : `--branch ${named} names a branch`}, and ${refused.join(" and ")} open${refused.length === 1 ? "s" : ""} a world's default branch only. Pass the world folder ${worldDir} with ${refused.length === 1 ? "it" : "them"}, or drop ${refused.length === 1 ? "it" : "them"} to open the branch ${named} in an engine.`,
    );
  if (branch !== undefined && asked === undefined) rewritten.push("--branch", branch);
  rewritten[at] = marker.guid;
  return rewritten;
}
