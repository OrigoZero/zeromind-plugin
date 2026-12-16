// An engine on this computer that needs no sign-in: the CLI starts the
// installed engine offline as a sub-client, which serves its tools on a
// loopback port to requests carrying a token only this CLI holds, and `zero
// run`, `zero capture` and `zero guide` call it there. A keeper process holds
// the engine's stdin open (a sub-client ends when its stdin closes) and writes
// the state file the commands read: the engine's process, its port and token.

import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { dataDir } from "./config.js";
import type { ToolOutcome } from "./mcp-client.js";
import { noAnswer, unreachableReason } from "./network.js";

/** The file the keeper states the local engine in. */
export const localEngineStatePath = () => join(dataDir(), "local-engine.json");

/** The log the local engine writes its output to. */
export const localEngineLogPath = () => join(dataDir(), "local-engine.log");

/** The id the local engine is reached by: the client its calls run as (`user`, `agent` and `default` are reserved). */
export const LOCAL_CLIENT_ID = "local";

/** What the keeper states about the engine it holds. */
export type LocalEngine = {
  name: string;
  /** The ZeroMind world the engine is live in, when it is in one (a guest's). */
  world?: string;
  pid: number;
  keeper: number;
  /** When each process started, as the kernel states it, where it does (Linux). */
  pidStart?: string;
  keeperStart?: string;
  port: number;
  token: string;
  softwareRendering: boolean;
  log: string;
  startedAt: string;
};

/** What the keeper states when the engine ended before it served. */
type Ended = { name: string; exited: number | string; log: string };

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

function readState(): LocalEngine | Ended | undefined {
  try {
    return JSON.parse(readFileSync(localEngineStatePath(), "utf8")) as LocalEngine | Ended;
  } catch {
    return undefined;
  }
}

/** The local engine, when one runs. */
export function runningLocalEngine(): LocalEngine | undefined {
  const state = readState();
  if (!state || !("port" in state)) return undefined;
  return same(state.pid, state.pidStart) ? state : undefined;
}

/** The lock a starting local engine holds, so a second start waits for none and starts none. */
const startLockPath = () => join(dataDir(), "local-engine.lock");

/** Take the start lock, or say who holds it. */
function takeStartLock(): () => void {
  const path = startLockPath();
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
        throw new Error(`A local engine is already starting (zero new, process ${holder}); wait for it, or zero close.`);
      rmSync(path, { force: true });
    }
  }
  throw new Error(`Could not take ${path}`);
}

/** Refuse to start a second local engine, before anything is installed. */
export function assertNoLocalEngine(): void {
  const running = runningLocalEngine();
  if (running) throw new Error(`A local engine already runs ("${running.name}"); zero close stops it.`);
}

/** The last lines of the local engine's log. */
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
  /** The `ses_` the engine connects to `world` with, handed over in its environment. */
  userToken?: string;
  /** How a new `world` starts when this boot first seeds it, or how the offline session starts (`--world-start`), where the engine takes it. */
  worldStart?: string;
  /** How long to wait for the engine to serve; its first boot downloads the built-in library. */
  waitMs?: number;
};

/** Start the installed engine offline as a local sub-client and wait until it serves. */
export async function startLocalEngine(
  options: LocalStartOptions,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<LocalEngine> {
  await mkdir(dataDir(), { recursive: true });
  const release = takeStartLock();
  try {
    assertNoLocalEngine();
    rmSync(localEngineStatePath(), { force: true });
    return await launch(options, env, log);
  } finally {
    release();
  }
}

async function launch(
  options: LocalStartOptions,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<LocalEngine> {
  const args = [
    "--subclient",
    ...(options.world ? ["--world-guid", options.world] : ["--offline"]),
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
        name: options.name,
        ...(options.world ? { world: options.world } : {}),
        binary: options.binary,
        args,
        state: localEngineStatePath(),
        log: localEngineLogPath(),
        softwareRendering: options.softwareRendering,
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
    const state = readState();
    if (state && "port" in state) return state;
    if (state && "exited" in state)
      throw new Error(
        `The local engine ended before it served (exit ${state.exited}). Its log ends:\n${await logTail(state.log)}`,
      );
    if (keeperEnded !== undefined)
      throw new Error(
        `The process that holds the local engine ended (${keeperEnded}) before the engine served. The log ends:\n${await logTail(localEngineLogPath())}`,
      );
    if (Date.now() > deadline) {
      // An engine that serves after this would run with no one to reach it.
      if (child.pid !== undefined && alive(child.pid)) process.kill(child.pid, "SIGTERM");
      throw new Error(
        `The local engine did not serve within ${Math.round((options.waitMs ?? 600_000) / 1000)} s and was stopped. Its log ends:\n${await logTail(localEngineLogPath())}`,
      );
    }
    if (Date.now() > nextNote) {
      log("Still starting (the first boot downloads the engine's built-in library)...");
      nextNote = Date.now() + 30_000;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Stop the local engine, if one runs; answers the one it stopped. */
export async function stopLocalEngine(): Promise<LocalEngine | undefined> {
  const engine = runningLocalEngine();
  if (!engine) {
    // A state the keeper left behind names no live engine of ours.
    rmSync(localEngineStatePath(), { force: true });
    return undefined;
  }
  // SIGTERM to the keeper closes the engine's stdin, which ends a sub-client;
  // what is still alive after that is killed, and only what is ours.
  const ours: Array<[number, string | undefined]> = [
    [engine.keeper, engine.keeperStart],
    [engine.pid, engine.pidStart],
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
  rmSync(localEngineStatePath(), { force: true });
  return engine;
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
      response = await fetch(url, {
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
        `The local engine did not answer: ${why}. zero engines shows whether it runs; its log is ${this.engine.log}`,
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
      const response = await fetch(`http://127.0.0.1:${this.engine.port}${path}`, {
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

