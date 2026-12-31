import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createWriteStream, existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  rm,
  stat,
  statfs,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { open as openZip, type Entry, type ZipFile } from "yauzl";
import { lock } from "proper-lockfile";
import { request } from "./network.js";
import { cacheDir, dataDir } from "./config.js";
import { runningEngines } from "./engine-registry.js";
import { issuer } from "./zeromind-client.js";
import { checkedEndpoint } from "./endpoint.js";
import { assertEngineRunsHere } from "./c-library.js";
import { VERSION } from "./package-version.js";

type Asset = {
  PackageId: string;
  Version: string;
  Type: string;
  FileName: string;
  SHA256: string;
  Size: number;
};
export type EngineInstall = { binary: string; version: string; platform: string; sha256: string };
const MAX_PACKAGE = 1024 * 1024 * 1024;
const MAX_EXPANDED = 4 * MAX_PACKAGE;
const runExecutable = promisify(execFile);

async function unpackLinuxAppImage(
  image: string,
  payload: string,
  log: (line: string) => void,
): Promise<string> {
  if (process.platform !== "linux")
    throw new Error("Unpacking a Linux AppImage requires a Linux host");
  const extraction = join(payload, ".appimage");
  await mkdir(extraction);
  await chmod(image, 0o755);
  log("Unpacking Linux AppImage for direct execution.");
  try {
    await runExecutable(image, ["--appimage-extract"], {
      cwd: extraction,
      windowsHide: true,
      timeout: 180000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(
      `Could not unpack the Linux AppImage: ${failure.stderr?.trim() || failure.message}`,
    );
  }
  const entrypoint = join(extraction, "squashfs-root", "AppRun");
  const executable = await realpath(entrypoint);
  containedPath(payload, relative(payload, executable));
  if (!(await stat(executable)).isFile())
    throw new Error("The AppImage has no executable AppRun entrypoint");
  await chmod(executable, 0o755);
  return entrypoint;
}
/** Where the CLI keeps the engines it installs: the data directory, or `ZERO_ENGINE_DIR`. */
export const engineRoot = () => resolve(process.env.ZERO_ENGINE_DIR ?? join(dataDir(), "engines"));

/** Where CLI releases before 0.9 kept engines, in the configuration directory. */
export const legacyEngineRoot = () => resolve(join(cacheDir(), "engines"));

/** How many installed versions are kept: the current one and the one before it. */
export const KEPT_ENGINE_VERSIONS = 2;

/** A version directory's name: `<channel>-<version>-<first 12 of its SHA-256>`. */
const VERSION_DIRECTORY = /^(win|linux|osx)-(\d+(?:\.\d+){2,3})-[0-9a-f]{12}$/;

const compareVersions = (a: string, b: string): number => {
  const av = a.split(".").map(Number),
    bv = b.split(".").map(Number);
  for (let i = 0; i < Math.max(av.length, bv.length); i++)
    if ((av[i] ?? 0) !== (bv[i] ?? 0)) return (av[i] ?? 0) - (bv[i] ?? 0);
  return 0;
};

const inside = (directory: string, path: string): boolean => {
  const rel = relative(directory, path);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
};

/** The executables the engines this CLI started run from: in ZeroMind sessions and on this computer. */
export async function engineBinariesInUse(): Promise<string[]> {
  const { runningLocalEngines } = await import("./local-engine.js");
  return [
    ...(await runningEngines()).map((e) => e.binary),
    ...runningLocalEngines().flatMap((e) => (e.binary ? [e.binary] : [])),
  ];
}

/**
 * Keep the current engine version and the `keep - 1` newest before it (by
 * default the one before it), and remove the other versions of the current
 * channel, every version a channel other than the current one left, and the
 * versions an older CLI kept in the configuration directory. The current
 * version and any version a running engine was launched from stay. Answers
 * the directories removed.
 */
export async function pruneEngines(
  root: string,
  current: EngineInstall,
  log: (line: string) => void,
  keep = KEPT_ENGINE_VERSIONS,
): Promise<string[]> {
  const running = await engineBinariesInUse();
  const used = (directory: string) =>
    inside(directory, current.binary) || running.some((binary) => inside(directory, binary));
  const removed: string[] = [];
  // Pruning is housekeeping: a version that cannot be removed now (an engine
  // the CLI did not launch runs from it, on Windows) is named and left for the next install.
  const remove = async (directory: string) => {
    try {
      await rm(directory, { recursive: true, force: true });
      removed.push(directory);
    } catch (error) {
      log(
        `Could not remove the older engine ${directory} (${(error as Error).message}); it is tried again on the next install.`,
      );
    }
  };
  const versions: Array<{ directory: string; version: string }> = [];
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const match = VERSION_DIRECTORY.exec(name);
    if (!match) continue;
    const directory = join(root, name);
    if (match[1] !== current.platform) {
      if (!used(directory)) await remove(directory);
      continue;
    }
    versions.push({ directory, version: match[2] });
  }
  versions.sort((a, b) => compareVersions(b.version, a.version));
  // The current version, the newest of the others, and every version an engine runs from.
  let others = 0;
  for (const v of versions) {
    if (used(v.directory)) continue;
    if (others < keep - 1) others++;
    else await remove(v.directory);
  }
  const legacy = legacyEngineRoot();
  if (!process.env.ZERO_ENGINE_DIR && legacy !== root && existsSync(legacy)) {
    for (const name of await readdir(legacy).catch(() => [] as string[])) {
      const directory = join(legacy, name);
      if (VERSION_DIRECTORY.test(name) && !used(directory)) await remove(directory);
    }
    await rm(join(legacy, "current.json"), { force: true }).catch(() => undefined);
    // An older CLI's lock and anything else it left keep the directory; an empty one goes.
    await rmdir(legacy).catch(() => undefined);
  }
  if (removed.length)
    log(`Removed ${removed.length} older engine ${removed.length === 1 ? "version" : "versions"}: ${removed.map((d) => basename(d)).join(", ")}.`);
  return removed;
}

/** The bytes the files under `path` hold, links counted as links. */
export async function folderBytes(path: string): Promise<number> {
  let total = 0;
  const pending = [path];
  while (pending.length) {
    const at = pending.pop()!;
    let info;
    try {
      info = await lstat(at);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      for (const name of await readdir(at).catch(() => [] as string[])) pending.push(join(at, name));
    } else total += info.size;
  }
  return total;
}

/** An installed engine version, as `zero engine list` shows it. */
export type InstalledVersion = {
  version: string;
  platform: string;
  directory: string;
  bytes: number;
  size: string;
  current: boolean;
  /** How many engines this CLI started run from it. */
  running: number;
};

/** `bytes` for a person: MiB, or GiB past a thousand of them. */
export function sizeText(bytes: number): string {
  const mib = bytes / 1048576;
  return mib >= 1000 ? `${(mib / 1024).toFixed(1)} GiB` : `${Math.round(mib)} MiB`;
}

/** The engine versions installed under `root`, newest first, with their sizes and what runs from each. */
export async function installedVersions(root: string = engineRoot()): Promise<InstalledVersion[]> {
  const current = await installedEngine();
  const running = await engineBinariesInUse();
  const versions: InstalledVersion[] = [];
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const match = VERSION_DIRECTORY.exec(name);
    if (!match) continue;
    const directory = join(root, name);
    const bytes = await folderBytes(directory);
    versions.push({
      version: match[2],
      platform: match[1],
      directory,
      bytes,
      size: sizeText(bytes),
      current: Boolean(current && inside(directory, current.binary)),
      running: running.filter((binary) => inside(directory, binary)).length,
    });
  }
  return versions.sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * Move a version an older CLI installed in the configuration directory into
 * `root`, so the same release is not downloaded again. Answers whether it moved.
 */
async function adoptLegacyVersion(root: string, name: string): Promise<boolean> {
  const legacy = legacyEngineRoot();
  if (process.env.ZERO_ENGINE_DIR || legacy === root) return false;
  const from = join(legacy, name);
  if (!existsSync(join(from, "zero-cli-install.json"))) return false;
  const to = join(root, name);
  try {
    const record = JSON.parse(
      await readFile(join(from, "zero-cli-install.json"), "utf8"),
    ) as EngineInstall;
    const binary = relative(from, record.binary);
    containedPath(from, binary.split(sep).join("/"));
    await rename(from, to);
    await writeFile(
      join(to, "zero-cli-install.json"),
      JSON.stringify({ ...record, binary: join(to, binary) }),
    );
    return true;
  } catch {
    // Another filesystem, or a record that does not match: the release is downloaded instead.
    return false;
  }
}

export function platformChannel(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === "win32" && arch === "x64") return "win";
  if (platform === "linux" && arch === "x64") return "linux";
  if (platform === "darwin" && arch === "arm64") return "osx";
  throw new Error(
    `No native release is advertised for ${platform}/${arch}; use an existing engine session or --bin <executable>.`,
  );
}

