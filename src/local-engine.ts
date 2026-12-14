// An engine on this computer that needs no sign-in: the CLI starts the
// installed engine offline as a sub-client, which serves its tools on a
// loopback port to requests carrying a token only this CLI holds, and `zero
// run`, `zero capture` and `zero guide` call it there. A keeper process holds
// the engine's stdin open (a sub-client ends when its stdin closes) and writes
// the state file the commands read: the engine's process, its port and token.

import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { dataDir } from "./config.js";
import type { ToolOutcome } from "./mcp-client.js";

/** The file the keeper states the local engine in. */
export const localEngineStatePath = () => join(dataDir(), "local-engine.json");

/** The log the local engine writes its output to. */
export const localEngineLogPath = () => join(dataDir(), "local-engine.log");

/** The id the local engine is reached by: the client its calls run as (`user`, `agent` and `default` are reserved). */
export const LOCAL_CLIENT_ID = "local";

/** What the keeper states about the engine it holds. */
export type LocalEngine = {
  name: string;
  pid: number;
  keeper: number;
  port: number;
  token: string;
  softwareRendering: boolean;
  log: string;
  startedAt: string;
};

/** What the keeper states when the engine ended before it served. */
type Ended = { name: string; exited: number | string; log: string };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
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
  return alive(state.pid) ? state : undefined;
}

/** The last lines of the local engine's log. */
async function logTail(path: string, lines = 15): Promise<string> {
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
  /** How long to wait for the engine to serve; its first boot downloads the built-in library. */
  waitMs?: number;
};

/** Start the installed engine offline as a local sub-client and wait until it serves. */
export async function startLocalEngine(
  options: LocalStartOptions,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<LocalEngine> {
  const running = runningLocalEngine();
  if (running) throw new Error(`A local engine already runs ("${running.name}"); zero close stops it.`);
  await mkdir(dataDir(), { recursive: true });
  rmSync(localEngineStatePath(), { force: true });
  const args = [
    "--subclient",
    "--offline",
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
      ZERO_LOCAL_ENGINE: JSON.stringify({
        name: options.name,
        binary: options.binary,
        args,
        state: localEngineStatePath(),
        log: localEngineLogPath(),
        softwareRendering: options.softwareRendering,
      }),
    },
  });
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
    if (Date.now() > deadline)
      throw new Error(
        `The local engine did not serve within ${Math.round((options.waitMs ?? 600_000) / 1000)} s. Its log ends:\n${await logTail(localEngineLogPath())}`,
      );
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
  if (!engine) return undefined;
  // The keeper closes the engine's stdin, which ends a sub-client, then exits.
  for (const pid of [engine.keeper, engine.pid]) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* Already gone. */
    }
    const until = Date.now() + 15_000;
    while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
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

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const id = this.nextId++;
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${this.engine.port}/engine/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.engine.token}`,
          "x-zero-client": LOCAL_CLIENT_ID,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      });
    } catch (error) {
      throw new Error(
        `The local engine (port ${this.engine.port}) did not answer: ${(error as Error).message}. zero engines shows whether it runs; its log is ${this.engine.log}`,
      );
    }
    const body = (await response.json()) as {
      error?: { message?: string };
      result?: { content?: unknown[]; isError?: boolean; _meta?: { zeroContent?: unknown } };
    };
    if (!response.ok || body.error)
      return { text: body.error?.message ?? `HTTP ${response.status}`, isError: true };
    return localOutcome(body.result ?? {});
  }

  async close(): Promise<void> {}
}

/** Whether the keeper's file sits beside this module, as a build ships it. */
export const keeperShipped = () =>
  existsSync(join(dirname(fileURLToPath(import.meta.url)), "local-engine-keeper.js"));
