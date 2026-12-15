// The C library the Linux engine is built against, and this machine's: an
// engine linked against a newer glibc than the system's cannot start, so the
// CLI says so before it downloads one.

import { readFileSync } from "node:fs";

/** The oldest glibc the published Linux engine runs on (its highest `GLIBC_` symbol version). */
export const LINUX_ENGINE_GLIBC = "2.39";

/** Releases whose glibc is at least {@link LINUX_ENGINE_GLIBC}, for messages. */
const NEWER_RELEASES = "Ubuntu 24.04, Debian 13, Fedora 40 or newer";

/**
 * This machine's C library: `{ glibc: "<version>" }`, or `{ glibc: undefined }`
 * where Node runs on another C library (musl, as on Alpine).
 */
export function machineCLibrary(): { glibc: string | undefined } {
  const header = (
    process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined
  )?.header;
  return { glibc: header?.glibcVersionRuntime };
}

/** Whether glibc `found` is at least `needed` (dotted versions). */
export function atLeast(found: string, needed: string): boolean {
  const a = found.split(".").map(Number);
  const b = needed.split(".").map(Number);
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

/**
 * Why the Linux engine cannot run on this machine's C library, or `undefined`
 * when it can.
 */
export function cLibraryProblem(
  library: { glibc: string | undefined } = machineCLibrary(),
  release: string = readRelease(),
): string | undefined {
  const name = releaseName(release);
  const on = name ? ` (${name})` : "";
  if (library.glibc === undefined)
    return (
      `The Zero engine for Linux needs glibc ${LINUX_ENGINE_GLIBC} or newer, and this system${on} runs another C library (such as musl). ` +
      `Run it on a glibc system: ${NEWER_RELEASES}.`
    );
  if (atLeast(library.glibc, LINUX_ENGINE_GLIBC)) return undefined;
  return (
    `The Zero engine for Linux needs glibc ${LINUX_ENGINE_GLIBC} or newer; this system${on} has glibc ${library.glibc}. ` +
    `Installing packages cannot change that: run it on ${NEWER_RELEASES}.`
  );
}

/** Refuse, before anything is downloaded, an engine this machine's C library cannot start. */
export function assertEngineRunsHere(platform: NodeJS.Platform = process.platform): void {
  if (platform !== "linux") return;
  const problem = cLibraryProblem();
  if (problem) throw new Error(`${problem} Nothing was downloaded.`);
}