export function chooseRelease(assets: Asset[], version?: string): Asset {
  const candidates = assets.filter(
    (a) => a.PackageId === "ZeroEngine" && a.Type === "Full" && (!version || a.Version === version),
  );
  for (const a of candidates) {
    if (
      !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(a.Version) ||
      !/^[A-Za-z0-9_.-]+\.nupkg$/.test(a.FileName) ||
      !/^[a-f0-9]{64}$/i.test(a.SHA256) ||
      !Number.isSafeInteger(a.Size) ||
      a.Size <= 0 ||
      a.Size > MAX_PACKAGE
    ) {
      throw new Error("Release metadata has an invalid version, filename, checksum or size");
    }
  }
  candidates.sort((a, b) => {
    const av = a.Version.split(".").map(Number),
      bv = b.Version.split(".").map(Number);
    for (let i = 0; i < Math.max(av.length, bv.length); i++)
      if ((av[i] ?? 0) !== (bv[i] ?? 0)) return (bv[i] ?? 0) - (av[i] ?? 0);
    return 0;
  });
  if (!candidates[0])
    throw new Error(
      `No full engine package${version ? ` for version ${version}` : ""} is available`,
    );
  return candidates[0];
}

export function containedPath(root: string, name: string): string {
  if (name.includes("\\") || name.includes("\0") || /^[a-z]:/i.test(name) || isAbsolute(name))
    throw new Error(`Unsafe archive path: ${name}`);
  const full = resolve(root, name);
  const rel = relative(root, full);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error(`Unsafe archive path: ${name}`);
  return full;
}

