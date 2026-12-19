import { spawn, execFile, execFileSync } from "node:child_process";
import { installedCpuDriver } from "./cpu-driver.js";
import { promisify } from "node:util";
import { existsSync, closeSync, openSync } from "node:fs";
import { mkdir, open as openFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { McpHttpClient, type ToolOutcome } from "./mcp-client.js";
import { installEngine, installedEngine } from "./engine-install.js";
import { cacheDir } from "./config.js";
import { openWithPlatform } from "./cli-open.js";
import { executeAndWait } from "./engine-execution.js";
import { forgetEngine, recordEngine, updateEngine } from "./engine-registry.js";
import { describeMissingLibrary, missingSharedLibrary } from "./runtime-libraries.js";

type Session = {
  session_id: string;
  world_guid: string;
  branch: string;
  kind: string;
  drivable: boolean;
  claimed_by_another: boolean;
};
type Caller = Pick<McpHttpClient, "callTool">;
type ListedWorld = { guid: string; name: string; default_branch?: string };
type HostedData = Record<string, unknown> & {
  worlds?: ListedWorld[];
  sessions?: Session[];
  pinned?: string | { session_id?: string } | null;
  open?: { native?: string; browser?: string };
  connected?: boolean;
  switched?: boolean;
  branch?: string;
};
export function toolData(result: ToolOutcome): HostedData {
  if (result.isError) throw new Error(result.text);
  if (result.structuredContent && typeof result.structuredContent === "object")
    return result.structuredContent as HostedData;
  const data: unknown = JSON.parse(result.text);
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("Hosted operation returned an invalid result");
  return data as HostedData;
}

export async function findEngine(explicit?: string): Promise<string | undefined> {
  const override = explicit ?? process.env.ZERO_ENGINE_BIN;
  if (override) {
    const path = resolve(override);
    if (!existsSync(path)) throw new Error(`Engine executable does not exist: ${path}`);
    return path;
  }
  const installed = await installedEngine();
  if (installed) return installed.binary;
  if (process.platform === "win32") {
    try {
      const registration = execFileSync(
        "reg",
        ["query", "HKCU\\Software\\Classes\\zero\\shell\\open\\command", "/ve"],
        { encoding: "utf8", windowsHide: true, timeout: 5000 },
      );
      const candidate = registration.match(/REG_SZ\s+"([^"]+)"/)?.[1];
      if (candidate && isAbsolute(candidate) && existsSync(candidate)) return candidate;
    } catch {
      /* Standard installation paths are checked below. */
    }
  }
  const candidates =
    process.platform === "win32"
      ? [
          join(
            process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
            "ZeroEngine",
            "current",
            "native.exe",
          ),
        ]
      : process.platform === "darwin"
        ? [
            join(homedir(), "Applications/Zero.app/Contents/MacOS/native"),
            "/Applications/Zero.app/Contents/MacOS/native",
          ]
        : [];
  return candidates.find((path) => existsSync(path));
}

export type OpenOptions = {
  world: string;
  branch?: string;
  session?: string;
  native?: boolean;
  browser?: boolean;
  bin?: string;
  newSession?: boolean;
  timeoutMs?: number;
  headless?: boolean;
  softwareRendering?: boolean;
  /** Minutes a headless engine may go with no tool call before it stops; 0 keeps it running. */
  idleMinutes?: number;
  /** The conversation launching the engine, recorded so it can close what it launched. */
  conversation?: string;
  width?: number;
  height?: number;
  /** Open the world as a player runs it: the runtime profile, in play. */
  play?: boolean;
  /** A scenario the player runs once the world is up (`--scenario`), its report awaited. */
  scenario?: string;
  /** Seconds of game the scenario runs for. */
  scenarioSeconds?: number;
  /** Frames a second of game the scenario steps at. */
  scenarioFrameRate?: number;
  /** Host file the scenario's report is written to. */
  report?: string;
  /** Leave the engine running once the scenario's report has arrived. */
  keep?: boolean;
};

