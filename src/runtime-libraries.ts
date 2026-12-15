// The shared libraries the Linux engine loads, and the package each Linux
// family provides it in, so a missing one is named with what to install.

import { readFileSync } from "node:fs";

export type LinuxFamily = "debian" | "fedora" | "arch" | "suse" | "nixos";

const FAMILY_NAMES: Record<LinuxFamily, string> = {
  debian: "Debian and Ubuntu",
  fedora: "Fedora and RHEL",
  arch: "Arch Linux",
  suse: "openSUSE",
  nixos: "NixOS",
};

const INSTALL_COMMAND: Record<LinuxFamily, (pkg: string) => string> = {
  debian: (pkg) => `sudo apt-get install ${pkg}`,
  fedora: (pkg) => `sudo dnf install ${pkg}`,
  arch: (pkg) => `sudo pacman -S ${pkg}`,
  suse: (pkg) => `sudo zypper install ${pkg}`,
  nixos: (pkg) =>
    `add pkgs.${pkg} to programs.nix-ld.libraries, or run the engine with it on LD_LIBRARY_PATH`,
};

/** Each library the engine's executable needs (its `NEEDED` entries and the Vulkan loader), by package per family. */
export const RUNTIME_LIBRARY_PACKAGES: Record<string, Record<LinuxFamily, string>> = {
  "libstdc++.so.6": {
    debian: "libstdc++6",
    fedora: "libstdc++",
    arch: "gcc-libs",
    suse: "libstdc++6",
    nixos: "stdenv.cc.cc.lib",
  },
  "libgcc_s.so.1": {
    debian: "libgcc-s1",
    fedora: "libgcc",
    arch: "gcc-libs",
    suse: "libgcc_s1",
    nixos: "stdenv.cc.cc.lib",
  },
  "libssl.so.3": {
    debian: "libssl3t64",
    fedora: "openssl-libs",
    arch: "openssl",
    suse: "libopenssl3",
    nixos: "openssl",
  },
  "libcrypto.so.3": {
    debian: "libssl3t64",
    fedora: "openssl-libs",
    arch: "openssl",
    suse: "libopenssl3",
    nixos: "openssl",
  },
  "libudev.so.1": {
    debian: "libudev1",
    fedora: "systemd-libs",
    arch: "systemd-libs",
    suse: "libudev1",
    nixos: "systemd",
  },
  "libdbus-1.so.3": {
    debian: "libdbus-1-3",
    fedora: "dbus-libs",
    arch: "dbus",
    suse: "libdbus-1-3",
    nixos: "dbus",
  },
  "libasound.so.2": {
    debian: "libasound2t64",
    fedora: "alsa-lib",
    arch: "alsa-lib",
    suse: "libasound2",
    nixos: "alsa-lib",
  },
  "libvulkan.so.1": {
    debian: "libvulkan1",
    fedora: "vulkan-loader",
    arch: "vulkan-icd-loader",
    suse: "libvulkan1",
    nixos: "vulkan-loader",
  },
};

/** The family an `/etc/os-release` belongs to, from its `ID` and `ID_LIKE`. */
export function linuxFamily(release: string): LinuxFamily | undefined {
  const values = new Map(
    release.split(/\r?\n/).flatMap((line) => {
      const match = line.match(/^(ID|ID_LIKE)=(?:"([^"]*)"|'([^']*)'|(\S+))$/);
      return match ? [[match[1], match[2] ?? match[3] ?? match[4]]] : [];
    }),
  );
  const ids = [values.get("ID"), ...(values.get("ID_LIKE") ?? "").split(/\s+/)];
  if (ids.includes("nixos")) return "nixos";
  if (ids.some((id) => id === "debian" || id === "ubuntu")) return "debian";
  if (ids.some((id) => id === "fedora" || id === "rhel" || id === "centos")) return "fedora";
  if (ids.includes("arch")) return "arch";
  if (ids.some((id) => id === "suse" || id === "opensuse" || id?.startsWith("opensuse")))
    return "suse";
  return undefined;
}

/**
 * Whether a Debian-family release names its libraries after the 64-bit time
 * move (`libssl3t64`, `libasound2t64`): Ubuntu 24.04 and Debian 13 onward.
 * An unversioned release (Debian testing, sid) and a derivative that states
 * only its own version (Mint, Pop) take the newer names; the releases the
 * engine runs on (glibc 2.39 or newer) all use them.
 */
export function debianUsesT64(release: string): boolean {
  const id = /^ID=["']?([^"'\n]*)/m.exec(release)?.[1];
  const version = Number(/^VERSION_ID=["']?([0-9.]+)/m.exec(release)?.[1] ?? NaN);
  return !((id === "ubuntu" && version < 24.04) || (id === "debian" && version < 13));
}

/** The Debian package `name` names on `release`: the `t64` name before the 64-bit time move drops its suffix. */
export function debianPackage(name: string, release: string): string {
  return debianUsesT64(release) ? name : name.replace(/t64$/, "");
}

/** This machine's `/etc/os-release`, or an empty text where it has none. */
export function readOsRelease(): string {
  try {
    return readFileSync("/etc/os-release", "utf8");
  } catch {
    return "";
  }
}

/** The library the dynamic loader could not find, from what it printed. */
export function missingSharedLibrary(output: string): string | undefined {
  return /error while loading shared libraries:\s+([^\s:]+):/.exec(output)?.[1];
}

/** What to tell a person whose system lacks `library`: the package that provides it and the command. */
export function describeMissingLibrary(library: string, release: string = readOsRelease()): string {
  const packages = RUNTIME_LIBRARY_PACKAGES[library];
  const family = linuxFamily(release);
  const lead = `The engine cannot start: this system has no ${library}, a shared library the engine needs.`;
  if (!packages)
    return `${lead}\nInstall the package of your distribution that provides ${library}.`;
  if (family) {
    const pkg = family === "debian" ? debianPackage(packages[family], release) : packages[family];
    const extra =
      family === "debian"
        ? "\nOr run zero engine install --software-rendering, which installs every library the engine needs, and a CPU renderer, on Debian and Ubuntu."
        : "";
    return `${lead}\nOn ${FAMILY_NAMES[family]} the package ${pkg} provides it: ${INSTALL_COMMAND[family](pkg)}${extra}`;
  }
  const known = (Object.keys(FAMILY_NAMES) as LinuxFamily[])
    .map((f) => `${FAMILY_NAMES[f]}: ${packages[f]}`)
    .join("; ");
  return `${lead}\nInstall the package that provides it (${known}).`;
}
