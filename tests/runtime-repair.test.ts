import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aptCommands,
  cachedLibraries,
  installedPackages,
  readRuntimeRecord,
  rememberRuntime,
  repairRuntime,
  runtimeLack,
  type RepairServices,
} from "../src/runtime-repair.js";

let dir: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-runtime-repair-"));
  process.env.ZERO_DATA_DIR = dir;
});

afterEach(() => {
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

const DEBIAN_13 = 'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nID=debian\nVERSION_ID="13"';

/** `ldconfig -p` as a system holding `libraries` lists them. */
const ldconfig = (libraries: string[]) =>
  `${libraries.length} libs found in cache \`/etc/ld.so.cache'\n` +
  libraries.map((l) => `\t${l} (libc6,x86-64) => /lib/x86_64-linux-gnu/${l}`).join("\n") +
  "\n";

/** `dpkg-query -W -f '${Package}\t${db:Status-Abbrev}\n'` for the packages installed of `asked`. */
const dpkg = (installed: string[]) => (asked: string[]) =>
  asked
    .filter((p) => installed.includes(p))
    .map((p) => `${p}\tii `)
    .join("\n");

const ALL_LIBRARIES = [
  "libc.so.6",
  "libstdc++.so.6",
  "libgcc_s.so.1",
  "libssl.so.3",
  "libcrypto.so.3",
  "libudev.so.1",
  "libvulkan.so.1",
];

/** A Debian 13 computer holding `libraries` and the packages `installed`, root or not, sudo or not. */
function computer(options: {
  libraries: string[];
  installed: string[];
  root?: boolean;
  sudo?: boolean;
  userDriver?: string;
}) {
  const ran: string[] = [];
  let installed = [...options.installed];
  let libraries = [...options.libraries];
  const services: RepairServices = {
    platform: "linux",
    release: () => DEBIAN_13,
    libraries: async () => ldconfig(libraries),
    packages: async (asked) => dpkg(installed)(asked),
    root: Boolean(options.root),
    sudo: async () => Boolean(options.sudo),
    install: async (command) => {
      ran.push([command.program, ...command.args].join(" "));
      const at = command.args.indexOf("--no-install-recommends");
      if (at >= 0) {
        const added = command.args.slice(at + 1);
        installed = [...installed, ...added];
        if (added.includes("libvulkan1")) libraries = [...libraries, "libvulkan.so.1"];
      }
    },
    userDriver: () => options.userDriver,
    installUserDriver: async () => {
      ran.push("user driver");
    },
  };
  return { services, ran };
}

it("reads the loader's libraries and dpkg's installed packages", () => {
  expect([...cachedLibraries(ldconfig(["libvulkan.so.1", "libssl.so.3"]))]).toEqual([
    "libvulkan.so.1",
    "libssl.so.3",
  ]);
  expect([
    ...installedPackages("libvulkan1\tii \nmesa-vulkan-drivers:amd64\tii \nlibasound2t64\trc \n"),
  ]).toEqual(["libvulkan1", "mesa-vulkan-drivers"]);
  expect(aptCommands(["libvulkan1"], false)).toEqual([
    // apt waits for a package database another apt holds rather than failing.
    { program: "sudo", args: ["-n", "apt-get", "-o", "DPkg::Lock::Timeout=300", "update", "-qq"] },
    {
      program: "sudo",
      args: [
        "-n",
        "apt-get",
        "-o",
        "DPkg::Lock::Timeout=300",
        "install",
        "-y",
        "-qq",
        "--no-install-recommends",
        "libvulkan1",
      ],
    },
  ]);
});

it("keeps what the CLI set up on this computer, adding packages to the ones kept", () => {
  expect(readRuntimeRecord()).toEqual({});
  rememberRuntime({ packages: ["mesa-vulkan-drivers", "libvulkan1"], rendering: "cpu" });
  rememberRuntime({ packages: ["libasound2t64"] });
  expect(readRuntimeRecord()).toEqual({
    rendering: "cpu",
    packages: ["libasound2t64", "libvulkan1", "mesa-vulkan-drivers"],
  });
});

it("after an image update removed what the CLI installed, puts it back with sudo and says so in one line", async () => {
  // What `zero new` installed on the first run, as Grok Bot's image update leaves the computer: none of it.
  const record = {
    rendering: "cpu" as const,
    packages: ["libasound2t64", "libvulkan1", "mesa-vulkan-drivers"],
  };
  const { services, ran } = computer({
    libraries: ALL_LIBRARIES.filter((l) => l !== "libvulkan.so.1"),
    installed: ["libstdc++6", "libgcc-s1", "libssl3t64", "libudev1"],
    sudo: true,
  });
  expect(await runtimeLack(record, services)).toEqual({
    libraries: ["libvulkan.so.1"],
    packages: ["libasound2t64", "libvulkan1", "mesa-vulkan-drivers"],
    userDriver: false,
  });
  const lines: string[] = [];
  expect(await repairRuntime((l) => lines.push(l), services, record)).toEqual({
    packages: ["libasound2t64", "libvulkan1", "mesa-vulkan-drivers"],
    userDriver: false,
  });
  expect(ran).toEqual([
    "sudo -n apt-get -o DPkg::Lock::Timeout=300 update -qq",
    "sudo -n apt-get -o DPkg::Lock::Timeout=300 install -y -qq --no-install-recommends libasound2t64 libvulkan1 mesa-vulkan-drivers",
  ]);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(
    /^Put back what the engine needs and this computer lost since it last ran \(a platform image update removes installed packages\): libasound2t64, libvulkan1, mesa-vulkan-drivers \(sudo apt-get; output in .*runtime-install\.log\)\.$/,
  );
  // Put back, the next start has nothing to do and says nothing.
  lines.length = 0;
  ran.length = 0;
  expect(await repairRuntime((l) => lines.push(l), services, record)).toBeUndefined();
  expect(ran).toEqual([]);
  expect(lines).toEqual([]);
});

it("installs a library the engine cannot start without that the CLI never installed, saying it installed it", async () => {
  const { services, ran } = computer({
    libraries: ALL_LIBRARIES.filter((l) => l !== "libssl.so.3" && l !== "libcrypto.so.3"),
    installed: [],
    root: true,
  });
  const lines: string[] = [];
  await repairRuntime((l) => lines.push(l), services, {});
  expect(ran).toEqual([
    "apt-get -o DPkg::Lock::Timeout=300 update -qq",
    "apt-get -o DPkg::Lock::Timeout=300 install -y -qq --no-install-recommends libssl3t64",
  ]);
  // Never installed by the CLI before, it is installed, not put back.
  expect(lines).toEqual([
    expect.stringMatching(
      /^Installed what the engine needs to start: libssl3t64 \(apt-get; output in .*\)\.$/,
    ),
  ]);
  // What it put back is kept with what the CLI set up.
  expect(readRuntimeRecord().packages).toEqual(["libssl3t64"]);
});

it("with neither root nor sudo, names what is missing in one line and installs nothing", async () => {
  const { services, ran } = computer({
    libraries: ALL_LIBRARIES.filter((l) => l !== "libvulkan.so.1"),
    installed: [],
  });
  const lines: string[] = [];
  expect(
    await repairRuntime((l) => lines.push(l), services, { packages: ["libvulkan1"] }),
  ).toBeUndefined();
  expect(ran).toEqual([]);
  expect(lines).toEqual([
    "This computer lacks libvulkan1, which the engine needs, and could not put it back: Installing libvulkan1 takes root access or noninteractive sudo, and this computer has neither.",
  ]);
});

it("puts the user's CPU driver back even when the packages it lacks cannot be installed", async () => {
  const { services, ran } = computer({
    libraries: ALL_LIBRARIES.filter((l) => l !== "libvulkan.so.1"),
    installed: [],
  });
  const lines: string[] = [];
  expect(
    await repairRuntime((l) => lines.push(l), services, {
      packages: ["libvulkan1"],
      userDriver: true,
    }),
  ).toEqual({ packages: [], userDriver: true });
  expect(ran).toEqual(["user driver"]);
  expect(lines).toEqual([
    expect.stringMatching(/^This computer lacks libvulkan1, which the engine needs, and could not put it back/),
    expect.stringContaining(": the CPU Vulkan driver unpacked for this user."),
  ]);
  // Nothing was installed, so nothing new is kept as installed.
  expect(readRuntimeRecord()).toEqual({});
});

it("unpacks the user's CPU driver again when it is gone, and leaves a computer that lacks nothing alone", async () => {
  const gone = computer({ libraries: ALL_LIBRARIES, installed: [] });
  const lines: string[] = [];
  await repairRuntime((l) => lines.push(l), gone.services, { userDriver: true, rendering: "cpu" });
  expect(gone.ran).toEqual(["user driver"]);
  expect(lines).toEqual([
    expect.stringContaining(": the CPU Vulkan driver unpacked for this user."),
  ]);
  const whole = computer({
    libraries: ALL_LIBRARIES,
    installed: [],
    userDriver: "/data/cpu-driver/lvp_icd.json",
  });
  lines.length = 0;
  expect(
    await repairRuntime((l) => lines.push(l), whole.services, { userDriver: true }),
  ).toBeUndefined();
  expect(whole.ran).toEqual([]);
  expect(lines).toEqual([]);
});

it("checks nothing off Linux", async () => {
  const { services, ran } = computer({ libraries: [], installed: [] });
  expect(
    await runtimeLack({ packages: ["libvulkan1"] }, { ...services, platform: "win32" }),
  ).toEqual({
    libraries: [],
    packages: [],
    userDriver: false,
  });
  expect(ran).toEqual([]);
});