export function nativeLaunchArgs(options: OpenOptions, launchUrl: string): string[] {
  if (options.softwareRendering && !options.headless)
    throw new Error("--software-rendering requires --headless");
  if ((options.width !== undefined || options.height !== undefined) && !options.headless)
    throw new Error("--width and --height require --headless");
  if (options.browser && (options.headless || options.softwareRendering))
    throw new Error("Headless and software rendering select a native engine");
  if (options.scenario !== undefined && !options.play)
    throw new Error("--scenario runs in play: open with --play");
  if (
    (options.scenarioSeconds !== undefined || options.scenarioFrameRate !== undefined) &&
    options.scenario === undefined
  )
    throw new Error("--scenario-seconds and --scenario-frame-rate need --scenario");
  if ((options.report !== undefined || options.keep) && options.scenario === undefined)
    throw new Error("--report and --keep need --scenario");
  if (options.play && options.browser)
    throw new Error("A headless or scenario play runs in a native engine; open a browser player with zero open <world> --play --browser");
  const args = [launchUrl, ...(options.branch ? ["--branch", options.branch] : [])];
  if (options.headless) {
    const width = options.width ?? (options.softwareRendering ? 640 : 1280);
    const height = options.height ?? (options.softwareRendering ? 360 : 720);
    for (const dimension of [width, height])
      if (!Number.isInteger(dimension) || dimension < 1 || dimension > 8192)
        throw new Error("Framebuffer dimensions must be integers from 1 to 8192");
    args.push("--headless", "--headless-width", String(width), "--headless-height", String(height));
  }
  if (options.softwareRendering) args.push("--software-rendering");
  if (options.scenario !== undefined) {
    args.push("--scenario", options.scenario);
    if (options.scenarioSeconds !== undefined)
      args.push("--scenario-seconds", String(options.scenarioSeconds));
    if (options.scenarioFrameRate !== undefined)
      args.push("--scenario-frame-rate", String(options.scenarioFrameRate));
  }
  return args;
}

/** The launch URL a player opens with: the same launch, in the mode that boots the runtime profile in play. */
export function playerLaunchUrl(launchUrl: string): string {
  const url = new URL(launchUrl);
  url.searchParams.set("mode", "ref");
  return url.toString();
}

/** What a scenario report line starts with, before the secret and the report. */
const SCENARIO_REPORT_PREFIX = "ZERO_SCENARIO_REPORT ";

/** How a scenario a launched engine ran ended, as the engine reports it to the process that launched it. */
export type ScenarioReport = {
  world: string;
  scenario: string;
  outcome: "done" | "failed";
  error?: string;
  /** The replay's report: its summary, its rows and its frames by scenario position. */
  report?: Record<string, unknown>;
};

/**
 * The last scenario report for `world` among `lines`, read only from lines
 * signed with `secret`; any other line, a forged one included, is skipped.
 */
export function lastScenarioReport(
  lines: string[],
  secret: string,
  world: string,
): ScenarioReport | undefined {
  const signed = `${SCENARIO_REPORT_PREFIX}${secret} `;
  let last: ScenarioReport | undefined;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.startsWith(signed)) continue;
    try {
      const report = JSON.parse(line.slice(signed.length)) as ScenarioReport;
      if (report.world === world && (report.outcome === "done" || report.outcome === "failed"))
        last = report;
    } catch {
      // A signed line that does not parse states no outcome.
    }
  }
  return last;
}

const runExecutable = promisify(execFile);

/**
 * The environment an engine runs in. Each engine establishes its own
 * portable-application location, and a CPU Vulkan driver the CLI unpacked for
 * this user (`installUserCpuDriver`) is added to the drivers the Vulkan loader
 * reads.
 */
export function engineEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, APPIMAGE: undefined, APPDIR: undefined };
  const driver = installedCpuDriver();
  if (driver) {
    // A list that replaces the system's drivers (`VK_DRIVER_FILES`, or the
    // older `VK_ICD_FILENAMES`) is the one the loader reads; otherwise the
    // driver joins the system's through `VK_ADD_DRIVER_FILES`.
    const variable = ["VK_DRIVER_FILES", "VK_ICD_FILENAMES"].find((name) => env[name]?.trim()) ?? "VK_ADD_DRIVER_FILES";
    const named = env[variable]?.split(delimiter).filter(Boolean) ?? [];
    if (!named.includes(driver)) env[variable] = [...named, driver].join(delimiter);
  }
  return env;
}

