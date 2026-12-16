// What the engine needs from the computer it runs on, checked at every start
// and put back when it is gone. A persistent agent computer (a Grok Bot
// computer, a ChatGPT dot) keeps its home folder across sessions while its
// platform image is replaced underneath: an image update removes every
// system package installed by hand, so the libraries and the CPU driver the
// CLI installed for the engine are gone the next time it starts. The CLI
// remembers what it set up (`runtime.json` in the data root) and, before an
// engine starts, checks that and the libraries the engine cannot start
// without; what is missing it installs again and says so in one line.

import { execFile, spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { dataDir } from "./config.js";
import { installedCpuDriver } from "./cpu-driver.js";
import {
  RUNTIME_LIBRARY_PACKAGES,
  debianPackage,
  linuxFamily,
  readOsRelease,
} from "./runtime-libraries.js";

/** What the CLI set up on this computer for the engine, as `runtime.json` keeps it. */
export type RuntimeRecord = {
  /** The renderer the engine draws with here: a GPU, or the CPU (Mesa lavapipe). */
  rendering?: "gpu" | "cpu";
  /** The system packages the CLI installed for the engine. */
  packages?: string[];
  /** Whether the CLI unpacked a CPU Vulkan driver for this user (`cpu-driver.ts`). */
  userDriver?: boolean;
};

/**
 * The libraries an engine start needs from the system: the ones the engine's
 * executable names to the loader, and the Vulkan loader every renderer goes
 * through.
 */
export const START_LIBRARIES = [
  "libstdc++.so.6",
  "libgcc_s.so.1",
  "libssl.so.3",
  "libcrypto.so.3",
  "libudev.so.1",
  "libvulkan.so.1",
];

export const runtimeRecordPath = () => join(dataDir(), "runtime.json");

/** The log the package manager's output goes to when the CLI installs for the engine. */
export const runtimeLogPath = () => join(dataDir(), "runtime-install.log");

/** What the CLI set up on this computer, or nothing when it set up nothing. */
export function readRuntimeRecord(): RuntimeRecord {
  try {
    const value = JSON.parse(readFileSync(runtimeRecordPath(), "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as RuntimeRecord)
      : {};
  } catch {
    return {};
  }
}

/** Add `change` to what the CLI keeps about this computer; packages are added to the ones kept. */
export function rememberRuntime(change: RuntimeRecord): void {
  const record = { ...readRuntimeRecord(), ...change };
  if (change.packages)
    record.packages = [
      ...new Set([...(readRuntimeRecord().packages ?? []), ...change.packages]),
    ].sort();
  mkdirSync(dataDir(), { recursive: true });
  const pending = `${runtimeRecordPath()}.${process.pid}`;
  writeFileSync(pending, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  renameSync(pending, runtimeRecordPath());
}

/** The libraries `ldconfig -p` lists as the loader's cache holds them. */
export function cachedLibraries(listing: string): Set<string> {
  const names = new Set<string>();
  for (const line of listing.split(/\r?\n/)) {
    const name = /^\s+(\S+)\s+\(/.exec(line)?.[1];
    if (name) names.add(name);
  }
  return names;
}

/**
 * The packages `dpkg-query -W -f '${Package}\t${db:Status-Abbrev}\n'` lists as
 * installed (`ii`).
 */
export function installedPackages(listing: string): Set<string> {
  const names = new Set<string>();
  for (const line of listing.split(/\r?\n/)) {
    const [name, status] = line.split("\t");
    // A package name carries its architecture where several are installed (`libssl3t64:amd64`).
    if (name && status?.startsWith("ii")) names.add(name.replace(/:[a-z0-9]+$/, ""));
  }
  return names;
}

/** What is missing, and the packages that put it back. */
export type RuntimeLack = {
  /** The libraries the loader cannot find. */
  libraries: string[];
  /** The packages to install: the ones that provide those libraries, and the ones the CLI installed that are gone. */
  packages: string[];
  /** Whether the CPU driver the CLI unpacked for this user is gone. */
  userDriver: boolean;
};

const exec = promisify(execFile);

/** Run `program`, answering its standard output even when it ends with a failure (as `dpkg-query` does for a package it does not know). */
async function output(program: string, args: string[]): Promise<string | undefined> {
  try {
    return (
      await exec(program, args, { encoding: "utf8", timeout: 20_000, maxBuffer: 8 * 1024 * 1024 })
    ).stdout;
  } catch (error) {
    const failure = error as { stdout?: unknown; code?: unknown };
    if (failure.code === "ENOENT") return undefined;
    return typeof failure.stdout === "string" ? failure.stdout : undefined;
  }
}

/** What the repair reads and does; a test stands in for each. */
export type RepairServices = {
  platform: string;
  release(): string;
  /** `ldconfig -p`'s listing, or nothing where no `ldconfig` runs. */
  libraries(): Promise<string | undefined>;
  /** `dpkg-query`'s listing of `packages`, or nothing where there is no dpkg. */
  packages(packages: string[]): Promise<string | undefined>;
  root: boolean;
  /** Whether `sudo -n` runs a command without asking for a password. */
  sudo(): Promise<boolean>;
  /** Run the package manager, its output going to `log`; rejects naming how it ended. */
  install(command: { program: string; args: string[] }, log: string): Promise<void>;
  userDriver(): string | undefined;
  installUserDriver(): Promise<void>;
};

export const defaultRepairServices = (): RepairServices => ({
  platform: process.platform,
  release: readOsRelease,
  libraries: async () => {
    for (const program of ["/sbin/ldconfig", "/usr/sbin/ldconfig", "ldconfig"]) {
      const listing = await output(program, ["-p"]);
      if (listing) return listing;
    }
    return undefined;
  },
  packages: (packages) =>
    output("dpkg-query", ["-W", "-f", "${Package}\t${db:Status-Abbrev}\n", ...packages]),
  root: process.getuid?.() === 0,
  sudo: async () => {
    try {
      await exec("sudo", ["-n", "true"], { timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  },
  install: (command, log) => runQuietly(command, log),
  userDriver: installedCpuDriver,
  installUserDriver: async () => {
    const { installUserCpuDriver } = await import("./cpu-driver.js");
    await installUserCpuDriver({ log: () => {} });
  },
});

/** Run `command` with its output appended to the file `log`. */
export async function runQuietly(
  command: { program: string; args: string[] },
  log: string,
): Promise<void> {
  mkdirSync(dataDir(), { recursive: true });
  const file = createWriteStream(log, { flags: "a", mode: 0o600 });
  file.write(`$ ${command.program} ${command.args.join(" ")}\n`);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command.program, command.args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" },
      });
      child.stdout.pipe(file, { end: false });
      child.stderr.pipe(file, { end: false });
      child.once("error", reject);
      child.once("close", (code, signal) =>
        code === 0
          ? resolve()
          : reject(
              new Error(
                `${command.program} ${command.args.join(" ")} ended with ${code ?? signal}`,
              ),
            ),
      );
    });
  } finally {
    await new Promise<void>((resolve) => file.end(resolve));
  }
}

/** The last lines of the file `path`. */
function tail(path: string, lines = 12): string {
  try {
    return readFileSync(path, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/** What an engine start lacks on this computer, from the record of what the CLI set up and the loader's libraries. */
export async function runtimeLack(
  record: RuntimeRecord = readRuntimeRecord(),
  services: RepairServices = defaultRepairServices(),
): Promise<RuntimeLack> {
  const lack: RuntimeLack = { libraries: [], packages: [], userDriver: false };
  if (services.platform !== "linux") return lack;
  const release = services.release();
  const debian = linuxFamily(release) === "debian";
  const listing = await services.libraries();
  if (listing !== undefined) {
    const cached = cachedLibraries(listing);
    lack.libraries = START_LIBRARIES.filter((library) => !cached.has(library));
  }
  if (debian) {
    const wanted = new Set(record.packages ?? []);
    for (const library of lack.libraries)
      wanted.add(debianPackage(RUNTIME_LIBRARY_PACKAGES[library].debian, release));
    if (wanted.size) {
      const listed = await services.packages([...wanted]);
      // With no dpkg to ask, the libraries the loader lacks name what to install.
      const missing =
        listed === undefined
          ? lack.libraries.map((library) =>
              debianPackage(RUNTIME_LIBRARY_PACKAGES[library].debian, release),
            )
          : [...wanted].filter((name) => !installedPackages(listed).has(name));
      lack.packages = [...new Set(missing)].sort();
    }
  }
  lack.userDriver = Boolean(record.userDriver) && !services.userDriver();
  return lack;
}

/**
 * The option that has apt wait for the package database another apt holds
 * (another agent's engine start, the platform's own upgrade after an image
 * update) instead of failing at once.
 */
export const APT_LOCK_WAIT = ["-o", "DPkg::Lock::Timeout=300"];

/** The commands that install `packages` on a Debian-family system, as root or through `sudo -n`. */
export function aptCommands(
  packages: string[],
  root: boolean,
): Array<{ program: string; args: string[] }> {
  const command = (args: string[]) =>
    root
      ? { program: "apt-get", args: [...APT_LOCK_WAIT, ...args] }
      : { program: "sudo", args: ["-n", "apt-get", ...APT_LOCK_WAIT, ...args] };
  return [
    command(["update", "-qq"]),
    command(["install", "-y", "-qq", "--no-install-recommends", ...packages]),
  ];
}

/**
 * Install `packages` with the package manager, its output going to the
 * runtime log. Rejects naming the end of that output when it fails, or when
 * nothing can be installed system-wide here.
 */
export async function installPackages(
  packages: string[],
  services: RepairServices = defaultRepairServices(),
): Promise<"root" | "sudo"> {
  const how = services.root ? "root" : (await services.sudo()) ? "sudo" : undefined;
  if (!how)
    throw new Error(
      `Installing ${packages.join(", ")} takes root access or noninteractive sudo, and this computer has neither.`,
    );
  const log = runtimeLogPath();
  try {
    for (const command of aptCommands(packages, how === "root"))
      await services.install(command, log);
  } catch (error) {
    throw new Error(`${(error as Error).message}. The end of its output (${log}):\n${tail(log)}`);
  }
  return how;
}

/** How a repair names the CPU driver it unpacked for this user again. */
const USER_DRIVER = "the CPU Vulkan driver unpacked for this user";

/**
 * Check what an engine start needs on this computer and put back what is
 * gone: the packages the CLI installed for the engine before, the libraries
 * the engine cannot start without, and the CPU driver it unpacked for this
 * user. Says in one line what it put back; says nothing when nothing was
 * missing. What it cannot put back (no root, no sudo, not a Debian family) is
 * named in one line, and the rest is still put back; the start goes on to
 * name what fails. Answers what it put back, or nothing when it put nothing
 * back.
 */
export async function repairRuntime(
  log: (line: string) => void,
  services: RepairServices = defaultRepairServices(),
  record: RuntimeRecord = readRuntimeRecord(),
): Promise<{ packages: string[]; userDriver: boolean } | undefined> {
  const lack = await runtimeLack(record, services);
  const put: string[] = [];
  let how: string | undefined;
  let installed = false;
  if (lack.packages.length) {
    try {
      how =
        (await installPackages(lack.packages, services)) === "root" ? "apt-get" : "sudo apt-get";
      put.push(...lack.packages);
      installed = true;
    } catch (error) {
      log(
        `This computer lacks ${lack.packages.join(", ")}, which the engine needs, and could not put it back: ${(error as Error).message}`,
      );
    }
  } else if (lack.libraries.length) {
    log(
      `This computer lacks ${lack.libraries.join(", ")}, which the engine needs; install the package${lack.libraries.length === 1 ? "" : "s"} that provide${lack.libraries.length === 1 ? "s" : ""} ${lack.libraries.length === 1 ? "it" : "them"} with your package manager.`,
    );
  }
  if (lack.userDriver) {
    try {
      await services.installUserDriver();
      put.push(USER_DRIVER);
    } catch (error) {
      log(
        `The CPU Vulkan driver unpacked for this user is gone and could not be put back: ${(error as Error).message}`,
      );
    }
  }
  if (!put.length) return undefined;
  // What the CLI had installed (or unpacked) before is put back; what it never installed is installed.
  const kept = new Set(record.packages ?? []);
  const lost = put.filter((item) => kept.has(item) || !lack.packages.includes(item));
  const fresh = put.filter((item) => !lost.includes(item));
  const output = how ? ` (${how}; output in ${runtimeLogPath()})` : "";
  log(
    lost.length
      ? `Put back what the engine needs and this computer lost since it last ran (a platform image update removes installed packages): ${lost.join(", ")}${fresh.length ? `; installed ${fresh.join(", ")}` : ""}${output}.`
      : `Installed what the engine needs to start: ${fresh.join(", ")}${output}.`,
  );
  if (installed) rememberRuntime({ packages: lack.packages });
  return {
    packages: installed ? lack.packages : [],
    userDriver: put.includes(USER_DRIVER),
  };
}
