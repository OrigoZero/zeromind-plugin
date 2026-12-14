import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { fetch } from "undici";
import { cacheDir } from "./config.js";

/**
 * Mesa's CPU Vulkan driver (lavapipe) unpacked into the CLI's own directory,
 * for a Linux machine where nothing can be installed system-wide (no root, no
 * noninteractive sudo), as on a cloud agent's VM.
 *
 * The driver is the distribution's own `mesa-vulkan-drivers` package at the
 * version of the Mesa packages the machine already holds, so the libraries it
 * links (LLVM, libdrm and the rest Mesa's OpenGL driver also links) are the
 * ones installed. `dpkg-deb -x` unpacks it without installing it, and an ICD
 * manifest naming the unpacked library is handed to every engine the CLI
 * launches through `VK_ADD_DRIVER_FILES`, which the Vulkan loader reads beside
 * the drivers the system declares.
 */

/** Where the user-space driver lives. */
export const cpuDriverRoot = () => join(cacheDir(), "cpu-driver");

/** The ICD manifest of the user-space driver. */
export const cpuDriverManifest = () => join(cpuDriverRoot(), "lvp_icd.json");

/** The user-space driver's manifest, when one is installed. */
export function installedCpuDriver(): string | undefined {
  const manifest = cpuDriverManifest();
  return existsSync(manifest) ? manifest : undefined;
}

/** An installed package the Mesa source package built. */
export type MesaPackage = { name: string; version: string; architecture: string };

/**
 * The Mesa packages `dpkg-query -W -f '${Package}\t${source:Package}\t${Version}\t${Architecture}\n'`
 * lists, the native architecture first.
 */
export function mesaPackages(listing: string, nativeArchitecture: string): MesaPackage[] {
  const found = listing
    .split(/\r?\n/)
    .map((line) => line.split("\t"))
    .filter((fields) => fields.length === 4 && fields[1] === "mesa" && fields[2])
    .map(([name, , version, architecture]) => ({ name, version, architecture }));
  return found.sort(
    (a, b) => Number(b.architecture === nativeArchitecture) - Number(a.architecture === nativeArchitecture),
  );
}

/**
 * The pool URLs a `mesa-vulkan-drivers` package of `version` for `architecture`
 * is published at, for the distribution `release` (`/etc/os-release`) names.
 * A pool file name leaves out the version's epoch.
 */
export function poolUrls(release: string, version: string, architecture: string): string[] {
  const file = `mesa-vulkan-drivers_${version.replace(/^\d+:/, "")}_${architecture}.deb`;
  const id = release.match(/^ID=["']?([A-Za-z0-9._-]+)/m)?.[1];
  if (id === "ubuntu") {
    const ports = architecture === "amd64" || architecture === "i386" ? [] : ["http://ports.ubuntu.com/ubuntu-ports"];
    const mirrors = ports.length
      ? ports
      : ["http://archive.ubuntu.com/ubuntu", "http://security.ubuntu.com/ubuntu"];
    return mirrors.map((mirror) => `${mirror}/pool/main/m/mesa/${file}`);
  }
  return [
    `https://deb.debian.org/debian/pool/main/m/mesa/${file}`,
    `https://deb.debian.org/debian-security/pool/updates/main/m/mesa/${file}`,
  ];
}

/** The ICD manifest naming the driver library at `library`. */
export function icdManifest(library: string): string {
  return (
    JSON.stringify({ file_format_version: "1.0.0", ICD: { library_path: library, api_version: "1.3.0" } }) +
    "\n"
  );
}

/** The libraries `ldd` reports `not found` in its output. */
export function missingLibraries(lddOutput: string): string[] {
  return lddOutput
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*(\S+)\s+=>\s+not found/)?.[1])
    .filter((name): name is string => Boolean(name));
}

const exec = promisify(execFile);