/** The environment variable a launched engine reads the secret it signs its world-load reports with from. */
export const LAUNCHER_SECRET_ENV = "ZERO_LAUNCHER_SECRET";
/** What a world-load report line starts with, before the secret and the report. */
const LOAD_REPORT_PREFIX = "ZERO_WORLD_LOAD ";

/** How a world load ended, as the engine reports it to the process that launched it. */
export type WorldLoadReport = {
  world: string;
  attempt?: number;
  outcome: "loaded" | "stopped";
  stage?: string;
  error?: string;
};

/**
 * The last world-load report for `world` among `lines`, read only from lines
 * signed with `secret`; any other line, a forged one included, is skipped.
 */
export function lastWorldLoadReport(
  lines: string[],
  secret: string,
  world: string,
): WorldLoadReport | undefined {
  const signed = `${LOAD_REPORT_PREFIX}${secret} `;
  let last: WorldLoadReport | undefined;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.startsWith(signed)) continue;
    try {
      const report = JSON.parse(line.slice(signed.length)) as WorldLoadReport;
      if (report.world === world && (report.outcome === "loaded" || report.outcome === "stopped"))
        last = report;
    } catch {
      // A signed line that does not parse states no outcome.
    }
  }
  return last;
}

/** The error a launch ends with when the engine's world load stopped. */
export function describeStoppedLoad(report: WorldLoadReport, logfile: string): string {
  const where = report.stage ? ` at ${report.stage}` : "";
  const why = report.error ? `: ${report.error}` : "";
  const access = report.stage === "checkingAccess" || report.stage === "gettingEditAccess";
  const next = access
    ? "This agent needs edit access to the world: ask the world's owner to grant it, then open the world again."
    : `Inspect ${logfile}.`;
  return `The engine could not load the world; the load stopped${where}${why}\n${next}`;
}

/** Reads the lines an engine appends to its log, from where the last read ended. */
export class LogFollower {
  private offset = 0;
  private partial = "";
  constructor(private readonly path: string) {}
  async newLines(): Promise<string[]> {
    const file = await openFile(this.path, "r");
    try {
      const { size } = await file.stat();
      if (size <= this.offset) return [];
      const buffer = Buffer.alloc(size - this.offset);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, this.offset);
      this.offset += bytesRead;
      const text = this.partial + buffer.subarray(0, bytesRead).toString("utf8");
      const lines = text.split(/\r?\n/);
      this.partial = lines.pop() ?? "";
      return lines;
    } finally {
      await file.close();
    }
  }
}

/**
 * The engine a launch runs. An executable named by `--bin` or
 * `ZERO_ENGINE_BIN` is run as it is. Otherwise the engine this CLI manages is
 * brought to the newest published release first, since the engine it unpacks
 * has no installer manifest of its own to update from: an engine already
 * current is used at once, a newer release is installed. When the release
 * feed cannot be read, the installed engine is used and the reason is named;
 * with none installed, an engine the system registered is used.
 *
 * Either way, what the engine needs from this computer (its libraries and the
 * driver the CLI set up for it) is checked, and put back where it is gone.
 */
export async function launchableEngine(
  explicit: string | undefined,
  log: (line: string) => void,
): Promise<string> {
  const binary = await chooseEngine(explicit, log);
  const { repairRuntime } = await import("./runtime-repair.js");
  await repairRuntime(log);
  return binary;
}

async function chooseEngine(explicit: string | undefined, log: (line: string) => void): Promise<string> {
  if (explicit ?? process.env.ZERO_ENGINE_BIN) return (await findEngine(explicit))!;
  try {
    return (await installEngine({ log })).binary;
  } catch (error) {
    const installed = await installedEngine();
    if (installed) {
      log(
        `Could not check for a newer engine (${(error as Error).message}); launching the installed ${installed.version}.`,
      );
      return installed.binary;
    }
    const registered = await findEngine();
    if (registered) return registered;
    throw error;
  }
}

