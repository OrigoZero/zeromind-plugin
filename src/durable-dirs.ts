// Where the engine, its library and the games made with it are kept when the
// home folder is held in memory. Some cloud agent computers mount the home
// folder as a tmpfs (ChatGPT's dots: 4.9 GB of the machine's RAM) and keep a
// disk for work; the engine's data root belongs on that disk. The choice is
// made from what the system's mount table says, written down once, and
// handed to the engine through ZERO_DATA_DIR.

import {
  accessSync,
  constants,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** File systems that live in memory: what is written there uses RAM and is gone at a restart. */
const IN_MEMORY = new Set(["tmpfs", "ramfs"]);

/** File systems that hold a computer's own files, rather than the kernel's views or a single bind-mounted file. */
const KERNEL = new Set([
  "proc",
  "sysfs",
  "devtmpfs",
  "devpts",
  "cgroup",
  "cgroup2",
  "securityfs",
  "debugfs",
  "tracefs",
  "pstore",
  "bpf",
  "mqueue",
  "hugetlbfs",
  "configfs",
  "fusectl",
  "binfmt_misc",
  "autofs",
  "nsfs",
  "efivarfs",
]);

/** One mount: where it is and what file system it holds. */
export type Mount = { mountPoint: string; fsType: string };

/** A mount table path, whose spaces and other bytes are written as octal escapes (`\040`), as UTF-8 text. */
function unescapeMountPath(field: string | undefined): string | undefined {
  if (field === undefined) return undefined;
  const bytes: number[] = [];
  for (let i = 0; i < field.length; i++) {
    const escape = /^\\([0-7]{3})/.exec(field.slice(i));
    if (escape) {
      bytes.push(parseInt(escape[1], 8));
      i += 3;
    } else bytes.push(...Buffer.from(field[i], "utf8"));
  }
  return Buffer.from(bytes).toString("utf8");
}

/** `path` with its links followed, as far as it exists. */
function real(path: string): string {
  let at = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(at), ...rest.reverse());
    } catch {
      const parent = dirname(at);
      if (parent === at) return resolve(path);
      rest.push(at.slice(parent.length).replace(/^[\\/]/, ""));
      at = parent;
    }
  }
}

/** The mounts `/proc/self/mountinfo` lists (`mountinfo`'s text, or this process's). */
export function parseMountinfo(text: string): Mount[] {
  return text.split("\n").flatMap((line) => {
    const [left, right] = line.split(" - ");
    if (!right) return [];
    const mountPoint = unescapeMountPath(left.split(" ")[4]);
    const fsType = right.split(" ")[0];
    return mountPoint && fsType ? [{ mountPoint, fsType }] : [];
  });
}

/** The mount that holds `path`: the one whose mount point is the longest prefix of it. */
export function mountOf(path: string, mounts: Mount[]): Mount | undefined {
  const target = real(path);
  let best: Mount | undefined;
  for (const mount of mounts) {
    const point = mount.mountPoint;
    const inside =
      point === "/" ||
      target === point ||
      target.startsWith(point.endsWith(sep) ? point : point + sep);
    // A later mount over the same point hides the earlier one.
    if (inside && (!best || point.length >= best.mountPoint.length)) best = mount;
  }
  return best;
}

/** What the choice reads from the system, replaceable in tests. */
export type DurableServices = {
  mounts: () => Mount[];
  /** Whether a folder exists and this user may create things in it. */
  writable: (path: string) => boolean;
  /** Bytes free to this user on the file system holding `path`. */
  freeBytes: (path: string) => number;
  isDirectory: (path: string) => boolean;
};

