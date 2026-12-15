// The C library the Linux engine is built against, and this machine's: an
// engine linked against a newer glibc than the system's cannot start, so the
// CLI says so before it downloads one.

import { readFileSync } from "node:fs";

/** The oldest glibc the published Linux engine runs on (its highest `GLIBC_` symbol version). */
export const LINUX_ENGINE_GLIBC = "2.39";

/** Releases whose glibc is at least {@link LINUX_ENGINE_GLIBC}, for messages. */
const NEWER_RELEASES = "Ubuntu 24.04, Debian 13, Fedora 40 or newer";

/**
 * This machine's C library: `glibc` names the version Node runs on; `other`
 * is true where Node states it runs on a C library that is not glibc (musl,
 * as on Alpine). Neither is set where Node states nothing.
 */
export type CLibrary = { glibc?: string; other?: boolean };

/** This machine's C library, as Node's diagnostic report states it. */
export function machineCLibrary(): CLibrary {
  let header: { glibcVersionRuntime?: string; glibcVersionCompiler?: string } | undefined;
  try {
    header = (process.report?.getReport() as { header?: typeof header } | undefined)?.header;
  } catch {
    return {};
  }
  if (!header) return {};
  if (header.glibcVersionRuntime) return { glibc: header.glibcVersionRuntime };
  // A Node built for glibc states the version it was compiled against too.
  return header.glibcVersionCompiler ? {} : { other: true };
}

/** Whether glibc `found` is at least `needed` (leading dotted numbers; anything after them is ignored). */
export function atLeast(found: string, needed: string): boolean {
  const numbers = (version: string) =>
    (/^\d+(?:\.\d+)*/.exec(version)?.[0] ?? "0").split(".").map(Number);
  const a = numbers(found);
  const b = numbers(needed);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/** The release `/etc/os-release` names (`PRETTY_NAME`), when it names one. */
function releaseName(release: string): string | undefined {
  return /^PRETTY_NAME=(?:"([^"]*)"|'([^']*)'|(.*))$/m.exec(release)?.slice(1).find(Boolean);
}

function readRelease(): string {
  try {
    return readFileSync("/etc/os-release", "utf8");
  } catch {
    return "";
  }
}

/** Why the Linux engine cannot run on this machine's C library, and what to do. */
export type CLibraryProblem = { detail: string; fix: string };

/**
 * Why the Linux engine cannot run on this machine's C library, or `undefined`
 * when it can (or when Node states nothing about it).
 */
export function cLibraryProblem(
  library: CLibrary = machineCLibrary(),
  release: string = readRelease(),
): CLibraryProblem | undefined {
  const name = releaseName(release);
  const on = name ? ` (${name})` : "";
  if (library.other)
    return {
      detail: `The Zero engine for Linux needs glibc ${LINUX_ENGINE_GLIBC} or newer, and this system${on} runs another C library (such as musl)`,
      fix: `Run it on a glibc system: ${NEWER_RELEASES}.`,
    };
  if (library.glibc === undefined || atLeast(library.glibc, LINUX_ENGINE_GLIBC)) return undefined;
  return {
    detail: `The Zero engine for Linux needs glibc ${LINUX_ENGINE_GLIBC} or newer; this system${on} has glibc ${library.glibc}`,
    fix: `Installing packages cannot change that: run it on ${NEWER_RELEASES}.`,
  };
}

/** An engine this machine's C library cannot start. */
export class CLibraryError extends Error {}

/** Refuse, before it is downloaded, an engine this machine's C library cannot start. */
export function assertEngineRunsHere(platform: NodeJS.Platform = process.platform): void {
  if (platform !== "linux") return;
  const problem = cLibraryProblem();
  if (problem) throw new CLibraryError(`${problem.detail}. ${problem.fix} Nothing was downloaded.`);
}