/** How long a headless engine the CLI launches may go unused before it stops, in minutes. */
export const DEFAULT_HEADLESS_IDLE_MINUTES = 60;

const acceptedArguments = new Map<string, Promise<string>>();

/** Whether the engine at `binary` takes `argument`, read from its own help. */
export async function engineAcceptsArgument(binary: string, argument: string): Promise<boolean> {
  let help = acceptedArguments.get(binary);
  if (!help) {
    help = runExecutable(binary, ["--help"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 1024 * 1024,
      env: engineEnvironment(),
    }).then(
      ({ stdout }) => stdout,
      () => "",
    );
    acceptedArguments.set(binary, help);
  }
  return (await help).includes(argument);
}

/** Stop the process tree created by a launch that failed to become ready. */
export async function stopLaunchedEngine(child: ReturnType<typeof spawn>): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  child.ref();
  try {
    const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
    if (process.platform === "win32") {
      await runExecutable("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 10000,
      }).catch((error) => {
        if (child.exitCode === null && child.signalCode === null) throw error;
      });
    } else {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          /* The owned process group may already have exited. */
        }
      }, 5000);
      timer.unref();
      try {
        await exited;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      } finally {
        clearTimeout(timer);
      }
      return;
    }
    await exited;
  } finally {
    child.unref();
  }
}

/** Exercise the requested renderer before issuing a short-lived launch credential. */
export type RendererDiagnostic = {
  headless: true;
  adapter: string;
  driver: string;
  kind: string;
  width: number;
  height: number;
};

/** What a failed renderer check tells the person, from what the engine printed. */
export function describeRendererCheckFailure(output: string, release?: string): string {
  const library = missingSharedLibrary(output);
  if (library) return describeMissingLibrary(library, release);
  const glibc = /version `GLIBC_([0-9.]+)' not found/.exec(output);
  if (glibc)
    return (
      `The engine cannot start on this system: it needs glibc ${glibc[1]} or newer, which this system's C library does not provide.\n` +
      "zero engine install installs the newest published engine; when that is the engine already installed, no published engine runs on this system's C library yet."
    );
  // The engine's note that it skipped its own update check (the CLI updates a
  // CLI-managed engine itself) says nothing about the renderer.
  const said = output
    .split("\n")
    .filter((line) => !line.startsWith("zero: update check skipped"))
    .join("\n")
    .trim();
  return `Headless renderer check failed: ${said}\nUpdate the engine with zero engine install. CPU rendering requires a software graphics driver such as Mesa lavapipe on Linux or D3D12 WARP on Windows.`;
}

export async function checkHeadlessRenderer(
  binary: string,
  options: OpenOptions,
): Promise<RendererDiagnostic | undefined> {
  if (!options.headless) return;
  const args = nativeLaunchArgs({ ...options, branch: undefined }, "").slice(1);
  let stdout: string;
  try {
    ({ stdout } = await runExecutable(binary, [...args, "--check-renderer"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 60000,
      maxBuffer: 1024 * 1024,
      env: engineEnvironment(),
    }));
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(describeRendererCheckFailure(failure.stderr?.trim() || failure.message));
  }
  const report = stdout
    .trim()
    .split(/\r?\n/)
    .reverse()
    .find((line) => line.startsWith("{"));
  let value: Partial<RendererDiagnostic> | null;
  try {
    value = JSON.parse(report ?? "");
  } catch {
    throw new Error(
      "The engine returned no renderer diagnostic; update it with zero engine install.",
    );
  }
  if (
    !value ||
    value.headless !== true ||
    typeof value.kind !== "string" ||
    typeof value.adapter !== "string" ||
    typeof value.driver !== "string" ||
    value.width !== (options.width ?? (options.softwareRendering ? 640 : 1280)) ||
    value.height !== (options.height ?? (options.softwareRendering ? 360 : 720)) ||
    (options.softwareRendering && value.kind !== "cpu")
  )
    throw new Error("The engine did not confirm the requested offscreen CPU/GPU renderer.");
  return value as RendererDiagnostic;
}

