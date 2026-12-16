import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { installUserCpuDriver } from "./cpu-driver.js";
import { debianUsesT64 } from "./runtime-libraries.js";
import { rememberRuntime, runQuietly, runtimeLogPath } from "./runtime-repair.js";
import {
  checkHeadlessRenderer,
  engineEnvironment,
  type RendererDiagnostic,
} from "./engine-launch.js";

type Command = { program: string; args: string[] };

/** Signed-repository packages for the engine runtime and CPU renderer. */
export function softwareDriverCommands(release: string, root: boolean): Command[] {
  const values = new Map(
    release.split(/\r?\n/).flatMap((line) => {
      const match = line.match(/^(ID|ID_LIKE)=(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9 _-]+))$/);
      return match ? [[match[1], match[2] ?? match[3] ?? match[4]]] : [];
    }),
  );
  const families = [values.get("ID"), ...(values.get("ID_LIKE") ?? "").split(/\s+/)];
  if (!families.some((id) => id === "debian" || id === "ubuntu"))
    throw new Error(
      "Automatic CPU-driver setup supports Debian/Ubuntu. Install your distribution's Vulkan loader and Mesa lavapipe, then run zero engine doctor --software-rendering.",
    );
  const command = (args: string[]): Command =>
    root ? { program: "apt-get", args } : { program: "sudo", args: ["-n", "apt-get", ...args] };
  const suffix = debianUsesT64(release) ? "t64" : "";
  return [
    command(["update"]),
    command([
      "install",
      "-y",
      "--no-install-recommends",
      "ca-certificates",
      "libstdc++6",
      "libgcc-s1",
      `libssl3${suffix}`,
      "libudev1",
      "libdbus-1-3",
      `libasound2${suffix}`,
      "libvulkan1",
      "mesa-vulkan-drivers",
    ]),
  ];
}

/**
 * Run one package-manager command with its output in the runtime log, so a
 * start says what it installs in one line rather than the package manager's
 * every line.
 */
async function run(command: Command): Promise<void> {
  try {
    await runQuietly(command, runtimeLogPath());
  } catch (error) {
    let end = "";
    try {
      end = (await readFile(runtimeLogPath(), "utf8")).trimEnd().split("\n").slice(-12).join("\n");
    } catch {
      /* No log to quote. */
    }
    throw new Error(
      `CPU-driver setup stopped: ${(error as Error).message}. The end of its output (${runtimeLogPath()}):\n${end}` +
        (command.program === "sudo"
          ? "\nsudo -n runs only where sudo asks no password; with root access, retry zero engine install --software-rendering."
          : ""),
    );
  }
}

const exec = promisify(execFile);
const defaults = {
  platform: process.platform as string,
  root: process.getuid?.() === 0,
  probe: (binary: string) =>
    checkHeadlessRenderer(binary, { world: "", headless: true, softwareRendering: true }),
  capabilities: async (binary: string) =>
    (
      await exec(binary, ["--help"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 1024 * 1024,
        env: engineEnvironment(),
      })
    ).stdout,
  release: () => readFile("/etc/os-release", "utf8"),
  /** Whether `sudo -n` runs a command without asking for a password. */
  sudo: async () => {
    try {
      await exec("sudo", ["-n", "true"], { windowsHide: true, timeout: 10000 });
      return true;
    } catch {
      return false;
    }
  },
  userDriver: async (log: (line: string) => void) => {
    await installUserCpuDriver({ log });
  },
  run: run as (command: Command, log: (line: string) => void) => Promise<void>,
  remember: rememberRuntime,
  log: (line: string) => {
    process.stderr.write(line + "\n");
  },
};

function missingRuntimeLibrary(error: unknown): boolean {
  const failure = error as { message?: unknown; stderr?: unknown } | null;
  const diagnostic = `${failure?.message ?? ""}\n${failure?.stderr ?? ""}`;
  return /error while loading shared libraries:\s+(?:libstdc\+\+\.so\.6|libgcc_s\.so\.1|libssl\.so\.3|libcrypto\.so\.3|libudev\.so\.1|libdbus-1\.so\.3|libasound\.so\.2|libvulkan\.so\.1):/.test(
    diagnostic,
  );
}

/** Verify CPU rendering, provisioning Linux prerequisites when explicitly requested by install. */
export async function setupSoftwareRendering(
  binary: string,
  overrides: Partial<typeof defaults> = {},
): Promise<RendererDiagnostic> {
  const services = { ...defaults, ...overrides };
  let firstError: unknown;
  try {
    const renderer = await services.probe(binary);
    if (!renderer) throw new Error("The engine returned no CPU renderer diagnostic");
    return renderer;
  } catch (error) {
    firstError = error;
  }
  if (services.platform !== "linux") throw firstError;
  let provisioned = false;
  const provision = async () => {
    if (!services.root && !(await services.sudo())) {
      // Nothing can be installed system-wide: unpack the distribution's CPU
      // driver into the CLI's own directory instead.
      services.log("No root access or noninteractive sudo: setting up a CPU Vulkan driver for this user.");
      await services.userDriver(services.log);
      services.remember({ userDriver: true, rendering: "cpu" });
      provisioned = true;
      return;
    }
    const commands = softwareDriverCommands(await services.release(), services.root);
    const install = commands.at(-1)!;
    const packages = install.args.slice(install.args.indexOf("--no-install-recommends") + 1);
    services.log(
      `Installing the engine's libraries and a CPU renderer: ${packages.join(", ")} (${services.root ? "apt-get" : "sudo apt-get"}; output in ${runtimeLogPath()}).`,
    );
    for (const command of commands) await services.run(command, services.log);
    services.remember({ packages, rendering: "cpu" });
    provisioned = true;
  };
  let help: string;
  try {
    help = await services.capabilities(binary);
  } catch (error) {
    if (!missingRuntimeLibrary(error)) throw error;
    if (!services.root && !(await services.sudo()))
      throw new Error(
        `The engine cannot start: this system lacks a library it needs, and installing one takes root access or noninteractive sudo. ${(error as Error).message.split("\n")[0]}`,
      );
    await provision();
    help = await services.capabilities(binary);
  }
  if (!help.includes("--software-rendering") || !help.includes("--check-renderer")) {
    if (provisioned)
      throw new Error(
        "The engine runtime is installed, but this engine release lacks CPU renderer diagnostics. Install a newer engine release.",
      );
    throw firstError;
  }
  if (!provisioned) await provision();
  const renderer = await services.probe(binary);
  if (!renderer)
    throw new Error("CPU-driver setup finished but the engine returned no renderer diagnostic");
  return renderer;
}
