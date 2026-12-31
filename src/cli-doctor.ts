// `zero doctor`: every step from an installed CLI to a running engine, checked
// in order, one line each, with the fix for each one that fails.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { issuer } from "./zeromind-client.js";
import { request, unreachableReason } from "./network.js";
import {
  installation,
  isNewer,
  newestRelease,
  upgradeStep,
  type CliRelease,
  type Installation,
} from "./cli-release.js";
import { VERSION } from "./package-version.js";

const run = promisify(execFile);

export type Check = { name: string; status: "ok" | "warn" | "fail"; detail: string; fix?: string };

/** The checks' outside world, replaceable in tests. */
export type DoctorServices = {
  /** This CLI's version, and how it was installed. */
  cli: { version: string; installation: Installation };
  /** The newest CLI release, asked for now. */
  newestCli: () => Promise<CliRelease>;
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  env: NodeJS.ProcessEnv;
  /** This machine's C library (Linux), and its `/etc/os-release`. */
  cLibrary: import("./c-library.js").CLibrary;
  osRelease: string;
  /** The release feed of this platform, fetched. */
  feed: (url: string) => Promise<{ ok: boolean; status: number; latest?: string }>;
  /** The signed-in agent, or why there is none. */
  agent: () => Promise<{ username: string } | { error: string }>;
  installed: () => Promise<{ binary: string; version: string } | undefined>;
  /** What the engine printed for `--help`: its own failure when it cannot start. */
  help: (binary: string) => Promise<{ ok: true } | { ok: false; output: string }>;
  renderer: (
    binary: string,
    softwareRendering: boolean,
  ) => Promise<{ adapter: string; kind: string } | { error: string }>;
};

const NODE_MINIMUM = 20;

/** The CLI's own version beside the newest release's. An old CLI still works, so it is a warning. */
async function cliCheck(services: DoctorServices): Promise<Check> {
  const { version, installation: from } = services.cli;
  try {
    const newest = await services.newestCli();
    return isNewer(newest.version, version)
      ? {
          name: "cli",
          status: "warn",
          detail: `zero CLI ${version}; the newest is ${newest.version}`,
          fix: upgradeStep(newest, from),
        }
      : { name: "cli", status: "ok", detail: `zero CLI ${version} (newest release ${newest.version})` };
  } catch (error) {
    return {
      name: "cli",
      status: "ok",
      detail: `zero CLI ${version}; the newest release could not be read (${(error as Error).message})`,
    };
  }
}

/** Run every check in order; a step that cannot run because an earlier one failed is not reported. */
export async function doctorChecks(services: DoctorServices): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (check: Check) => checks.push(check);
  const major = Number(services.nodeVersion.replace(/^v/, "").split(".")[0]);
  add(
    major >= NODE_MINIMUM
      ? { name: "node", status: "ok", detail: `Node ${services.nodeVersion}` }
      : {
          name: "node",
          status: "fail",
          detail: `Node ${services.nodeVersion}; the CLI needs ${NODE_MINIMUM} or newer`,
          fix: "Install Node 20 or newer (https://nodejs.org, or your package manager's nodejs 20+).",
        },
  );
  add(await cliCheck(services));
  const { platformChannel } = await import("./engine-install.js");
  let channel: string | undefined;
  try {
    channel = platformChannel(services.platform, services.arch);
    add({
      name: "platform",
      status: "ok",
      detail: `${services.platform}/${services.arch} (${channel} engine)`,
    });
  } catch {
    add({
      name: "platform",
      status: "fail",
      detail: `${services.platform}/${services.arch} has no native engine release`,
      fix: "The engine runs on Linux x64, macOS arm64 and Windows x64. On another machine, open worlds in a browser at https://origozero.ai.",
    });
  }
  // An engine this machine's C library cannot start is not installed or checked.
  let engineRuns = true;
  if (channel === "linux") {
    const { cLibraryProblem, LINUX_ENGINE_GLIBC } = await import("./c-library.js");
    const problem = cLibraryProblem(services.cLibrary, services.osRelease);
    if (problem) {
      add({ name: "c library", status: "fail", detail: problem.detail, fix: problem.fix });
      engineRuns = false;
    } else
      add({
        name: "c library",
        status: "ok",
        detail: `glibc ${services.cLibrary.glibc} (the engine needs ${LINUX_ENGINE_GLIBC} or newer)`,
      });
  }
  const base = issuer();
  if (channel) {
    const url = `${base}/engine/updates/releases.${channel}.json`;
    try {
      const feed = await services.feed(url);
      add(
        feed.ok
          ? {
              name: "service",
              status: "ok",
              detail: `${base} answers; newest engine ${feed.latest ?? "unknown"}`,
            }
          : {
              name: "service",
              status: "fail",
              detail: `${url} answered ${feed.status}`,
              fix: "Retry in a minute; if it persists, the service is down (https://origozero.ai).",
            },
      );
    } catch (error) {
      const { detail, fix } = unreachableReason(url, error, services.env);
      add({ name: "service", status: "fail", detail: `cannot reach ${base}: ${detail}`, fix });
    }
  }
  const agent = await services.agent();
  add(
    "username" in agent
      ? { name: "login", status: "ok", detail: `signed in as agent @${agent.username}` }
      : {
          name: "login",
          status: "fail",
          detail: agent.error,
          fix: "Run zero login (zero login --no-browser on a remote machine) and approve the code.",
        },
  );
  if (!channel || !engineRuns) return checks;
  const installed = await services.installed();
  if (!installed) {
    add({
      name: "engine",
      status: "warn",
      detail: "no engine installed yet",
      fix: 'zero new "<name>" installs it on first use; zero engine install installs it now.',
    });
    return checks;
  }
  add({ name: "engine", status: "ok", detail: `Zero engine ${installed.version} at ${installed.binary}` });
  const started = await services.help(installed.binary);
  if (!started.ok) {
    const { describeRendererCheckFailure } = await import("./engine-launch.js");
    const [detail, ...fix] = describeRendererCheckFailure(started.output).split("\n");
    add({ name: "libraries", status: "fail", detail, fix: fix.join(" ") || undefined });
    return checks;
  }
  add({ name: "libraries", status: "ok", detail: "the engine starts" });
  const gpu = await services.renderer(installed.binary, false);
  if ("adapter" in gpu) {
    add({ name: "renderer", status: "ok", detail: `${gpu.kind}: ${gpu.adapter}` });
    return checks;
  }
  const cpu = await services.renderer(installed.binary, true);
  add(
    "adapter" in cpu
      ? {
          name: "renderer",
          status: "ok",
          detail: `no GPU renderer; CPU: ${cpu.adapter} (zero new uses it by itself)`,
        }
      : {
          name: "renderer",
          status: "fail",
          detail: `no GPU or CPU renderer works (${gpu.error.split("\n")[0]})`,
          fix:
            services.platform === "linux"
              ? "Install a Vulkan driver, or Mesa lavapipe for CPU rendering: zero engine install --software-rendering does that on Debian and Ubuntu."
              : "Update the graphics driver.",
        },
  );
  return checks;
}

