// `zero open <path>` for a path on the World Drive: the drive mounts a person's
// worlds as folders, `<root>/Zero/<runtime>/<world title>/<branch folder>/{committed,live}`,
// and each world folder holds a read-only `.zeromind-world.json` naming the
// world (only its guid, runtime, api and branches are read; other fields are ignored). A path at or below such a folder opens that world on that branch.
//
// Finding the marker reads that one file at each level on the way up from the
// path; no folder is listed, since the drive fetches a folder's contents on demand.

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { issuer } from "./zeromind-client.js";

/** The file the drive writes into each world folder. */
export const DRIVE_MARKER = ".zeromind-world.json";

/** What the marker names about its world. */
export type DriveMarker = {
  guid: string;
  runtime: string;
  api: string;
  /** Each branch folder's name, mapped to the branch's own name. */
  branches: Record<string, string>;
};

/** A path found inside a drive world. */
export type DriveLocation = {
  /** The world folder, the nearest folder at or above the path that holds the marker. */
  worldDir: string;
  marker: DriveMarker;
  /** The branch folder the path is in; none when the path is the world folder itself. */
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

/** The marker in `dir`, when `dir` holds one. */
function readMarker(dir: string): DriveMarker | undefined {
  const file = join(dir, DRIVE_MARKER);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A level without the marker: not a file there, or no folder to read it in.
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
    throw new Error(`${file} cannot be read: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not valid JSON. The World Drive writes it; leave it as it is.`);
  }
  const m = parsed as Partial<DriveMarker> | null;
  const branches = m?.branches;
  const text = (value: unknown): value is string => typeof value === "string" && value !== "";
  if (
    !m ||
    typeof m !== "object" ||
    !text(m.guid) ||
    !text(m.runtime) ||
    !text(m.api) ||
    !branches ||
    typeof branches !== "object" ||
    Array.isArray(branches) ||
    !Object.values(branches).every((name) => typeof name === "string")
  )
    throw new Error(
      `${file} does not name a world (it needs guid, runtime, api and branches). The World Drive writes it; leave it as it is.`,
    );
  return {
    guid: m.guid,
    runtime: m.runtime,
    api: m.api,
    branches: branches as Record<string, string>,
  };
}

/**
 * The drive world `path` is in: the first folder at or above it that holds the
 * marker. Answers nothing for a path with no marker above it.
 */
export function findDriveWorld(path: string): DriveLocation | undefined {
  const absolute = resolve(path);
  let dir = absolute;
  for (;;) {
    const marker = readMarker(dir);
    if (marker) {
      const below = relative(dir, absolute);
      const branchFolder = below === "" ? undefined : below.split(sep)[0];
      return { worldDir: dir, marker, ...(branchFolder ? { branchFolder } : {}) };
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** A ZeroMind address as one comparable origin: the API host and the site's are one ZeroMind. */
function zeromindOrigin(address: string): string {
  try {
    const url = new URL(address);
    return `${url.protocol}//${url.host.toLowerCase().replace(/^api\./, "")}`;
  } catch {
    return address.trim().replace(/\/+$/, "").toLowerCase();
  }
}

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
 * `zero open`'s arguments for the world a drive path names: the path replaced
 * by the world's guid, and `--branch <branch>` added when the path is in a
 * branch folder. Answers nothing when the argument is no path inside a drive
 * world, which leaves the arguments to the rest of `zero open`.
 */
export function driveOpenArgs(args: string[], signedInTo = issuer()): string[] | undefined {
  const at = targetIndex(args);
  if (at === undefined) return undefined;
  const given = args[at];
  // A guid, a URL or a name is no path; a path is something that is there.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(given)) return undefined;
  const path = resolve(given.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
  if (!existsSync(path)) return undefined;
  const found = findDriveWorld(path);
  if (!found) return undefined;
  const { marker, branchFolder } = found;

  if (marker.runtime !== "zero")
    throw new Error(
      `${found.worldDir} is a world that runs on ${marker.runtime}; zero open starts Zero engines.`,
    );
  if (zeromindOrigin(marker.api) !== zeromindOrigin(signedInTo))
    throw new Error(
      `${found.worldDir} is a world in ${marker.api}; this CLI is signed in to ${signedInTo}.`,
    );

  let branch: string | undefined;
  if (branchFolder !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(marker.branches, branchFolder)) {
      const known = Object.keys(marker.branches);
      throw new Error(
        `${branchFolder} is not a branch folder of the world folder ${found.worldDir}. It has ${
          known.length
            ? `the branch folders ${known.map((k) => `"${k}"`).join(", ")}`
            : "no branch folders"
        }.`,
      );
    }
    branch = marker.branches[branchFolder];
  }

  const rewritten = [...args];
  const flag = args.indexOf("--branch");
  if (flag !== -1) {
    const asked = args[flag + 1];
    if (branch !== undefined && asked !== branch)
      throw new Error(
        `--branch ${asked} names a different branch than the path, which is in the branch folder "${branchFolder}" (the branch ${branch}).`,
      );
  } else if (branch !== undefined) rewritten.push("--branch", branch);
  rewritten[at] = marker.guid;
  return rewritten;
}
