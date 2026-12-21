// `zero open <path>` for a path on the World Drive: the drive mounts a person's
// worlds as folders, `<root>/Zero/<runtime>/<world title>/<branch folder>/{committed,live}`,
// and each world folder holds a read-only `.zeromind-world.json` naming the
// world (only its guid, runtime, issuer and branches are read; other fields are
// ignored). A path at or below such a folder opens that world on that branch.
//
// Finding the marker reads that one file at each level on the way up from the
// path; no folder is listed, since the drive fetches a folder's contents on demand.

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
 * The drive world `path` is in: the first folder at or above it that holds the
 * marker. Answers nothing for a path with no marker above it.
 */
export function findDriveWorld(
  path: string,
  host: DriveHost = realHost,
): DriveLocation | undefined {
  const { path: p } = host;
  const absolute = p.resolve(path);
  let dir = absolute;
  for (;;) {
    const marker = readMarker(dir, host);
    if (marker) {
      const below = p.relative(dir, absolute);
      const branchFolder = below === "" ? undefined : below.split(p.sep)[0];
      return { worldDir: dir, marker, ...(branchFolder ? { branchFolder } : {}) };
    }
    const parent = p.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** An issuer as it is compared: its trailing slashes dropped, nothing else. */
const sameIssuer = (a: string, b: string): boolean =>
  a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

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
 * a drive world, which leaves the arguments to the rest of `zero open`.
 *
 * `signedInTo` is read only once a world is found, since a damaged session
 * file must not stop an ordinary `zero open`.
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
  const found = findDriveWorld(path, host);
  if (!found) return undefined;
  const { marker, worldDir } = found;
  if (!there)
    throw new Error(
      `${path} does not exist, in the world folder ${worldDir}. Check the path, or run zero open ${worldDir} to open the world's default branch.`,
    );

  if (marker.runtime !== "zero")
    throw new Error(
      `${worldDir} is a world that runs on ${marker.runtime}; zero open starts Zero engines. Open a world of a Zero/zero folder of the drive, or open this one with the tools of ${marker.runtime}.`,
    );
  const signedIn = typeof signedInTo === "function" ? signedInTo() : signedInTo;
  if (!sameIssuer(marker.issuer, signedIn))
    throw new Error(
      `${worldDir} is a world in ${marker.issuer}; this CLI is signed in to ${signedIn}. Run zero login for ${marker.issuer} (ZEROMIND_ISSUER names the ZeroMind a shell uses), or open a world of ${signedIn}.`,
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
