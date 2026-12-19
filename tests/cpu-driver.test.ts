import { afterEach, beforeEach, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  cpuDriverManifest,
  distributionFamilies,
  packageDigest,
  icdManifest,
  installUserCpuDriver,
  installedCpuDriver,
  mesaPackages,
  missingLibraries,
  poolUrls,
} from "../src/cpu-driver.js";
import { engineEnvironment } from "../src/engine-launch.js";

let dir: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-cpu-driver-"));
  process.env.ZEROMIND_CONFIG_DIR = dir;
  process.env.ZERO_DATA_DIR = dir;
  delete process.env.VK_ADD_DRIVER_FILES;
});

afterEach(() => {
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

const DPKG_LISTING = [
  "libc6\tglibc\t2.41-12\tamd64",
  "libegl-mesa0\tmesa\t25.0.7-2+deb13u1\tamd64",
  "libgl1-mesa-dri\tmesa\t25.0.7-2+deb13u1\ti386",
  "libvulkan1\tvulkan-loader\t1.4.309.0-1\tamd64",
].join("\n");

it("reads the installed Mesa version of the native architecture alone", () => {
  expect(mesaPackages(DPKG_LISTING, "i386")).toEqual([
    { name: "libgl1-mesa-dri", version: "25.0.7-2+deb13u1", architecture: "i386" },
  ]);
  expect(mesaPackages(DPKG_LISTING, "amd64")).toEqual([
    { name: "libegl-mesa0", version: "25.0.7-2+deb13u1", architecture: "amd64" },
  ]);
  expect(mesaPackages("libc6\tglibc\t2.41\tamd64", "amd64")).toEqual([]);
  const mixed = "libegl-mesa0\tmesa\t25.0.7-2+deb13u1\tamd64\nlibgl1-mesa-dri\tmesa\t25.0.7-2\tamd64\n";
  expect(mesaPackages(mixed, "amd64")[0].name).toBe("libgl1-mesa-dri");
});

it("reads the distribution families, an Ubuntu derivative included", () => {
  expect(distributionFamilies('ID=linuxmint\nID_LIKE="ubuntu debian"\n')).toEqual(["linuxmint", "ubuntu", "debian"]);
  expect(poolUrls('ID=pop\nID_LIKE="ubuntu debian"\n', "25.0.7-0ubuntu1", "amd64")[0]).toBe(
    "http://archive.ubuntu.com/ubuntu/pool/main/m/mesa/mesa-vulkan-drivers_25.0.7-0ubuntu1_amd64.deb",
  );
  expect(packageDigest(`Package: mesa-vulkan-drivers\nSHA256: ${"AB".repeat(32)}\n`)).toBe("ab".repeat(32));
});

it("names the distribution's pool for the package, without the version's epoch", () => {
  expect(poolUrls("ID=debian\n", "1:25.0.7-2", "amd64")[0]).toBe(
    "https://deb.debian.org/debian/pool/main/m/mesa/mesa-vulkan-drivers_25.0.7-2_amd64.deb",
  );
  expect(poolUrls('ID="ubuntu"\n', "25.0.7-0ubuntu1", "arm64")).toEqual([
    "http://ports.ubuntu.com/ubuntu-ports/pool/main/m/mesa/mesa-vulkan-drivers_25.0.7-0ubuntu1_arm64.deb",
  ]);
});

it("reads the libraries ldd cannot find", () => {
  const ldd = [
    "\tlinux-vdso.so.1 (0x00007ffd)",
    "\tlibLLVM.so.19.1 => not found",
    "\tlibdrm.so.2 => /lib/x86_64-linux-gnu/libdrm.so.2 (0x00007f)",
    "\tlibz3.so.4 => not found",
  ].join("\n");
  expect(missingLibraries(ldd)).toEqual(["libLLVM.so.19.1", "libz3.so.4"]);
});

/** A machine whose apt sources serve no package, so the pool is read. */
function services(
  log: string[],
  lddOutput = "\tlibc.so.6 => /lib/libc.so.6\n",
  release = "ID=debian\n",
  aptCacheShow?: string,
) {
  return {
    run: async (program: string, args: string[]) => {
      log.push(`${program} ${args[0]}`);
      if (program === "dpkg") return "amd64\n";
      if (program === "dpkg-query") return DPKG_LISTING;
      if (program === "apt-get") throw new Error("E: Can't select candidate version");
      if (program === "apt-cache") {
        if (aptCacheShow) return aptCacheShow;
        throw new Error("E: No packages found");
      }
      if (program === "dpkg-deb") {
        const lib = join(args[2], "usr", "lib", "x86_64-linux-gnu");
        await mkdir(lib, { recursive: true });
        await writeFile(join(lib, "libvulkan_lvp.so"), "elf");
        return "";
      }
      if (program === "ldd") return lddOutput;
      throw new Error(`unexpected ${program}`);
    },
    download: async (url: string, destination: string) => {
      log.push(`download ${url}`);
      await writeFile(destination, "deb");
    },
    release: async () => release,
    log: () => {},
  };
}

it("unpacks the matching driver and hands it to every launched engine", async () => {
  const log: string[] = [];
  expect(installedCpuDriver()).toBeUndefined();
  const manifest = await installUserCpuDriver(services(log));
  expect(manifest).toBe(cpuDriverManifest());
  expect(log).toContain(
    "download https://deb.debian.org/debian/pool/main/m/mesa/mesa-vulkan-drivers_25.0.7-2+deb13u1_amd64.deb",
  );
  const written = JSON.parse(readFileSync(manifest, "utf8"));
  expect(written.ICD.library_path).toMatch(/usr\/lib\/x86_64-linux-gnu\/libvulkan_lvp\.so$/);
  expect(existsSync(written.ICD.library_path)).toBe(true);
  expect(installedCpuDriver()).toBe(manifest);

  process.env.VK_ADD_DRIVER_FILES = "/opt/other_icd.json";
  expect(engineEnvironment().VK_ADD_DRIVER_FILES).toBe(`/opt/other_icd.json:${manifest}`);
  process.env.VK_ADD_DRIVER_FILES = manifest;
  expect(engineEnvironment().VK_ADD_DRIVER_FILES).toBe(manifest);
});

it("takes a pool package only when its checksum matches the signed package lists", async () => {
  const log: string[] = [];
  const wrong = `SHA256: ${"0".repeat(64)}\n`;
  await expect(installUserCpuDriver(services(log, undefined, "ID=debian\n", wrong))).rejects.toThrow(
    "is not the 0000",
  );
  expect(installedCpuDriver()).toBeUndefined();
  const right = `SHA256: ${createHash("sha256").update("deb").digest("hex")}\n`;
  expect(await installUserCpuDriver(services([], undefined, "ID=debian\n", right))).toBe(cpuDriverManifest());
});

it("fetches nothing over plain http that no signed package list vouches for", async () => {
  const log: string[] = [];
  await expect(installUserCpuDriver(services(log, undefined, "ID=ubuntu\n"))).rejects.toThrow(
    "not served over https",
  );
  expect(log.some((line) => line.startsWith("download"))).toBe(false);
});

it("refuses a distribution it cannot fetch packages for, by name", async () => {
  const log: string[] = [];
  await expect(installUserCpuDriver(services(log, undefined, "ID=fedora\n"))).rejects.toThrow(
    "supports Debian/Ubuntu",
  );
  expect(log).toEqual([]);
});

it("forgets a manifest whose library is gone, and joins a replacing driver list", async () => {
  const manifest = await installUserCpuDriver(services([]));
  process.env.VK_DRIVER_FILES = "/opt/gpu_icd.json";
  expect(engineEnvironment().VK_DRIVER_FILES).toBe(`/opt/gpu_icd.json:${manifest}`);
  expect(engineEnvironment().VK_ADD_DRIVER_FILES).toBeUndefined();
  delete process.env.VK_DRIVER_FILES;
  rmSync(JSON.parse(readFileSync(manifest, "utf8")).ICD.library_path);
  expect(installedCpuDriver()).toBeUndefined();
  expect(engineEnvironment().VK_ADD_DRIVER_FILES).toBeUndefined();
});

it("names the libraries the system lacks and writes no manifest", async () => {
  const log: string[] = [];
  await expect(
    installUserCpuDriver(services(log, "\tlibLLVM.so.19.1 => not found\n")),
  ).rejects.toThrow("links libraries this system lacks: libLLVM.so.19.1");
  expect(installedCpuDriver()).toBeUndefined();
});

it("says what to do on a machine with no Mesa installed", async () => {
  const machine = services([]);
  await expect(
    installUserCpuDriver({
      ...machine,
      run: async (program: string, args: string[]) =>
        program === "dpkg-query" ? "libc6\tglibc\t2.41\tamd64\n" : machine.run(program, args),
    }),
  ).rejects.toThrow("No Mesa package is installed");
});

it("writes a manifest the Vulkan loader reads", () => {
  expect(JSON.parse(icdManifest("/x/libvulkan_lvp.so"))).toEqual({
    file_format_version: "1.0.0",
    ICD: { library_path: "/x/libvulkan_lvp.so", api_version: "1.3.0" },
  });
});
