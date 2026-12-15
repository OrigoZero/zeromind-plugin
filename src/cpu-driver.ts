import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { cacheDir, dataDir } from "./config.js";
import { request } from "./network.js";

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
export const cpuDriverRoot = () => join(dataDir(), "cpu-driver");

/** The ICD manifest of the user-space driver. */
export const cpuDriverManifest = () => join(cpuDriverRoot(), "lvp_icd.json");

/** The user-space driver's manifest, when one is installed and the library it names is there. */
export function installedCpuDriver(): string | undefined {
  const manifest = cpuDriverManifest();
  try {
    const library = JSON.parse(readFileSync(manifest, "utf8"))?.ICD?.library_path;
    return typeof library === "string" && existsSync(library) ? manifest : undefined;
  } catch {
    return undefined;
  }
}

/** The distribution families `/etc/os-release`'s `ID` and `ID_LIKE` name. */
export function distributionFamilies(release: string): string[] {
  const value = (key: string) =>
    release.match(new RegExp(`^${key}=(?:"([^"]*)"|'([^']*)'|([^\\s]*))`, "m"))?.slice(1).find((v) => v !== undefined);
  return [value("ID"), ...(value("ID_LIKE") ?? "").split(/\s+/)].filter((v): v is string => Boolean(v));
}

/** An installed package the Mesa source package built. */
export type MesaPackage = { name: string; version: string; architecture: string };

/**
 * The Mesa packages `dpkg-query -W -f '${Package}\t${source:Package}\t${Version}\t${Architecture}\n'`
 * lists, the native architecture first.
 */
export function mesaPackages(listing: string, nativeArchitecture: string): MesaPackage[] {
  // The driver an engine loads is the native architecture's; of its Mesa
  // packages, the ones whose libraries the driver shares come first.
  const preferred = ["libgl1-mesa-dri", "mesa-libgallium", "libegl-mesa0"];
  const rank = (name: string) => {
    const at = preferred.indexOf(name);
    return at < 0 ? preferred.length : at;
  };
  return listing
    .split(/\r?\n/)
    .map((line) => line.split("\t"))
    .filter((fields) => fields.length === 4 && fields[1] === "mesa" && fields[2] && fields[3] === nativeArchitecture)
    .map(([name, , version, architecture]) => ({ name, version, architecture }))
    .sort((a, b) => rank(a.name) - rank(b.name));
}

/**
 * The pool URLs a `mesa-vulkan-drivers` package of `version` for `architecture`
 * is published at, for the distribution `release` (`/etc/os-release`) names.
 * A pool file name leaves out the version's epoch.
 */
export function poolUrls(release: string, version: string, architecture: string): string[] {
  const file = `mesa-vulkan-drivers_${version.replace(/^\d+:/, "")}_${architecture}.deb`;
  const families = distributionFamilies(release);
  if (families.includes("ubuntu")) {
    const mirrors =
      architecture === "amd64" || architecture === "i386"
        ? ["http://archive.ubuntu.com/ubuntu", "http://security.ubuntu.com/ubuntu"]
        : ["http://ports.ubuntu.com/ubuntu-ports"];
    return mirrors.map((mirror) => `${mirror}/pool/main/m/mesa/${file}`);
  }
  return [
    `https://deb.debian.org/debian/pool/main/m/mesa/${file}`,
    `https://deb.debian.org/debian-security/pool/updates/main/m/mesa/${file}`,
  ];
}

/** The `SHA256:` field of `apt-cache show` output, lowercase. */
export function packageDigest(aptCacheShow: string): string | undefined {
  return aptCacheShow.match(/^SHA256:\s*([0-9a-fA-F]{64})\s*$/m)?.[1].toLowerCase();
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
    const response = await request(url);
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
  const families = distributionFamilies(await services.release());
  if (!families.some((id) => id === "debian" || id === "ubuntu"))
    throw new Error(
      "Automatic CPU-driver setup supports Debian/Ubuntu. Install your distribution's Vulkan loader and Mesa lavapipe, then run zero engine doctor --software-rendering.",
    );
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
  // Everything is fetched, unpacked and checked in a directory of its own,
  // and takes the driver's place only once it is whole, so an interrupted or
  // refused install leaves the driver an engine is using as it was.
  const work = await mkdtemp(join(root, "install-"));
  try {
    services.log(`Fetching Mesa's CPU Vulkan driver (mesa-vulkan-drivers ${mesa.version}) for this user`);
    const deb = await fetchPackage(services, mesa, work);
    const staged = join(work, "unpacked");
    await services.run("dpkg-deb", ["-x", deb, staged]);
    const missing = missingLibraries(await services.run("ldd", [await findLibrary(staged)]));
    if (missing.length)
      throw new Error(
        `Mesa's CPU Vulkan driver (mesa-vulkan-drivers ${mesa.version}) links libraries this system lacks: ${missing.join(", ")}. Install them with your package manager (as root), then run zero engine doctor --software-rendering.`,
      );
    await rm(unpacked, { recursive: true, force: true });
    await rename(staged, unpacked);
    const library = await findLibrary(unpacked);
    const manifest = join(work, "lvp_icd.json");
    await writeFile(manifest, icdManifest(library));
    await rename(manifest, cpuDriverManifest());
    services.log(`CPU Vulkan driver ready: ${library}`);
    // A driver the CLI unpacked beside its settings before it moved to the
    // data root is no longer read; its place is given back.
    const legacy = join(cacheDir(), "cpu-driver");
    if (services.root === defaults.root && resolve(legacy) !== resolve(root))
      await rm(legacy, { recursive: true, force: true });
    return cpuDriverManifest();
  } finally {
    await rm(work, { recursive: true, force: true });
  }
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
  // The pool. A package is loaded into every engine, so it is taken only
  // when it is authenticated: its SHA256 matches the one the machine's
  // signed package lists state, or, where the lists hold none, it came over
  // https.
  let digest: string | undefined;
  try {
    digest = packageDigest(
      await services.run("apt-cache", ["show", "--no-all-versions", `mesa-vulkan-drivers:${mesa.architecture}=${mesa.version}`]),
    );
  } catch {
    digest = undefined;
  }
  const destination = join(work, "mesa-vulkan-drivers.deb");
  for (const url of poolUrls(await services.release(), mesa.version, mesa.architecture)) {
    if (!digest && !url.startsWith("https://")) {
      failures.push(`${url}: not fetched, since no signed package list states its checksum and it is not served over https`);
      continue;
    }
    try {
      await services.download(url, destination);
    } catch (error) {
      failures.push((error as Error).message);
      continue;
    }
    if (digest) {
      const got = createHash("sha256").update(await readFile(destination)).digest("hex");
      if (got !== digest) {
        failures.push(`${url}: its SHA256 ${got} is not the ${digest} the package lists state`);
        continue;
      }
    }
    return destination;
  }
  throw new Error(
    `Could not download mesa-vulkan-drivers ${mesa.version} (${mesa.architecture}), the version of the Mesa installed here: ${failures.join("; ")}. A Mesa the archive no longer carries is updated with the package manager (as root).`,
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
