import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRuntimeRecord } from "../src/runtime-repair.js";
import { setupSoftwareRendering, softwareDriverCommands } from "../src/software-rendering.js";
import type { RendererDiagnostic } from "../src/engine-launch.js";

let dir: string;
const saved = { ...process.env };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-software-rendering-"));
  process.env.ZERO_DATA_DIR = dir;
});
afterEach(() => {
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

const renderer: RendererDiagnostic = {
  headless: true,
  kind: "cpu",
  adapter: "lavapipe",
  driver: "Mesa",
  width: 640,
  height: 360,
};

it("selects fixed signed-repository package commands and noninteractive privilege elevation", () => {
  expect(softwareDriverCommands('ID=ubuntu\nID_LIKE="debian"', true)).toEqual([
    { program: "apt-get", args: ["update"] },
    {
      program: "apt-get",
      args: [
        "install",
        "-y",
        "--no-install-recommends",
        "ca-certificates",
        "libstdc++6",
        "libgcc-s1",
        "libssl3t64",
        "libudev1",
        "libdbus-1-3",
        "libasound2t64",
        "libvulkan1",
        "mesa-vulkan-drivers",
      ],
    },
  ]);
  expect(softwareDriverCommands("ID=debian", false)[0]).toEqual({
    program: "sudo",
    args: ["-n", "apt-get", "update"],
  });
  // Package names follow the release: the t64 names arrived with Ubuntu 24.04 and Debian 13 (#97).
  const names = (release: string) => softwareDriverCommands(release, true)[1].args;
  for (const older of ['ID=ubuntu\nVERSION_ID="22.04"', 'ID=debian\nVERSION_ID="12"']) {
    expect(names(older)).toContain("libssl3");
    expect(names(older)).toContain("libasound2");
    expect(names(older)).not.toContain("libssl3t64");
  }
  for (const newer of ['ID=ubuntu\nVERSION_ID="24.04"', 'ID=debian\nVERSION_ID="13"', "ID=debian"]) {
    expect(names(newer)).toContain("libssl3t64");
    expect(names(newer)).toContain("libasound2t64");
  }
  expect(() => softwareDriverCommands("ID=$(arbitrary-command)", true)).toThrow(
    "supports Debian/Ubuntu",
  );
});

it.each(["libasound.so.2", "libdbus-1.so.3", "libstdc++.so.6"])(
  "installs missing %s before inspecting engine capabilities",
  async (library) => {
    const operations: string[] = [];
    let installed = false;
    const failure = new Error(
      `native: error while loading shared libraries: ${library}: cannot open shared object file: No such file or directory`,
    );
    const services = {
      platform: "linux",
      root: true,
      probe: async () => {
        operations.push("probe");
        if (!installed) throw failure;
        return renderer;
      },
      capabilities: async () => {
        operations.push("capabilities");
        if (!installed) throw failure;
        return "--software-rendering --check-renderer";
      },
      release: async () => "ID=ubuntu",
      run: async (command: { args: string[] }) => {
        operations.push(command.args[0]);
        if (command.args[0] === "install") installed = true;
      },
      log: () => {},
    };
    expect(await setupSoftwareRendering("native", services)).toEqual(renderer);
    expect(operations).toEqual([
      "probe",
      "capabilities",
      "update",
      "install",
      "capabilities",
      "probe",
    ]);
    operations.length = 0;
    expect(await setupSoftwareRendering("native", services)).toEqual(renderer);
    expect(operations).toEqual(["probe"]);
  },
);

it.each([
  "native: /lib/libc.so.6: version GLIBC_2.43 not found",
  "native: error while loading shared libraries: libcuda.so.1: cannot open shared object file",
])("preserves an unsupported loader failure without changing packages: %s", async (message) => {
  let commands = 0;
  const failure = new Error(message);
  await expect(
    setupSoftwareRendering("native", {
      platform: "linux",
      root: true,
      probe: async () => {
        throw failure;
      },
      capabilities: async () => {
        throw failure;
      },
      release: async () => "ID=ubuntu",
      run: async () => {
        commands++;
      },
      log: () => {},
    }),
  ).rejects.toThrow(message);
  expect(commands).toBe(0);
});

it("provisions only after a supported engine fails its CPU probe and verifies the result", async () => {
  const operations: string[] = [];
  let installed = false;
  const services = {
    platform: "linux",
    root: true,
    probe: async () => {
      operations.push("probe");
      if (!installed) throw new Error("no adapter");
      return renderer;
    },
    capabilities: async () => {
      operations.push("capabilities");
      return "--software-rendering --check-renderer";
    },
    release: async () => "ID=debian",
    run: async (command: { program: string; args: string[] }) => {
      operations.push(command.args[0]);
      if (command.args[0] === "install") installed = true;
    },
    log: (line: string) => lines.push(line),
  };
  const lines: string[] = [];
  expect(await setupSoftwareRendering("native", services)).toEqual(renderer);
  expect(operations).toEqual(["probe", "capabilities", "update", "install", "probe"]);
  // One line says what is installed; the package manager's own lines go to the log.
  expect(lines).toEqual([
    expect.stringMatching(/^Installing the engine's libraries and a CPU renderer: ca-certificates, .*mesa-vulkan-drivers \(apt-get; output in .*runtime-install\.log\)\.$/),
  ]);
  // What it installed is kept, so a start after an image update puts it back.
  expect(readRuntimeRecord()).toMatchObject({ rendering: "cpu", packages: expect.arrayContaining(["libvulkan1", "mesa-vulkan-drivers"]) });
  operations.length = 0;
  expect(await setupSoftwareRendering("native", services)).toEqual(renderer);
  expect(operations).toEqual(["probe"]);
});

it("changes no system packages for an old engine and stops after a package-manager failure", async () => {
  let commands = 0;
  const services = {
    platform: "linux",
    root: false,
    sudo: async () => true,
    probe: async (): Promise<RendererDiagnostic> => {
      throw new Error("no CPU renderer");
    },
    capabilities: async () => "old engine",
    release: async () => "ID=ubuntu",
    run: async () => {
      commands++;
      throw new Error("apt failed");
    },
    log: () => {},
  };
  await expect(setupSoftwareRendering("native", services)).rejects.toThrow("no CPU renderer");
  expect(commands).toBe(0);
  await expect(
    setupSoftwareRendering("native", {
      ...services,
      capabilities: async () => "--software-rendering --check-renderer",
    }),
  ).rejects.toThrow("apt failed");
  expect(commands).toBe(1);
});

it("unpacks a CPU driver for this user when neither root nor noninteractive sudo is available", async () => {
  const operations: string[] = [];
  let installed = false;
  const services = {
    platform: "linux",
    root: false,
    sudo: async () => {
      operations.push("sudo?");
      return false;
    },
    userDriver: async () => {
      operations.push("user driver");
      installed = true;
    },
    probe: async () => {
      operations.push("probe");
      if (!installed) throw new Error("no CPU adapter");
      return renderer;
    },
    capabilities: async () => "--software-rendering --check-renderer",
    release: async () => "ID=debian",
    run: async () => {
      throw new Error("no system package manager runs without root");
    },
    log: () => {},
  };
  expect(await setupSoftwareRendering("native", services)).toEqual(renderer);
  expect(operations).toEqual(["probe", "sudo?", "user driver", "probe"]);
});

it("names a missing runtime library it cannot install without root or sudo", async () => {
  const failure = new Error(
    "native: error while loading shared libraries: libasound.so.2: cannot open shared object file: No such file or directory",
  );
  let changed = 0;
  await expect(
    setupSoftwareRendering("native", {
      platform: "linux",
      root: false,
      sudo: async () => false,
      userDriver: async () => {
        changed++;
      },
      probe: async () => {
        throw failure;
      },
      capabilities: async () => {
        throw failure;
      },
      release: async () => "ID=debian",
      run: async () => {
        changed++;
      },
      log: () => {},
    }),
  ).rejects.toThrow(/takes root access or noninteractive sudo.*libasound\.so\.2/);
  expect(changed).toBe(0);
});