export async function openEngine(
  client: Caller,
  options: OpenOptions,
  log = (line: string) => {
    process.stderr.write(line + "\n");
  },
): Promise<HostedData> {
  nativeLaunchArgs(options, "");
  if (options.native && options.browser) throw new Error("Choose --native or --browser");
  if (options.session && (options.newSession || options.bin || options.headless || options.play))
    throw new Error("Choose an existing --session or launch a new executable");
  if (options.browser && options.bin) throw new Error("--bin selects a native executable");
  // A player is never an engine a conversation drives, so a play always launches its own.
  const createNew = options.newSession || Boolean(options.bin) || options.headless || options.play;
  const worlds = toolData(await client.callTool("world.list", {})).worlds as ListedWorld[];
  const matches = worlds.filter(
    (world) => world.guid === options.world || world.name === options.world,
  );
  let world = options.world;
  if (matches.length === 1) world = matches[0].guid;
  else if (matches.length > 1)
    throw new Error("Several worlds have that name; select a world guid");
  else if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(world))
    throw new Error(`World not found: ${options.world}`);
  const listed = toolData(await client.callTool("session.list", {}));
  const sessions = (listed.sessions ?? []) as Session[];
  const available = sessions.filter(
    (s) =>
      s.drivable &&
      !s.claimed_by_another &&
      s.world_guid === world &&
      (!options.native || s.kind === "native") &&
      (!options.browser || s.kind === "browser"),
  );
  const pinned = typeof listed.pinned === "string" ? listed.pinned : listed.pinned?.session_id;
  if (!options.branch && !options.session) {
    const branch =
      available.find((s) => s.session_id === pinned)?.branch ?? matches[0]?.default_branch;
    if (branch !== undefined) {
      if (typeof branch !== "string" || !branch)
        throw new Error("The world listing returned an invalid branch");
      options = { ...options, branch };
    }
  }
  const candidates = available.filter((s) => !options.branch || s.branch === options.branch);
  const named = options.session
    ? sessions.find((s) => s.session_id === options.session)
    : undefined;
  if (options.session && !named)
    throw new Error("The named engine is not available; list sessions again");
  if (
    named &&
    ((options.native && named.kind !== "native") || (options.browser && named.kind !== "browser"))
  )
    throw new Error("The named session does not match the requested engine kind");
  const existing =
    named ??
    candidates.find((s) => s.session_id === pinned) ??
    (!createNew && candidates.length === 1 ? candidates[0] : undefined);
  if (existing && !createNew && !options.play) {
    const result = toolData(
      await client.callTool("session.connect", {
        session: existing.session_id,
        world,
        ...(options.branch ? { branch: options.branch } : {}),
      }),
    );
    if (!result.connected) throw new Error("The selected engine did not connect");
    const ready = toolData(await executeAndWait(client, "return true"));
    if (ready.result !== true)
      throw new Error("The selected engine did not confirm command readiness");
    return result;
  }
  if (!createNew && candidates.length > 1)
    throw new Error("Several engines match; choose --session <id> or --new");
  // Install before requesting the short-lived handoff.
  const binary = options.browser ? undefined : await launchableEngine(options.bin, log);
  if (binary) await checkHeadlessRenderer(binary, options);
  if (binary && options.scenario !== undefined && !(await engineAcceptsArgument(binary, "--scenario")))
    throw new Error(
      `The engine at ${binary} runs no scenario (it takes no --scenario); zero engine install brings the newest engine.`,
    );
  // A player takes no engine from the conversation: the engine it drives stays pinned.
  if (!options.play) toolData(await client.callTool("world.disconnect", {}));
  const launched = toolData(
    await client.callTool("world.launch", {
      guid: world,
      ...(!options.browser ? { native: true } : {}),
      ...(options.branch ? { branch: options.branch } : {}),
    }),
  );
  let child: ReturnType<typeof spawn> | undefined;
  let ended: string | undefined;
  let logfile: string | undefined;
  let follower: LogFollower | undefined;
  let loadReport: WorldLoadReport | undefined;
  const launcherSecret = randomBytes(24).toString("hex");
  if (binary) {
    const handedOut = launched.open?.native;
    if (typeof handedOut !== "string" || !new URL(handedOut).searchParams.has("handoff"))
      throw new Error(
        "The server did not return an authorized native launch; update the hosted service before launching with the CLI agent identity.",
      );
    const launchUrl = options.play ? playerLaunchUrl(handedOut) : handedOut;
    const logs = join(cacheDir(), "logs");
    await mkdir(logs, { recursive: true });
    logfile = join(logs, `engine-${randomUUID()}.log`);
    const fd = openSync(logfile, "wx", 0o600);
    try {
      const idleMinutes = options.headless
        ? (options.idleMinutes ?? DEFAULT_HEADLESS_IDLE_MINUTES)
        : 0;
      const idleArgs =
        idleMinutes > 0 && (await engineAcceptsArgument(binary, "--exit-after-idle-minutes"))
          ? ["--exit-after-idle-minutes", String(idleMinutes)]
          : [];
      child = spawn(binary, [...nativeLaunchArgs(options, launchUrl), ...idleArgs], {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", fd, fd],
        env: { ...engineEnvironment(), [LAUNCHER_SECRET_ENV]: launcherSecret },
      });
      await new Promise<void>((ready, fail) => {
        child!.once("spawn", ready);
        child!.once("error", fail);
      });
      child.once("exit", (code, signal) => {
        ended = `exit ${code ?? signal}`;
      });
      if (child.pid)
        await recordEngine({
          pid: child.pid,
          binary,
          world,
          ...(options.branch ? { branch: options.branch } : {}),
          headless: Boolean(options.headless),
          ...(options.play ? { profile: "runtime" } : {}),
          ...(options.conversation ? { conversation: options.conversation } : {}),
          ...(idleArgs.length ? { idleMinutes } : {}),
          launchedAt: new Date().toISOString(),
          log: logfile,
        });
    } finally {
      closeSync(fd);
    }
    follower = new LogFollower(logfile);
    log(`Native engine starting. Log: ${logfile}`);
  } else {
    const address = launched.open?.browser;
    if (typeof address !== "string")
      throw new Error("The server returned no browser launch address");
    await openWithPlatform(address);
    log("Browser engine opening.");
  }
  if (options.play) {
    if (!child || !follower || !logfile)
      throw new Error("A headless or scenario play runs in a native engine");
    return await awaitPlayer(child, follower, logfile, launcherSecret, world, options, log);
  }
  const before = new Set(sessions.map((s) => s.session_id));
  const deadline = Date.now() + (options.timeoutMs ?? 180000);
  let interrupted = false;
  const interruptLaunch = () => {
    interrupted = true;
  };
  process.on("SIGINT", interruptLaunch);
  process.on("SIGTERM", interruptLaunch);
  try {
    while (Date.now() < deadline) {
      if (interrupted) throw new Error("Engine launch interrupted");
      const now = toolData(await client.callTool("session.list", {}));
      const appeared = (now.sessions as Session[]).filter(
        (s) =>
          !before.has(s.session_id) &&
          s.world_guid === world &&
          s.drivable &&
          !s.claimed_by_another &&
          (!binary || s.kind === "native") &&
          (!options.branch || s.branch === options.branch || options.browser),
      );
      if (appeared.length > 1)
        throw new Error("Multiple new engines appeared; choose the intended session explicitly");
      if (appeared[0]) {
        let result = toolData(
          await client.callTool("session.connect", {
            session: appeared[0].session_id,
            world,
            ...(options.branch && !options.browser ? { branch: options.branch } : {}),
          }),
        );
        if (!result.connected) throw new Error("The new engine did not connect");
        if (options.branch && appeared[0].branch !== options.branch) {
          result = toolData(
            await client.callTool("world.open", {
              world,
              branch: options.branch,
              session: appeared[0].session_id,
            }),
          );
          if (!result.switched || result.branch !== options.branch)
            throw new Error("The engine did not confirm the requested branch");
        }
        const ready = toolData(await executeAndWait(client, "return true"));
        if (ready.result !== true)
          throw new Error("The engine connected but did not confirm command readiness");
        child?.unref();
        if (child?.pid) await updateEngine(child.pid, { sessionId: appeared[0].session_id });
        log("Engine connected and ready.");
        return { ...result, ...(logfile ? { log: logfile } : {}) };
      }
      if (ended) throw new Error(`Native engine stopped during launch (${ended}). Log: ${logfile}`);
      if (follower)
        loadReport = lastWorldLoadReport(await follower.newLines(), launcherSecret, world) ?? loadReport;
      if (loadReport?.outcome === "stopped") throw new Error(describeStoppedLoad(loadReport, logfile!));
      await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
    }
    throw new Error(
      `Engine readiness timed out.${logfile ? ` Inspect ${logfile}.` : " Check the browser's boot status."}`,
    );
  } catch (error) {
    if (child) {
      try {
        await stopLaunchedEngine(child);
        if (child.pid) await forgetEngine(child.pid);
      } catch (cleanupError) {
        throw new Error(
          `${(error as Error).message}\nCould not stop the launched engine (${child.pid}): ${(cleanupError as Error).message}`,
        );
      }
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", interruptLaunch);
    process.removeListener("SIGTERM", interruptLaunch);
  }
}

