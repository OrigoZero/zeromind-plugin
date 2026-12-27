// The engines on this computer that need no sign-in: the CLI starts the
// installed engine as a sub-client, which serves its tools on a loopback port
// to requests carrying a token only this CLI holds, and `zero run`, `zero
// capture` and the rest call it there. A keeper process holds the engine's
// stdin open (a sub-client ends when its stdin closes) and writes the state
// file the commands read: the engine's process, its port and token.
//
// Several engines run side by side, one per game, each addressed by its
// game's name: all of a person's agents may share one computer. Each has a
// folder of its own under the data root (`local-engines/<id>/`) holding its
// state, its log and its start lock. A command names the engine it means
// (`--engine <name>`, or `ZERO_ENGINE`), or reaches the only one that runs;
// with two running and none named, it names them and does nothing.

import { spawn } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { closeSync, openSync, readFileSync, readdirSync, rmSync, writeSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { dataDir } from "./config.js";
import type { ToolOutcome } from "./mcp-client.js";
import { noAnswer, request, unreachableReason } from "./network.js";

/** The folder that holds one folder per local engine. */
export const localEnginesRoot = () => join(dataDir(), "local-engines");

/**
 * The id a game's engine goes by on this computer: its name in lower case
 * with its accents dropped, every run of other characters a `-`. Names that
 * differ only in case, accents and punctuation are one engine. A name with
 * letters outside `a`-`z` (Japanese, Greek, Cyrillic) adds a digest of its
 * letters, so two such names are two engines.
 */
export function engineId(name: string): string {
  const plain = name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
  const id =
    plain
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/, "") || "game";
  const letters = plain.replace(/[^\p{L}\p{N}]+/gu, "");
  if (!/[^a-z0-9]/.test(letters)) return id;
  return `${id}-${createHash("sha256").update(letters).digest("hex").slice(0, 8)}`;
}

/** The folder of the engine `id`. */
export const localEngineDir = (id: string) => join(localEnginesRoot(), id);

/** The file the keeper states the engine `id` in. */
export const localEngineStatePath = (id: string) => join(localEngineDir(id), "state.json");

/** The log the engine `id` writes its output to. */
export const localEngineLogPath = (id: string) => join(localEngineDir(id), "engine.log");

/** The id a local engine is reached by: the client its calls run as (`user`, `agent` and `default` are reserved). */
export const LOCAL_CLIENT_ID = "local";

/** The environment variable that names the engine a shell's commands reach. */
export const ENGINE_ENV = "ZERO_ENGINE";

/** What the keeper states about the engine it holds. */
export type LocalEngine = {
  /** The engine's id ({@link engineId} of its name). */
  id: string;
  name: string;
  /** The ZeroMind world the engine is live in, when it is in one (a guest's). */
  world?: string;
  /** The folder the game's world is kept in, when it has one. */
  dir?: string;
  /** The engine executable it runs. */
  binary?: string;
  pid: number;
  keeper: number;
  /** When each process started, as the kernel states it, where it does (Linux). */
  pidStart?: string;
  keeperStart?: string;
  port: number;
  token: string;
  softwareRendering: boolean;
  /** Minutes with no call after which the engine stops itself. */
  idleMinutes?: number;
  log: string;
  startedAt: string;
};

/** What the keeper states when the engine ended before it served. */
type Ended = { id: string; name: string; exited: number | string; log: string };

/** What the keeper states when an engine that served has stopped: why, and what brings it back. */
export type StoppedEngine = {
  id: string;
  name: string;
  world?: string;
  dir?: string;
  /** Why it stopped, as the engine said it, else how its process ended. */
  stopped: string;
  stoppedAt: string;
  log: string;
};

type State = LocalEngine | Ended | StoppedEngine;

/**
 * Whether process `pid` still runs. A zombie (ended, and not yet reaped by its
 * parent, as under a container's process 1 that reaps nothing) has ended.
 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return processState(pid) !== "Z";
}

/**
 * The state letter of process `pid` (`/proc/<pid>/stat` field 3: `R`, `S`,
 * `Z` for a zombie, ...), or `undefined` where the kernel does not state it.
 */