const machine: DurableServices = {
  mounts: () => {
    try {
      return parseMountinfo(readFileSync("/proc/self/mountinfo", "utf8"));
    } catch {
      return [];
    }
  },
  writable: (path) => {
    try {
      accessSync(path, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
  freeBytes: (path) => {
    try {
      const stats = statfsSync(path);
      return stats.bavail * stats.bsize;
    } catch {
      return 0;
    }
  },
  isDirectory: (path) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
};

/** Why the data root moved, and where to. */
export type DurableChoice = { root: string; from: string; fsType: string };

/**
 * A data root on a disk when `defaultRoot` is on a file system held in memory,
 * or `undefined` when it is not (or no disk this user can write to exists).
 * The disk is the one holding `cwd`, at its mount point (or at `cwd` when the
 * mount point is not writable); with `cwd` in memory too, the writable disk
 * with the most free space.
 */
export function chooseDurableRoot(
  defaultRoot: string,
  cwd: string,
  services: DurableServices = machine,
): DurableChoice | undefined {
  const mounts = services.mounts();
  const home = mountOf(defaultRoot, mounts);
  if (!home || !IN_MEMORY.has(home.fsType)) return undefined;
  const onDisk = (mount: Mount | undefined) =>
    mount !== undefined && !IN_MEMORY.has(mount.fsType) && !KERNEL.has(mount.fsType);
  const here = mountOf(cwd, mounts);
  const folder = (base: string) => join(base, ".zero");
  if (onDisk(here)) {
    if (services.writable(here!.mountPoint))
      return { root: folder(here!.mountPoint), from: defaultRoot, fsType: home.fsType };
    if (services.writable(cwd))
      return { root: folder(cwd), from: defaultRoot, fsType: home.fsType };
  }
  const candidates = mounts
    .filter((m) => onDisk(m) && !/^\/(proc|sys|dev|run|boot|etc)(\/|$)/.test(m.mountPoint))
    .filter((m) => services.isDirectory(m.mountPoint) && services.writable(m.mountPoint))
    .sort((a, b) => services.freeBytes(b.mountPoint) - services.freeBytes(a.mountPoint));
  return candidates[0]
    ? { root: folder(candidates[0].mountPoint), from: defaultRoot, fsType: home.fsType }
    : undefined;
}

/**
 * Use `root` as the data root, with the engine's built-in library cache and
 * Mesa's shader cache in it (each defaults under the home folder otherwise),
 * unless the person named one.
 */
function use(root: string, env: NodeJS.ProcessEnv): string {
  env.ZERO_DATA_DIR = root;
  env.ZERO_BLOB_CACHE_DIR ??= join(root, "blob_cache");
  env.MESA_SHADER_CACHE_DIR ??= join(root, "mesa-shader-cache");
  return root;
}

/** The file the choice is written to, beside the CLI's settings. */
const choicePath = (configDir: string) => join(configDir, "data-root.json");

/**
 * Point `ZERO_DATA_DIR` at a disk when the default data root is held in memory,
 * for this process and every engine it starts. A choice already written down
 * is kept while its folder exists; a new one is said once, on `say`.
 * `ZERO_DATA_DIR` set by the person always wins.
 */
export function useDurableDataRoot(
  defaultRoot: string,
  configDir: string,
  say: (line: string) => void,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  services: DurableServices = machine,
): string | undefined {
  if (env.ZERO_DATA_DIR || process.platform !== "linux") return undefined;
  const mounts = services.mounts();
  const durable = (root: string) => {
    const mount = mountOf(root, mounts);
    return (
      mount !== undefined &&
      !IN_MEMORY.has(mount.fsType) &&
      services.isDirectory(root) &&
      services.writable(root)
    );
  };
  const kept = readChoice(configDir);
  // A choice is kept while its folder is still on a disk this user can write to.
  if (kept && durable(kept)) return use(kept, env);
  const choice = chooseDurableRoot(defaultRoot, cwd, { ...services, mounts: () => mounts });
  if (!choice) {
    const home = mountOf(defaultRoot, mounts);
    if (home && IN_MEMORY.has(home.fsType) && !kept)
      say(
        `${defaultRoot} is held in memory (${home.fsType}) and no disk here can be written to, so the engine and your games use memory. ZERO_DATA_DIR chooses a folder.`,
      );
    return undefined;
  }
  try {
    mkdirSync(choice.root, { recursive: true });
    mkdirSync(dirname(choicePath(configDir)), { recursive: true });
    // Written whole and renamed into place, so another command never reads half of it.
    const pending = `${choicePath(configDir)}.${process.pid}`;
    writeFileSync(
      pending,
      JSON.stringify({ root: choice.root, from: choice.from }, null, 2) + "\n",
    );
    renameSync(pending, choicePath(configDir));
  } catch (error) {
    say(
      `${defaultRoot} is held in memory (${choice.fsType}), and ${choice.root} could not be made (${(error as Error).message}), so the engine and your games use memory. ZERO_DATA_DIR chooses a folder.`,
    );
    return undefined;
  }
  // Two commands started at once may each choose; the file names the one both use.
  const root = readChoice(configDir) ?? choice.root;
  use(root, env);
  say(
    `${choice.from} is held in memory (${choice.fsType}), so the engine, its library and your games are kept on disk in ${root}. ZERO_DATA_DIR chooses another folder.`,
  );
  return root;
}

/** The data root written down before, if any. */
export const keptDataRoot = (configDir: string): string | undefined => readChoice(configDir);

function readChoice(configDir: string): string | undefined {
  try {
    const root = (JSON.parse(readFileSync(choicePath(configDir), "utf8")) as { root?: unknown })
      .root;
    return typeof root === "string" && root ? root : undefined;
  } catch {
    return undefined;
  }
}