/** How long a scenario may run once the world is up, in milliseconds, before the launch stops waiting. */
const SCENARIO_WAIT_MS = 60 * 60 * 1000;

/**
 * Follow a launched player until its world is up and, with a scenario, until
 * the scenario's report arrives: the report is written to `options.report`
 * (or returned), and the engine is stopped unless `options.keep`.
 */
async function awaitPlayer(
  child: ReturnType<typeof spawn>,
  follower: LogFollower,
  logfile: string,
  secret: string,
  world: string,
  options: OpenOptions,
  log: (line: string) => void,
): Promise<HostedData> {
  let ended: string | undefined;
  child.once("exit", (code, signal) => {
    ended = `exit ${code ?? signal}`;
  });
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const stop = async () => {
    await stopLaunchedEngine(child);
    if (child.pid) await forgetEngine(child.pid);
  };
  try {
    let loaded = false;
    let deadline = Date.now() + (options.timeoutMs ?? 180000);
    while (Date.now() < deadline) {
      if (interrupted) throw new Error("Engine launch interrupted");
      const lines = await follower.newLines();
      const load = lastWorldLoadReport(lines, secret, world);
      if (load?.outcome === "stopped") throw new Error(describeStoppedLoad(load, logfile));
      if (load?.outcome === "loaded" && !loaded) {
        loaded = true;
        log("World loaded in the player.");
        if (options.scenario === undefined) {
          child.unref();
          return {
            world_guid: world,
            profile: "runtime",
            mode: "play",
            pid: child.pid,
            log: logfile,
          };
        }
        deadline = Date.now() + SCENARIO_WAIT_MS;
        log(`Running scenario ${options.scenario}.`);
      }
      const scenario = loaded ? lastScenarioReport(lines, secret, world) : undefined;
      if (scenario) {
        if (scenario.outcome === "failed")
          throw new Error(`The scenario ${scenario.scenario} did not run: ${scenario.error ?? "no reason given"}. Log: ${logfile}`);
        const result: HostedData = {
          world_guid: world,
          profile: "runtime",
          mode: "play",
          scenario: scenario.scenario,
          log: logfile,
          ...(options.keep ? { pid: child.pid } : {}),
        };
        if (options.report) {
          await writeFile(options.report, JSON.stringify(scenario.report ?? {}, null, 2) + "\n");
          result.report = resolve(options.report);
        } else result.report = scenario.report;
        if (options.keep) child.unref();
        else await stop();
        return result;
      }
      if (ended) throw new Error(`Native engine stopped during launch (${ended}). Log: ${logfile}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
    }
    throw new Error(
      loaded
        ? `The scenario ${options.scenario} sent no report in time. Inspect ${logfile}.`
        : `The world did not load in the player in time. Inspect ${logfile}.`,
    );
  } catch (error) {
    try {
      await stop();
    } catch (cleanupError) {
      throw new Error(
        `${(error as Error).message}\nCould not stop the launched engine (${child.pid}): ${(cleanupError as Error).message}`,
      );
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}