export function processState(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
  } catch {
    return undefined;
  }
}

/**
 * When process `pid` started, in clock ticks since boot (`/proc/<pid>/stat`
 * field 22), or `undefined` where the kernel does not state it. A process id
 * the system has given to another process since has another start.
 */
export function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

/** Whether `pid` is the process that started at `start` (any live `pid` where starts are not stated). */
function same(pid: number, start: string | undefined): boolean {
  if (!alive(pid)) return false;
  return start === undefined || processStart(pid) === undefined || processStart(pid) === start;
}

function readState(id: string): State | undefined {
  try {
    return JSON.parse(readFileSync(localEngineStatePath(id), "utf8")) as State;
  } catch {
    return undefined;
  }
}

/** How long a keeper that outlives its engine is given to state why the engine ended. */
const KEEPER_STATES_END_MS = 5_000;

/**
 * What engine `id`'s keeper states, once it has stated the engine's end. The
 * keeper writes why the engine stopped just after the engine's process has
 * ended, so while the engine is gone and its keeper still runs, the reason is
 * on its way and this waits for it.
 */
function settledState(id: string): State | undefined {
  const deadline = Date.now() + KEEPER_STATES_END_MS;
  for (;;) {
    const state = readState(id);
    if (!state || !("port" in state) || same(state.pid, state.pidStart)) return state;
    // A keeper that has ended has written all it will, perhaps since the read above.
    if (!same(state.keeper, state.keeperStart)) return readState(id);
    if (Date.now() > deadline) return state;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

/** The ids of the engines that have a folder here. */
function engineIds(): string[] {
  try {
    return readdirSync(localEnginesRoot(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** Whether a state states an engine whose processes still run. */
function runs(state: State | undefined): state is LocalEngine {
  return Boolean(state && "port" in state && same(state.pid, state.pidStart));
}

/** The local engines that run, by name. */
export function runningLocalEngines(): LocalEngine[] {
  return engineIds()
    .map(readState)
    .filter(runs)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The local engines that served and have stopped, each with why. An engine
 * whose processes ended without the keeper saying so (the computer restarted)
 * is stopped too. Asked just as an engine ends, it answers once the engine's
 * keeper has said why.
 */
export function stoppedLocalEngines(): StoppedEngine[] {
  const stopped: StoppedEngine[] = [];
  for (const id of engineIds()) {
    const state = settledState(id);
    if (!state) continue;
    if ("stopped" in state) stopped.push(state);
    else if ("port" in state && !same(state.pid, state.pidStart))
      stopped.push({
        id: state.id ?? id,
        name: state.name,
        ...(state.world ? { world: state.world } : {}),
        ...(state.dir ? { dir: state.dir } : {}),
        stopped: "its process is gone (the computer restarted, or it was ended)",
        stoppedAt: "",
        log: state.log,
      });
  }
  return stopped;
}

/** The local engine named `name` (by its name or its id), when it runs. */
export function localEngineNamed(name: string): LocalEngine | undefined {
  const state = readState(engineId(name));
  return runs(state) ? state : undefined;
}

/** How a command names one engine, for the engines that run. */
export const engineFlag = (name: string) => `--engine ${JSON.stringify(name)}`;

/**
 * What brings a stopped engine's game back: `zero open` on its folder, or on
 * its name when it has none.
 */
export const reopenCommand = (engine: { name: string; dir?: string }) =>
  `zero open ${engine.dir ? shellWord(engine.dir) : JSON.stringify(engine.name)}`;

/** `path` as one shell word, relative to the working directory when it is inside it. */
function shellWord(path: string): string {
  const here = process.cwd();
  const shown = path === here ? "." : path.startsWith(here + "/") ? `./${path.slice(here.length + 1)}` : path;
  return /^[A-Za-z0-9_./+-]+$/.test(shown) ? shown : `'${shown.replace(/'/g, `'\\''`)}'`;
}

/** A local engine that does not run, said with why it stopped and what brings it back. */
export class NoSuchEngine extends Error {}

/**
 * The local engine a command reaches: the one `name` (or `ZERO_ENGINE`)
 * names, else the only one that runs. Answers nothing when none runs and
 * none is named. Refuses a name no running engine has, saying why it stopped
 * when it did, and refuses to choose between several.
 */
export function chooseLocalEngine(name: string | undefined = process.env[ENGINE_ENV] || undefined): LocalEngine | undefined {
  if (name) {
    const engine = localEngineNamed(name);
    if (engine) return engine;
    const stopped = stoppedLocalEngines().find((e) => e.id === engineId(name));
    const running = runningLocalEngines();
    throw new NoSuchEngine(
      stopped
        ? `The engine "${stopped.name}" stopped: ${stopped.stopped}. ${reopenCommand(stopped)} brings the game back.`
        : `No engine named "${name}" runs on this computer${running.length ? `; the ones that run: ${running.map((e) => `"${e.name}"`).join(", ")}` : ""}. zero engines lists them.`,
    );
  }
  const running = runningLocalEngines();
  if (running.length <= 1) return running[0];
  throw new NoSuchEngine(
    `${running.length} engines run on this computer (${running.map((e) => `"${e.name}"`).join(", ")}), so a command names the one it means: zero ${engineFlag(running[0].name)} <command>, or ${ENGINE_ENV}=${shellWord(running[0].name)} in this shell's environment.`,
  );
}

/** The local engine a command reaches when one runs and it is not ambiguous, else nothing. */
export function runningLocalEngine(name?: string): LocalEngine | undefined {
  try {
    return chooseLocalEngine(name);
  } catch {
    return undefined;
  }
}

/** Take the start lock of engine `id`, or say who holds it. */
function takeStartLock(id: string, name: string): () => void {
  const path = join(localEngineDir(id), "start.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number(readFileSync(path, "utf8"));
      if (Number.isInteger(holder) && holder > 0 && alive(holder))
        throw new Error(`The engine "${name}" is already starting (process ${holder}); wait for it.`);
      rmSync(path, { force: true });
    }
  }
  throw new Error(`Could not take ${path}`);
}

/** Refuse to start an engine for a game whose engine runs, before anything is installed. */
export function assertNoLocalEngine(name: string): void {
  const running = localEngineNamed(name);
  if (running)
    throw new Error(
      `The engine "${running.name}" already runs; zero ${engineFlag(running.name)} <command> reaches it, zero close ${engineFlag(running.name)} stops it, and a game of another name starts an engine of its own.`,
    );
}

/** The last lines of a local engine's log. */
export async function logTail(path: string, lines = 15): Promise<string> {
  try {
    return (await readFile(path, "utf8")).trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

export type LocalStartOptions = {
  name: string;
  binary: string;
  softwareRendering: boolean;
  width: number;
  height: number;
  idleMinutes?: number;
  /** A ZeroMind world to go live in, as the identity `userToken` names; else the engine starts offline. */
  world?: string;
  /** The folder the game's world is kept in (`--world-dir`): offline, the world itself; live, what an empty world starts from. */
  dir?: string;
  /** The `ses_` the engine connects to `world` with, handed over in its environment. */
  userToken?: string;
  /** How a new `world` starts when this boot first seeds it, or how the offline session starts (`--world-start`), where the engine takes it. */
  worldStart?: string;
  /** How long to wait for the engine to serve; its first boot downloads the built-in library. */
  waitMs?: number;
};

/** Start the installed engine as a local sub-client named `options.name` and wait until it serves. */
export async function startLocalEngine(
  options: LocalStartOptions,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<LocalEngine> {
  const id = engineId(options.name);
  await mkdir(localEngineDir(id), { recursive: true });
  const release = takeStartLock(id, options.name);
  try {
    assertNoLocalEngine(options.name);
    rmSync(localEngineStatePath(id), { force: true });
    return await launch(id, options, env, log);
  } finally {
    release();
  }
}

async function launch(
  id: string,
  options: LocalStartOptions,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<LocalEngine> {
  const args = [
    "--subclient",
    ...(options.world ? ["--world-guid", options.world] : ["--offline"]),
    ...(options.dir ? ["--world-dir", options.dir] : []),
    ...(options.worldStart ? ["--world-start", options.worldStart] : []),
    "--headless",
    "--headless-width",
    String(options.width),
    "--headless-height",
    String(options.height),
    ...(options.softwareRendering ? ["--software-rendering"] : []),
    ...(options.idleMinutes ? ["--exit-after-idle-minutes", String(options.idleMinutes)] : []),
  ];
  const keeper = join(dirname(fileURLToPath(import.meta.url)), "local-engine-keeper.js");
  const statePath = localEngineStatePath(id);
  const logPath = localEngineLogPath(id);
  const child = spawn(process.execPath, [keeper], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...env,
      ZERO_SUBCLIENT_TOKEN: randomBytes(32).toString("hex"),
      ZERO_SUBCLIENT_LINK_SECRET: randomBytes(16).toString("hex"),
      ZERO_SUBCLIENT_ID: LOCAL_CLIENT_ID,
      // Any tag from 1 up names this engine's task handles; the host engine a
      // sub-client normally has hands out its own, and here there is none.
      ZERO_SUBCLIENT_HANDLE_TAG: String(randomInt(1, 2 ** 31 - 1)),
      // The engine takes its sign-in from here rather than its command line,
      // which every process on the computer can read.
      ...(options.world && options.userToken ? { ZERO_SUBCLIENT_USER_TOKEN: options.userToken } : {}),
      ZERO_LOCAL_ENGINE: JSON.stringify({
        id,
        name: options.name,
        ...(options.world ? { world: options.world } : {}),
        ...(options.dir ? { dir: options.dir } : {}),
        binary: options.binary,
        args,
        state: statePath,
        log: logPath,
        softwareRendering: options.softwareRendering,
        ...(options.idleMinutes ? { idleMinutes: options.idleMinutes } : {}),
      }),
    },
  });
  let keeperEnded: string | undefined;
  child.on("exit", (code, signal) => (keeperEnded = `${code ?? signal}`));
  child.on("error", (error) => (keeperEnded = error.message));
  child.unref();
  const deadline = Date.now() + (options.waitMs ?? 600_000);
  let nextNote = Date.now() + 20_000;
  for (;;) {
    const state = readState(id);
    if (state && "port" in state) return state;
    if (state && "exited" in state)
      throw new Error(
        `The local engine ended before it served (exit ${state.exited}). Its log ends:\n${await logTail(state.log)}`,
      );
    if (keeperEnded !== undefined)
      throw new Error(
        `The process that holds the local engine ended (${keeperEnded}) before the engine served. The log ends:\n${await logTail(logPath)}`,
      );
    if (Date.now() > deadline) {
      // An engine that serves after this would run with no one to reach it.
      if (child.pid !== undefined && alive(child.pid)) process.kill(child.pid, "SIGTERM");
      throw new Error(
        `The local engine did not serve within ${Math.round((options.waitMs ?? 600_000) / 1000)} s and was stopped. Its log ends:\n${await logTail(logPath)}`,
      );
    }
    if (Date.now() > nextNote) {
      log("Still starting (the first boot downloads the engine's built-in library)...");
      nextNote = Date.now() + 30_000;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Stop local engine `engine`: its processes end and its state goes, its log
 * stays. Answers it, or nothing when it had stopped already.
 */
export async function stopLocalEngine(engine: LocalEngine | StoppedEngine): Promise<LocalEngine | undefined> {
  const id = engine.id;
  const state = readState(id);
  if (!runs(state)) {
    // A state the keeper left behind names no live engine of ours.
    rmSync(localEngineStatePath(id), { force: true });
    return undefined;
  }
  // SIGTERM to the keeper closes the engine's stdin, which ends a sub-client;
  // what is still alive after that is killed, and only what is ours.
  const ours: Array<[number, string | undefined]> = [
    [state.keeper, state.keeperStart],
    [state.pid, state.pidStart],
  ];
  for (const [pid, start] of ours) {
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      if (!same(pid, start)) break;
      try {
        process.kill(pid, signal);
      } catch {
        /* Already gone. */
      }
      const until = Date.now() + (signal === "SIGTERM" ? 15_000 : 5_000);
      while (same(pid, start) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    }
    if (same(pid, start)) throw new Error(`Could not stop the local engine's process ${pid}.`);
  }
  rmSync(localEngineStatePath(id), { force: true });
  return state;
}

/** A result's text blocks, joined. */
function blockText(content: unknown[]): string {
  return content
    .map((block) => (block as { text?: unknown })?.text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

/**
 * The outcome of a local engine's answer. A sub-client answers with the
 * tool's own value under `_meta.zeroContent`: an object, a string, or an image
 * (`{ type: "image", data, mime_type, ... }`), which becomes an image block.
 */
export function localOutcome(result: {
  content?: unknown[];
  isError?: boolean;
  _meta?: { zeroContent?: unknown };
}): ToolOutcome {
  const content = Array.isArray(result.content) ? result.content : [];
  const value = result._meta?.zeroContent;
  if (value === undefined)
    return { text: blockText(content), isError: result.isError === true, content };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const row = value as Record<string, unknown>;
    if (row.type === "image" && typeof row.data === "string") {
      const { data, mime_type, type: _type, ...rest } = row;
      return {
        text: JSON.stringify(rest),
        isError: result.isError === true,
        content: [
          { type: "image", data, mimeType: typeof mime_type === "string" ? mime_type : "image/png" },
          ...content,
        ],
        structuredContent: rest,
      };
    }
  }
  return {
    text: typeof value === "string" ? value : JSON.stringify(value),
    isError: result.isError === true,
    content,
    structuredContent: value,
  };
}

/** Calls the local engine's tools over its loopback port. */
export class LocalEngineClient {
  private nextId = 1;
  constructor(private readonly engine: LocalEngine) {}

  /**
   * Send one JSON-RPC request to the engine's `/engine/mcp` and answer its
   * `result`, or its refusal as `error`.
   */
  async request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<{ result?: Record<string, unknown>; error?: string }> {
    const id = this.nextId++;
    const url = `http://127.0.0.1:${this.engine.port}/engine/mcp`;
    let response: Response;
    try {
      response = await request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.engine.token}`,
          "x-zero-client": LOCAL_CLIENT_ID,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
    } catch (error) {
      const why = noAnswer(error)
        ? unreachableReason(url, error).detail
        : (error as Error).message;
      throw new Error(
        `The local engine "${this.engine.name}" did not answer: ${why}. zero engines shows whether it runs; its log is ${this.engine.log}`,
        { cause: error },
      );
    }
    const body = (await response.json()) as {
      error?: { message?: string };
      result?: Record<string, unknown>;
    };
    if (!response.ok || body.error) return { error: body.error?.message ?? `HTTP ${response.status}` };
    return { result: body.result ?? {} };
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const answer = await this.request("tools/call", { name, arguments: args });
    if (answer.error !== undefined) return { text: answer.error, isError: true };
    return localOutcome(answer.result as Parameters<typeof localOutcome>[0]);
  }

  /** The engine's tools, as its `tools/list` answers them. */
  async listTools(): Promise<unknown[]> {
    const answer = await this.request("tools/list", {});
    if (answer.error !== undefined) throw new Error(answer.error);
    const tools = answer.result?.tools;
    return Array.isArray(tools) ? tools : [];
  }

  /**
   * Read one of the engine's own routes (`/engine/status`, `/engine/logs`),
   * which its HTTP thread answers without waiting for a frame, so a busy or
   * stopped frame loop still answers. Answers `undefined` when the engine does
   * not answer within `timeoutMs`.
   */
  async route(path: string, timeoutMs = 5_000): Promise<{ status: number; text: string } | undefined> {
    try {
      const response = await request(`http://127.0.0.1:${this.engine.port}${path}`, {
        headers: { authorization: `Bearer ${this.engine.token}`, "x-zero-client": LOCAL_CLIENT_ID },
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: response.status, text: await response.text() };
    } catch {
      return undefined;
    }
  }

  async close(): Promise<void> {}
}

