// The CLI's own release: what this computer runs, what the newest one is, and
// how to move between them. Each release carries a manifest (`dist.json`), and
// the newest release's is always at the same address.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheDir } from "./config.js";
import { checkedEndpoint } from "./endpoint.js";
import { VERSION } from "./package-version.js";
import { writeAtomicOwnerOnly } from "./replacement-lock.js";

/** The newest release's manifest. `ZERO_CLI_MANIFEST` names another one. */
export const manifestUrl = (): string =>
  process.env.ZERO_CLI_MANIFEST ||
  "https://github.com/OrigoZero/zeromind-plugin/releases/latest/download/dist.json";

/** One CLI release: its version, the archive every channel installs, and the lowest Node major it runs on. */
export type CliRelease = { version: string; url: string; sha256: string; node: string };

/** A release read from JSON, refused when it is not one: its address goes to a package manager. */
export function parseRelease(value: unknown): CliRelease {
  const row = (value ?? {}) as Record<string, unknown>;
  const { version, url, sha256, node } = row;
  if (
    typeof version !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    typeof url !== "string" ||
    !/^[\w:/.[\]-]+$/.test(url) ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    typeof node !== "string" ||
    !/^\d+$/.test(node)
  )
    throw new Error("it names no CLI release");
  return { version, url: checkedEndpoint(url), sha256, node };
}