/** Extract `archive` into `destination`, refusing paths that leave it and archives past the limits. */
export async function unzip(
  archive: string,
  destination: string,
  what = "Engine archive",
): Promise<string[]> {
  const zip = await new Promise<ZipFile>((resolveZip, reject) =>
    openZip(archive, { lazyEntries: true }, (error, file) =>
      error ? reject(error) : resolveZip(file!),
    ),
  );
  const files: string[] = [],
    links: Array<{ path: string; target: string }> = [];
  let expanded = 0,
    entries = 0;
  await new Promise<void>((done, reject) => {
    let ended = false;
    const fail = (error: unknown) => {
      if (!ended) {
        ended = true;
        zip.close();
        reject(error);
      }
    };
    zip.on("error", fail);
    zip.on("end", () => {
      ended = true;
      done();
    });
    zip.on("entry", (entry: Entry) => {
      void (async () => {
        if (++entries > 20000 || (expanded += entry.uncompressedSize) > MAX_EXPANDED)
          throw new Error(`${what} exceeds extraction limits`);
        const path = containedPath(destination, entry.fileName.replace(/\/$/, ""));
        const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
        if (entry.fileName.endsWith("/")) {
          await mkdir(path, { recursive: true });
          zip.readEntry();
          return;
        }
        await mkdir(dirname(path), { recursive: true });
        const stream = await new Promise<Readable>((r, j) =>
          zip.openReadStream(entry, (e, s) => (e ? j(e) : r(s!))),
        );
        if ((mode & 0o170000) === 0o120000) {
          if (entry.uncompressedSize > 4096) throw new Error("Archive symlink is too long");
          const chunks: Buffer[] = [];
          for await (const chunk of stream) chunks.push(Buffer.from(chunk));
          const target = Buffer.concat(chunks).toString("utf8");
          if (isAbsolute(target) || target.includes("\\") || /^[a-z]:/i.test(target))
            throw new Error("Archive symlink must be relative");
          containedPath(
            destination,
            relative(destination, resolve(dirname(path), target))
              .split(sep)
              .join("/"),
          );
          links.push({ path, target });
        } else {
          if (mode & 0o170000 && (mode & 0o170000) !== 0o100000)
            throw new Error("Archive carries an unsupported file type");
          await pipeline(
            stream,
            createWriteStream(path, { flags: "wx", mode: mode & 0o777 || 0o644 }),
          );
          files.push(path);
        }
        zip.readEntry();
      })().catch(fail);
    });
    zip.readEntry();
  });
  // File extraction finishes before any link is created, keeping archive writes inside the new directory.
  for (const link of links) await symlink(link.target, link.path);
  return files;
}