const defaults = {
  run: async (program: string, args: string[], cwd?: string): Promise<string> =>
    (await exec(program, args, { encoding: "utf8", cwd, maxBuffer: 16 * 1024 * 1024 })).stdout,
  download: async (url: string, destination: string): Promise<void> => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    await writeFile(destination, Buffer.from(await response.arrayBuffer()));
  },
  release: async (): Promise<string> => (await import("node:fs/promises")).readFile("/etc/os-release", "utf8"),
  root: cpuDriverRoot,
  log: (line: string) => {
    process.stderr.write(line + "\n");
  },
};

/**
 * Unpack the distribution's lavapipe into the CLI's directory and write its
 * ICD manifest. Answers the manifest's path.
 */
export async function installUserCpuDriver(overrides: Partial<typeof defaults> = {}): Promise<string> {
  const services = { ...defaults, ...overrides };
  const architecture = (await services.run("dpkg", ["--print-architecture"])).trim();
  const listing = await services.run("dpkg-query", [
    "-W",
    "-f",
    "${Package}\t${source:Package}\t${Version}\t${Architecture}\n",
  ]);
  const mesa = mesaPackages(listing, architecture)[0];
  if (!mesa)
    throw new Error(
      "No Mesa package is installed, so there is no Mesa version to match a CPU Vulkan driver to and none of the libraries it links. Install mesa-vulkan-drivers with your package manager (as root), then run zero engine doctor --software-rendering.",
    );
  const root = services.root();
  const unpacked = join(root, mesa.version.replace(/[^A-Za-z0-9.+~-]/g, "_"));
  await mkdir(root, { recursive: true });
  const work = await mkdtemp(join(root, "download-"));
  try {
    services.log(`Fetching Mesa's CPU Vulkan driver (mesa-vulkan-drivers ${mesa.version}) for this user`);
    const deb = await fetchPackage(services, mesa, work);
    await rm(unpacked, { recursive: true, force: true });
    await services.run("dpkg-deb", ["-x", deb, unpacked]);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const library = await findLibrary(unpacked);
  const missing = missingLibraries(await services.run("ldd", [library]));
  if (missing.length)
    throw new Error(
      `Mesa's CPU Vulkan driver is unpacked at ${library}, but this system lacks libraries it links: ${missing.join(", ")}. Install them with your package manager (as root), then run zero engine doctor --software-rendering.`,
    );
  await writeFile(cpuDriverManifest(), icdManifest(library));
  services.log(`CPU Vulkan driver ready: ${library}`);
  return cpuDriverManifest();
}

/** The package file, from the machine's own apt sources or else the distribution's pool. */
async function fetchPackage(
  services: typeof defaults,
  mesa: MesaPackage,
  work: string,
): Promise<string> {
  const failures: string[] = [];
  try {
    await services.run("apt-get", ["download", `mesa-vulkan-drivers:${mesa.architecture}=${mesa.version}`], work);
    const deb = (await readdir(work)).find((name) => name.endsWith(".deb"));
    if (deb) return join(work, deb);
    failures.push("apt-get download wrote no package");
  } catch (error) {
    failures.push(`apt-get download: ${(error as Error).message.split("\n")[0]}`);
  }
  const destination = join(work, "mesa-vulkan-drivers.deb");
  for (const url of poolUrls(await services.release(), mesa.version, mesa.architecture)) {
    try {
      await services.download(url, destination);
      return destination;
    } catch (error) {
      failures.push((error as Error).message);
    }
  }
  throw new Error(
    `Could not download mesa-vulkan-drivers ${mesa.version} (${mesa.architecture}): ${failures.join("; ")}`,
  );
}

/** The unpacked `libvulkan_lvp.so`. */
async function findLibrary(unpacked: string): Promise<string> {
  const lib = join(unpacked, "usr", "lib");
  const candidates = [join(lib, "libvulkan_lvp.so")];
  if (existsSync(lib))
    for (const entry of await readdir(lib)) candidates.push(join(lib, entry, "libvulkan_lvp.so"));
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error(`The mesa-vulkan-drivers package unpacked at ${unpacked} holds no libvulkan_lvp.so`);
  return found;
}