export function formatChecks(checks: Check[]): string {
  const width = Math.max(...checks.map((c) => c.name.length));
  return (
    checks
      .map((c) => {
        const mark = c.status === "ok" ? "ok  " : c.status === "warn" ? "warn" : "FAIL";
        const line = `${mark}  ${c.name.padEnd(width)}  ${c.detail}`;
        return c.fix ? `${line}\n      ${" ".repeat(width)}  fix: ${c.fix}` : line;
      })
      .join("\n") + "\n"
  );
}

/** The real machine's services. */
export async function machineServices(): Promise<DoctorServices> {
  const { installedEngine } = await import("./engine-install.js");
  const { machineCLibrary } = await import("./c-library.js");
  const { readOsRelease } = await import("./runtime-libraries.js");
  const { checkHeadlessRenderer, engineEnvironment } = await import("./engine-launch.js");
  return {
    cli: { version: VERSION, installation: installation() },
    newestCli: () => newestRelease(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    cLibrary: machineCLibrary(),
    osRelease: readOsRelease(),
    feed: async (url) => {
      const response = await request(url, { signal: AbortSignal.timeout(20000), redirect: "error" });
      if (!response.ok) return { ok: false, status: response.status };
      const manifest = (await response.json()) as {
        Assets?: Array<{ Version?: string; Type?: string }>;
      };
      const versions = (manifest.Assets ?? [])
        .filter((a) => a.Type === "Full" && a.Version)
        .map((a) => a.Version!)
        .sort((a, b) => {
          const av = a.split(".").map(Number),
            bv = b.split(".").map(Number);
          for (let i = 0; i < Math.max(av.length, bv.length); i++)
            if ((av[i] ?? 0) !== (bv[i] ?? 0)) return (bv[i] ?? 0) - (av[i] ?? 0);
          return 0;
        });
      return { ok: true, status: response.status, latest: versions[0] };
    },
    agent: async () => {
      const { currentSecret, verifyAgent } = await import("./cli-agent.js");
      try {
        // The credential cliBearer would use, checked with the service.
        const secret = currentSecret();
        if (!secret) return { error: "not signed in" };
        return { username: (await verifyAgent(secret, issuer(), { attempts: 1 })).username };
      } catch (error) {
        return { error: (error as Error).message };
      }
    },
    installed: installedEngine,
    help: async (binary) => {
      try {
        await run(binary, ["--help"], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 30000,
          maxBuffer: 4 * 1024 * 1024,
          env: engineEnvironment(),
        });
        return { ok: true };
      } catch (error) {
        const failure = error as Error & { stderr?: string };
        return { ok: false, output: failure.stderr?.trim() || failure.message };
      }
    },
    renderer: async (binary, softwareRendering) => {
      try {
        const report = await checkHeadlessRenderer(binary, {
          world: "",
          headless: true,
          softwareRendering,
        });
        return report ? { adapter: report.adapter, kind: report.kind } : { error: "no diagnostic" };
      } catch (error) {
        return { error: (error as Error).message };
      }
    },
  };
}

export async function runDoctorCli(args: string[]): Promise<void> {
  const json = args.includes("--json");
  if (args.some((a) => a !== "--json")) throw new Error("Usage: zero doctor [--json]");
  const checks = await doctorChecks(await machineServices());
  process.stdout.write(json ? JSON.stringify({ checks }, null, 2) + "\n" : formatChecks(checks));
  if (checks.some((c) => c.status === "fail")) process.exitCode = 1;
}