/** The newest release, read from its manifest. */
export async function newestRelease(timeoutMs = 10_000): Promise<CliRelease> {
  const { request } = await import("./network.js");
  const url = manifestUrl();
  const response = await request(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  try {
    return parseRelease(await response.json());
  } catch (error) {
    throw new Error(`${url} was not understood: ${(error as Error).message}`);
  }
}

/** Whether release `candidate` (X.Y.Z) comes after `current`, which may be a pre-release of X.Y.Z. */
export function isNewer(candidate: string, current: string): boolean {
  const [core, suffix] = current.split(/[-+]/, 2);
  const a = candidate.split(".").map(Number),
    b = core.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return suffix !== undefined && current.includes("-");
}

/** How this CLI came to this computer, read from where its package is. */
export type Installation =
  | { how: "homebrew" | "npx" | "source" | "other"; root: string }
  | { how: "npm"; root: string; prefix: string; name: string };

/** This CLI's package folder, with links followed. */
export const packageRoot = (): string => fileURLToPath(new URL("..", import.meta.url));

export function installation(root = packageRoot(), exists = existsSync): Installation {
  const path = root.split(sep).join("/").replace(/\/+$/, "");
  if (/\/Cellar\/zero\//.test(path)) return { how: "homebrew", root };
  if (/\/_npx\//.test(path)) return { how: "npx", root };
  if (!path.includes("/node_modules/")) return { how: "source", root };
  // npm's global folder: <prefix>/lib/node_modules with <prefix>/bin beside it,
  // and on Windows <prefix>/node_modules with the commands in <prefix>.
  const unix = /^(.*)\/lib\/node_modules\/(@origozero\/[^/]+)$/.exec(path);
  if (unix && exists(`${unix[1]}/bin/zero`))
    return { how: "npm", root, prefix: unix[1] || "/", name: unix[2] };
  const windows = /^(.*)\/node_modules\/(@origozero\/[^/]+)$/.exec(path);
  if (windows && exists(`${windows[1]}/zero.cmd`))
    return { how: "npm", root, prefix: windows[1], name: windows[2] };
  return { how: "other", root };
}

/** What moves this CLI to `release`, as a line to follow. */
export function upgradeStep(release: CliRelease, from: Installation = installation()): string {
  switch (from.how) {
    case "homebrew":
      return "brew update && brew upgrade origozero/tap/zero";
    case "npm":
      return "zero upgrade";
    case "npx":
      return `npx -y ${release.url} <command>`;
    case "source":
      return `git pull && npm ci && npm run build, in ${from.root}`;
    case "other":
      return `install ${release.url} with the package manager that installed this one`;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the daily look keeps, beside the CLI's settings. */
type Seen = { checkedAt?: number; toldAt?: number; newest?: CliRelease };

const seenPath = () => join(cacheDir(), "cli-release.json");

function readSeen(): Seen {
  try {
    const row = JSON.parse(readFileSync(seenPath(), "utf8")) as Record<string, unknown>;
    const time = (value: unknown) => (typeof value === "number" ? value : undefined);
    let newest: CliRelease | undefined;
    try {
      newest = parseRelease(row.newest);
    } catch {
      /* No release seen yet. */
    }
    return { checkedAt: time(row.checkedAt), toldAt: time(row.toldAt), newest };
  } catch {
    return {};
  }
}

const writeSeen = (seen: Seen) =>
  writeAtomicOwnerOnly(seenPath(), JSON.stringify(seen, null, 2) + "\n");

/** Read the newest release in a process of its own, which outlives this command. */
function lookInBackground(): void {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./cli-release-look.js", import.meta.url))],
    { detached: true, stdio: "ignore", windowsHide: true, cwd: dirname(process.execPath) },
  );
  child.on("error", () => {});
  child.unref();
}

/** Keep the newest release for the commands that follow. */
export async function look(): Promise<void> {
  const newest = await newestRelease();
  writeSeen({ ...readSeen(), newest });
}

/** Commands that say the CLI's version themselves, print text a program reads whole, or serve a host. */
const QUIET = new Set([
  "--help",
  "-h",
  "--version",
  "-v",
  "agent",
  "bash-env",
  "doctor",
  "mcp",
  "upgrade",
]);

/**
 * One line when a newer CLI is out, at most once a day. The newest release is
 * asked for at most once a day, in the background, and the answer serves the
 * commands after it, so no command waits for it and a computer that is offline
 * hears nothing. `ZERO_NO_UPDATE_CHECK` turns it off.
 */
export function releaseNotice(
  command: string | undefined,
  now = Date.now(),
  start: () => void = lookInBackground,
): string | undefined {
  if (process.env.ZERO_NO_UPDATE_CHECK || !command || QUIET.has(command)) return undefined;
  const seen = readSeen();
  const due = (at: number | undefined) => at === undefined || at > now || now - at >= DAY_MS;
  const asks = due(seen.checkedAt);
  const newer =
    seen.newest && isNewer(seen.newest.version, VERSION) && due(seen.toldAt)
      ? seen.newest
      : undefined;
  if (!asks && !newer) return undefined;
  try {
    // Written before anything is asked or said, so a settings folder that
    // cannot be written to means silence, never the same line at every command.
    writeSeen({
      ...seen,
      ...(asks ? { checkedAt: now } : {}),
      ...(newer ? { toldAt: now } : {}),
    });
    if (asks) start();
  } catch {
    return undefined;
  }
  return newer && `zero CLI ${newer.version} is out, this is ${VERSION}. To get it: ${upgradeStep(newer)}`;
}

/** `zero --version`: the CLI's number and the engine's, each named. */
export async function versionText(): Promise<string> {
  let engine = "none installed yet";
  try {
    const { keptDataRoot } = await import("./durable-dirs.js");
    const root = process.env.ZERO_DATA_DIR || keptDataRoot(cacheDir());
    if (root) process.env.ZERO_DATA_DIR = root;
    const { installedEngine } = await import("./engine-install.js");
    engine = (await installedEngine())?.version ?? engine;
  } catch (error) {
    engine = `unknown (${(error as Error).message})`;
  }
  return `zero CLI ${VERSION}\nZero engine ${engine}\n`;
}

const quoted = (text: string) => (/^[\w@:/.=+-]+$/.test(text) ? text : `"${text}"`);

/** Run npm with its output on stderr, and answer its exit code. */
function runNpm(args: string[]): Promise<number | null> {
  // On Windows npm is a command file, which only a shell starts.
  const shell = process.platform === "win32";
  return new Promise((resolve, reject) => {
    const child = spawn("npm", shell ? args.map(quoted) : args, {
      stdio: ["ignore", 2, 2],
      shell,
      windowsHide: true,
    });
    child.on("error", reject);
    child.on("exit", resolve);
  });
}

const UPGRADE_USAGE =
  "Usage: zero upgrade   install the newest zero CLI the way this one was installed (zero update installs the newest engine)";

/** `zero upgrade`: the newest CLI in place of this one. */
export async function runUpgradeCli(
  args: string[],
  from: Installation = installation(),
  npm: (args: string[]) => Promise<number | null> = runNpm,
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(UPGRADE_USAGE + "\n");
    return;
  }
  if (args.length) throw new Error(`Unexpected argument: ${args[0]}\n${UPGRADE_USAGE}`);
  const release = await newestRelease(20_000);
  const say = (row: Record<string, unknown>) =>
    process.stdout.write(JSON.stringify(row, null, 2) + "\n");
  if (!isNewer(release.version, VERSION)) {
    say({ cli: VERSION, newest: release.version, updated: false });
    return;
  }
  const node = Number(process.versions.node.split(".")[0]);
  if (node < Number(release.node))
    throw new Error(
      `zero CLI ${release.version} needs Node ${release.node} or newer; this is ${process.version}.`,
    );
  if (from.how !== "npm")
    throw new Error(
      `zero CLI ${release.version} is out, this is ${VERSION}. ${
        from.how === "homebrew" ? "Homebrew installed it, and moves it: " : "To move it: "
      }${upgradeStep(release, from)}`,
    );
  const command = [
    "install",
    "--global",
    "--prefix",
    from.prefix,
    "--no-audit",
    "--no-fund",
    `${from.name}@${release.url}`,
  ];
  process.stderr.write(`Installing zero CLI ${release.version} in ${from.prefix}.\n`);
  const code = await npm(command);
  const placed = (
    JSON.parse(readFileSync(join(from.root, "package.json"), "utf8")) as { version?: string }
  ).version;
  if (code !== 0 || placed !== release.version)
    throw new Error(
      `npm did not install it (exit ${code}); this is still zero CLI ${placed}. Where the folder belongs to another user, run it as that user: npm ${command.map(quoted).join(" ")}`,
    );
  say({ cli: release.version, previous: VERSION, updated: true });
}