export async function installedEngine(): Promise<EngineInstall | undefined> {
  try {
    const record = JSON.parse(
      await readFile(join(engineRoot(), "current.json"), "utf8"),
    ) as EngineInstall;
    if (existsSync(record.binary)) return record;
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function activate(root: string, record: EngineInstall): Promise<void> {
  const pending = join(root, `current-${randomUUID()}.json`);
  try {
    await writeFile(pending, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    await rename(pending, join(root, "current.json"));
  } finally {
    await rm(pending, { force: true });
  }
}

export async function installEngine(
  options: {
    version?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    log?: (line: string) => void;
  } = {},
): Promise<EngineInstall> {
  const log = options.log ?? ((s) => process.stderr.write(s + "\n"));
  const channel = platformChannel(options.platform, options.arch);
  const root = engineRoot();
  await mkdir(root, { recursive: true });
  const releaseLock = await lock(root, { stale: 120000, update: 10000 });
  const stage = join(root, `.install-${randomUUID()}`);
  try {
    const base = checkedEndpoint(`${issuer()}/engine/updates/`);
    const response = await request(new URL(`releases.${channel}.json`, base), {
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Engine release discovery failed (${response.status})`);
    const manifest = (await response.json()) as { Assets: Asset[] };
    if (!Array.isArray(manifest.Assets))
      throw new Error("Engine release manifest contains no assets");
    const asset = chooseRelease(manifest.Assets, options.version);
    const directory = join(
      root,
      `${channel}-${asset.Version}-${asset.SHA256.slice(0, 12).toLowerCase()}`,
    );
    const current = await installedEngine();
    if (
      current?.version === asset.Version &&
      current.platform === channel &&
      current.sha256.toLowerCase() === asset.SHA256.toLowerCase()
    ) {
      log(`Engine ${asset.Version} is installed.`);
      await pruneEngines(root, current, log);
      return current;
    }
    if (!existsSync(directory) && (await adoptLegacyVersion(root, basename(directory))))
      log(`Moved engine ${asset.Version} into ${root}.`);
    if (existsSync(directory)) {
      const recovered = JSON.parse(
        await readFile(join(directory, "zero-cli-install.json"), "utf8"),
      ) as EngineInstall;
      const binary = containedPath(
        directory,
        relative(directory, recovered.binary).split(sep).join("/"),
      );
      if (
        recovered.version !== asset.Version ||
        recovered.platform !== channel ||
        recovered.sha256.toLowerCase() !== asset.SHA256.toLowerCase() ||
        !existsSync(binary)
      ) {
        throw new Error(`The existing engine directory does not match its release: ${directory}`);
      }
      await activate(root, recovered);
      log(`Engine ${asset.Version} selected.`);
      await pruneEngines(root, recovered, log);
      return recovered;
    }
    // An engine for this machine that its C library cannot start is not downloaded.
    if (options.platform === undefined) assertEngineRunsHere();
    const space = await statfs(root);
    if (space.bavail * space.bsize < asset.Size * 5)
      throw new Error(`Engine installation needs at least ${asset.Size * 5} free bytes at ${root}`);
    log(`Installing Zero engine ${asset.Version}: ${Math.ceil(asset.Size / 1048576)} MiB download.`);
    await mkdir(stage);
    const archive = join(stage, "package.nupkg"),
      payload = join(stage, "payload");
    await mkdir(payload);
    const download = await request(new URL(asset.FileName, base), {
      signal: AbortSignal.timeout(600000),
      redirect: "error",
    });
    if (!download.ok || !download.body)
      throw new Error(`Engine download failed (${download.status})`);
    let received = 0,
      last = -1;
    const digest = createHash("sha256");
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > asset.Size) {
          callback(new Error("Engine download exceeds its advertised size"));
          return;
        }
        digest.update(chunk);
        const step = Math.floor((received * 10) / asset.Size);
        if (step !== last) {
          log(`Download ${Math.min(step * 10, 100)}%`);
          last = step;
        }
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(download.body as Parameters<typeof Readable.fromWeb>[0]),
      meter,
      createWriteStream(archive, { flags: "wx" }),
    );
    if (
      received !== asset.Size ||
      digest.digest("hex").toLowerCase() !== asset.SHA256.toLowerCase()
    )
      throw new Error("Engine package checksum or size does not match the release");
    const files = await unzip(archive, payload);
    let matches = files.filter((p) =>
      channel === "win" ? /[\\/]native\.exe$/i.test(p) : /[\\/]native$/.test(p),
    );
    if (matches.length === 0 && channel === "linux") {
      const images = files.filter((path) => /\.AppImage$/i.test(path));
      if (images.length === 1) {
        matches = [await unpackLinuxAppImage(images[0], payload, log)];
        // The unpacked tree is what runs; the image itself is not kept beside it.
        await rm(images[0]);
      }
    }
    if (matches.length !== 1)
      throw new Error(
        `Engine package must contain exactly one native executable; found ${matches.length}`,
      );
    if (process.platform !== "win32") await chmod(matches[0], 0o755);
    const binaryRelative = relative(payload, matches[0]);
    const record: EngineInstall = {
      binary: join(directory, binaryRelative),
      version: asset.Version,
      platform: channel,
      sha256: asset.SHA256,
    };
    await writeFile(join(payload, "zero-cli-install.json"), JSON.stringify(record));
    // An existing version directory belongs to an earlier install and is preserved.
    if (existsSync(directory))
      throw new Error(
        `Engine version directory already exists: ${directory}. Select its executable with --bin or inspect the earlier installation.`,
      );
    await rename(payload, directory);
    await activate(root, record);
    log(`Engine ${asset.Version} is ready.`);
    await pruneEngines(root, record, log);
    return record;
  } finally {
    // stage is a fresh UUID directory made by this invocation under the selected engine root.
    await rm(stage, { recursive: true, force: true });
    await releaseLock();
  }
}

/**
 * Install the newest engine release in place of the installed one, as
 * `zero update` does: the release replaces the current engine, older
 * versions no engine runs from are removed, and the engines that run on an
 * older version are named with what moves them.
 */
export async function updateEngine(log: (line: string) => void): Promise<Record<string, unknown>> {
  const before = await installedEngine();
  const installed = await installEngine({ log });
  const { repairRuntime } = await import("./runtime-repair.js");
  await repairRuntime(log);
  const { runningLocalEngines, reopenCommand, engineFlag } = await import("./local-engine.js");
  const { runningEngines: hosted } = await import("./engine-registry.js");
  const older = [
    ...runningLocalEngines()
      .filter((e) => e.binary && e.binary !== installed.binary)
      .map((e) => ({
        engine: e.name,
        move: `zero close ${engineFlag(e.name)} && ${reopenCommand(e)}`,
      })),
    ...(await hosted())
      .filter((e) => e.binary !== installed.binary)
      .map((e) => ({ engine: e.sessionId ?? `process ${e.pid}`, world: e.world, move: `zero close --session ${e.sessionId ?? "<id>"} && zero open ${e.world} --headless` })),
  ];
  return {
    product: "Zero engine",
    version: installed.version,
    ...(before && before.version !== installed.version ? { previous: before.version } : {}),
    updated: !before || before.version !== installed.version || before.sha256 !== installed.sha256,
    binary: installed.binary,
    versions: (await installedVersions()).map(({ version, size, current, running }) => ({ version, size, current, running })),
    ...(older.length
      ? {
          on_older_versions: older,
          note: "These engines keep running on the version they started with until they stop; each line closes one and starts it again on the new engine, with its game.",
        }
      : {}),
  };
}

/** `zero update`: the newest engine in place of the installed one. */
export async function runUpdateCli(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: zero update   install the newest engine release in place of the installed one (zero upgrade installs the newest zero CLI)\n");
    return;
  }
  if (args.length) throw new Error(`Unexpected argument: ${args[0]}\nUsage: zero update`);
  const log = (line: string) => process.stderr.write(line + "\n");
  process.stdout.write(JSON.stringify(await updateEngine(log), null, 2) + "\n");
}

export async function runEngineCli(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  const usage =
    "Usage: zero engine install [--version <version>] [--software-rendering] | update | list | prune | status | doctor [--software-rendering] [--bin <path>]";
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(usage + "\n");
    return;
  }
  if (command === "doctor") {
    let softwareRendering = false;
    let bin: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--software-rendering") softwareRendering = true;
      else if (rest[i] === "--bin" && rest[i + 1] && !rest[i + 1].startsWith("--")) bin = rest[++i];
      else throw new Error(usage);
    }
    const { checkHeadlessRenderer, findEngine } = await import("./engine-launch.js");
    const binary = await findEngine(bin);
    if (!binary)
      throw new Error("No native engine found. Run zero engine install, then zero engine doctor.");
    const renderer = await checkHeadlessRenderer(binary, {
      world: "",
      headless: true,
      softwareRendering,
    });
    process.stdout.write(JSON.stringify({ binary, renderer }, null, 2) + "\n");
    return;
  }
  if (command === "update") {
    await runUpdateCli(rest);
    return;
  }
  if (command === "list" && rest.length === 0) {
    const versions = await installedVersions();
    const total = versions.reduce((sum, v) => sum + v.bytes, 0);
    process.stdout.write(
      JSON.stringify(
        {
          root: engineRoot(),
          versions: versions.map(({ version, platform, size, bytes, current, running, directory }) => ({
            version,
            platform,
            size,
            bytes,
            current,
            running,
            directory,
          })),
          total: sizeText(total),
          note: `zero update installs the newest release and keeps the one before it; zero engine prune removes every version but the current one and those an engine runs from.`,
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }
  if (command === "prune" && rest.length === 0) {
    const current = await installedEngine();
    if (!current) throw new Error("No engine is installed; zero engine install installs one.");
    const before = await installedVersions();
    const removed = await pruneEngines(engineRoot(), current, (line) => process.stderr.write(line + "\n"), 1);
    const freed = before.filter((v) => removed.includes(v.directory)).reduce((sum, v) => sum + v.bytes, 0);
    process.stdout.write(
      JSON.stringify(
        {
          removed: before.filter((v) => removed.includes(v.directory)).map((v) => ({ version: v.version, size: v.size })),
          freed: sizeText(freed),
          kept: (await installedVersions()).map(({ version, size, current, running }) => ({ version, size, current, running })),
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }
  if (command === "status" && rest.length === 0) {
    process.stdout.write(
      JSON.stringify(
        {
          product: "Zero engine",
          ...((await installedEngine()) ?? { installed: false }),
          cli: VERSION,
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }
  if (command !== "install") throw new Error(usage);
  let version: string | undefined;
  let softwareRendering = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--software-rendering") softwareRendering = true;
    else if (rest[i] === "--version" && rest[i + 1] && !rest[i + 1].startsWith("--"))
      version = rest[++i];
    else throw new Error(usage);
  }
  const result = await installEngine({ version });
  const renderer = softwareRendering
    ? await (await import("./software-rendering.js")).setupSoftwareRendering(result.binary)
    : undefined;
  process.stdout.write(
    JSON.stringify({ product: "Zero engine", ...result, ...(renderer ? { renderer } : {}) }, null, 2) + "\n",
  );
}
