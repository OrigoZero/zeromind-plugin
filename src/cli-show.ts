// The commands that let an agent with no screen play, watch and check the
// game it makes: `zero play` and `zero edit` switch the engine between the
// running game and authoring, `zero input` presses keys and the pointer in
// it, `zero record` films it to an MP4, `zero logs` reads what it logged and
// `zero status` says where it stands. Each reaches the engine the other
// first-run commands reach: the local engine while one runs, else this
// context's engine in ZeroMind.

import { writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { ToolOutcome } from "./mcp-client.js";
import { callAndWait, executeAndWait } from "./engine-execution.js";
import { engineClient, outcomeData, useTool, type EngineClient } from "./cli-first-run.js";
import {
  LocalEngineClient,
  localEngineLogPath,
  logTail,
  type LocalEngine,
} from "./local-engine.js";

/** The commands this module runs. */
export const SHOW_COMMANDS = ["play", "edit", "input", "record", "logs", "status"] as const;
export type ShowCommand = (typeof SHOW_COMMANDS)[number];

/**
 * The size, in megabytes (10^6 bytes), a clip from `zero record` is held
 * under unless `--max-mb` states another: under Discord's 10 MB upload, and
 * so under WhatsApp's 16 MB video, a ChatGPT attachment's 20 MB, Telegram,
 * X and iMessage.
 */
export const CHAT_CLIP_MB = 8;

export const SHOW_HELP = `zero play                                 run the game: the simulation, its scripts and physics tick, and input reaches it
zero edit                                 stop the game and go back to authoring
zero input key <key> [--seconds <s>]      press a key, or hold it (KeyW, Space, ArrowUp, Enter, a letter or digit)
zero input click [<x> <y>] [--right|--middle] [--seconds <s>]
                                          click, at a point given as fractions of the picture (0.5 0.5 is the centre)
zero input move <x> <y>                   move the pointer to a point, as fractions of the picture
zero input scroll <notches>               turn the mouse wheel; positive scrolls down
zero input action <control> [<value>] [--seconds <s>]
                                          drive a control the game reads by name: jump, or move 0,1 (x,y) to walk forward
zero input controls                       list the controls the game reads and their kinds
zero input touch <x> <y> [--seconds <s>]  tap the screen with a finger, at a point as fractions of the picture
zero input button <name> [--seconds <s>]  tap an on-screen touch button by its id, its control's name or its label
zero input touch-controls                 list the on-screen touch controls the game shows: buttons, stick, look area
zero record [-o <clip.mp4>] [--seconds <n>] [--fps <n>] [--width <px> --height <px>] [--no-audio] [--max-mb <n>]
                                          film the game to an MP4 (5 s when not given, at most 60) and print its path;
                                          the file is held under ${CHAT_CLIP_MB} MB, a size chats take (WhatsApp, Discord, X,
                                          Telegram, a ChatGPT attachment); --max-mb states another bound
zero logs [-n <lines>] [--level error|warn|info|debug] [--grep <text>]
                                          the engine's newest log lines; with no engine answering, its process log
zero status [--json]                      the engine, its world, play or edit, its frame rate, and this machine's link
`;

type Client = Pick<EngineClient, "callTool">;

function required(args: string[], index: number, flag: string): string {
  const value = args[index];
  if (value === undefined || (value.startsWith("--") && !/^--?\d/.test(value)))
    throw new Error(`${flag} requires a value`);
  return value;
}

function seconds(value: string, flag: string, most: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > most)
    throw new Error(`${flag} takes a number of seconds above 0 and at most ${most}`);
  return n;
}

function fraction(value: string, what: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1)
    throw new Error(
      `${what} is a fraction of the picture from 0 to 1 (0.5 is the middle); got ${value}`,
    );
  return n;
}

// ── zero input ─────────────────────────────────────────────────────────────

export type InputRequest =
  | { kind: "key"; key: string; seconds?: number }
  | {
      kind: "click";
      button: "left" | "right" | "middle";
      at?: { x: number; y: number };
      seconds?: number;
    }
  | { kind: "move"; at: { x: number; y: number } }
  | { kind: "scroll"; notches: number }
  | { kind: "action"; control: string; value?: unknown; seconds?: number }
  | { kind: "controls" }
  | { kind: "touch"; at: { x: number; y: number }; seconds?: number }
  | { kind: "button"; name: string; seconds?: number }
  | { kind: "touch-controls" };

const INPUT_USAGE =
  "Usage: zero input key <key> | click [<x> <y>] | move <x> <y> | scroll <notches> | action <control> [<value>] | controls | touch <x> <y> | button <name> | touch-controls";

/** A control's value as typed: true/false, a number, or x,y for a 2-D control. */
export function controlValue(text: string): unknown {
  if (text === "true") return true;
  if (text === "false") return false;
  const pair = text.split(",");
  if (pair.length === 2 && pair.every((p) => p.trim() !== "" && Number.isFinite(Number(p))))
    return pair.map(Number);
  if (text.trim() !== "" && Number.isFinite(Number(text))) return Number(text);
  throw new Error(
    `A control's value is true, false, a number, or x,y for a 2-D control; got ${text}`,
  );
}

export function parseInput(args: string[]): InputRequest {
  const [verb, ...rest] = args;
  const flags = {
    seconds: undefined as number | undefined,
    button: "left" as "left" | "right" | "middle",
  };
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--seconds") flags.seconds = seconds(required(rest, ++i, a), a, 60);
    else if (a === "--right") flags.button = "right";
    else if (a === "--middle") flags.button = "middle";
    else if (/^--[a-z]/.test(a)) throw new Error(`Unexpected argument: ${a}\n${INPUT_USAGE}`);
    else positional.push(a);
  }
  const point = (from: number) => ({
    x: fraction(positional[from], "x"),
    y: fraction(positional[from + 1], "y"),
  });
  const takes = (count: number) => {
    if (positional.length > count)
      throw new Error(`Unexpected argument: ${positional[count]}\n${INPUT_USAGE}`);
  };
  switch (verb) {
    case "key":
      if (!positional[0])
        throw new Error(
          "zero input key names a key: KeyW, Space, ArrowUp, Enter, a letter or a digit",
        );
      takes(1);
      return {
        kind: "key",
        key: positional[0],
        ...(flags.seconds ? { seconds: flags.seconds } : {}),
      };
    case "click":
      if (positional.length !== 0 && positional.length !== 2)
        throw new Error("zero input click takes no point (where the pointer is) or x y");
      return {
        kind: "click",
        button: flags.button,
        ...(positional.length === 2 ? { at: point(0) } : {}),
        ...(flags.seconds ? { seconds: flags.seconds } : {}),
      };
    case "move":
      if (positional.length !== 2)
        throw new Error("zero input move takes x y, as fractions of the picture");
      return { kind: "move", at: point(0) };
    case "scroll": {
      takes(1);
      const notches = Number(positional[0]);
      if (!positional[0] || !Number.isFinite(notches) || notches === 0)
        throw new Error("zero input scroll takes how many notches to turn: positive scrolls down");
      return { kind: "scroll", notches };
    }
    case "action":
      if (!positional[0])
        throw new Error("zero input action names a control; zero input controls lists them");
      takes(2);
      return {
        kind: "action",
        control: positional[0],
        ...(positional[1] !== undefined ? { value: controlValue(positional[1]) } : {}),
        ...(flags.seconds ? { seconds: flags.seconds } : {}),
      };
    case "controls":
      takes(0);
      return { kind: "controls" };
    case "touch":
      if (positional.length !== 2)
        throw new Error("zero input touch takes x y, as fractions of the picture (0.5 0.5 is the centre)");
      return {
        kind: "touch",
        at: point(0),
        ...(flags.seconds ? { seconds: flags.seconds } : {}),
      };
    case "button":
      if (!positional[0])
        throw new Error(
          "zero input button names an on-screen touch button; zero input touch-controls lists them",
        );
      takes(1);
      return {
        kind: "button",
        name: positional[0],
        ...(flags.seconds ? { seconds: flags.seconds } : {}),
      };
    case "touch-controls":
      takes(0);
      return { kind: "touch-controls" };
    default:
      throw new Error(verb ? `zero input has no ${verb}\n${INPUT_USAGE}` : INPUT_USAGE);
  }
}

/** The picture's size in pixels, the space the engine's simulated pointer reads. */
async function pictureSize(client: Client): Promise<{ width: number; height: number }> {
  const size = (await useTool(client, "viewport", "size")) as { width?: number; height?: number };
  if (!size || typeof size.width !== "number" || typeof size.height !== "number")
    throw new Error(`The engine answered no picture size: ${JSON.stringify(size)}`);
  return { width: size.width, height: size.height };
}

/** Send one input request through the engine's `inputSim` toolbox and answer what it reported. */
export async function sendInput(client: Client, request: InputRequest): Promise<unknown> {
  const pixels = async (at: { x: number; y: number }) => {
    const size = await pictureSize(client);
    return [Math.round(at.x * size.width), Math.round(at.y * size.height)];
  };
  switch (request.kind) {
    case "key":
      return useTool(client, "inputSim", "key", [request.key, request.seconds ?? null]);
    case "click": {
      const [x, y] = request.at ? await pixels(request.at) : [null, null];
      return useTool(client, "inputSim", "click", [request.button, x, y, request.seconds ?? null]);
    }
    case "move":
      return useTool(client, "inputSim", "mouseMove", await pixels(request.at));
    case "scroll":
      return useTool(client, "inputSim", "scroll", [request.notches]);
    case "action":
      return useTool(client, "inputSim", "action", [
        request.control,
        request.value ?? null,
        request.seconds ?? null,
      ]);
    case "controls":
      return useTool(client, "inputSim", "bindings");
    case "touch":
      return useTool(client, "inputSim", "touch", [
        ...(await pixels(request.at)),
        request.seconds ?? null,
      ]);
    case "button":
      return useTool(client, "inputSim", "tapButton", [request.name, request.seconds ?? null]);
    case "touch-controls":
      return useTool(client, "inputSim", "layout");
  }
}

// ── zero record ────────────────────────────────────────────────────────────

export type RecordOptions = {
  output?: string;
  seconds: number;
  fps?: number;
  width?: number;
  height?: number;
  audio: boolean;
  /** The bound the file is held under, in bytes. */
  maxBytes: number;
};

export function parseRecord(args: string[]): RecordOptions {
  const options: RecordOptions = { seconds: 5, audio: true, maxBytes: CHAT_CLIP_MB * 1_000_000 };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-o" || a === "--output") options.output = required(args, ++i, a);
    else if (a === "--seconds") options.seconds = seconds(required(args, ++i, a), a, 60);
    else if (a === "--no-audio") options.audio = false;
    else if (a === "--max-mb") {
      const mb = Number(required(args, ++i, a));
      if (!Number.isFinite(mb) || mb < 0.1 || mb > 500)
        throw new Error("--max-mb takes a number of megabytes from 0.1 to 500");
      options.maxBytes = Math.round(mb * 1_000_000);
    }
    else if (a === "--fps" || a === "--width" || a === "--height") {
      const n = Number(required(args, ++i, a));
      if (!Number.isInteger(n) || n < 1) throw new Error(`${a} takes a whole number from 1`);
      if (a === "--fps") options.fps = n;
      else if (a === "--width") options.width = n;
      else options.height = n;
    } else
      throw new Error(
        `Unexpected argument: ${a}\nUsage: zero record [-o <clip.mp4>] [--seconds <n>] [--fps <n>] [--width <px> --height <px>] [--no-audio] [--max-mb <n>]`,
      );
  }
  if (options.output && extname(options.output).toLowerCase() !== ".mp4")
    throw new Error("zero record writes an MP4: name the file with .mp4");
  if ((options.width === undefined) !== (options.height === undefined))
    throw new Error("--width and --height go together");
  return options;
}

/** The arguments a `capture` call takes for `options`. */
export function recordInput(options: RecordOptions): Record<string, unknown> {
  return {
    mode: "video",
    seconds: options.seconds,
    audio: options.audio,
    maxBytes: options.maxBytes,
    ...(options.fps !== undefined ? { fps: options.fps } : {}),
    ...(options.width !== undefined ? { width: options.width, height: options.height } : {}),
  };
}

type Clip = {
  path?: string;
  seconds?: number;
  frames?: number;
  fps?: number;
  width?: number;
  height?: number;
  audio?: unknown;
  silentBecause?: unknown;
  maxBytes?: number;
  bitrate?: number;
};

/** The clip a video `capture` answered: its bytes, from the embedded file or read from the engine's files. */
export async function clipBytes(
  client: Client,
  outcome: ToolOutcome,
): Promise<{ bytes: Buffer; clip: Clip }> {
  if (outcome.isError) throw new Error(outcome.text);
  const blocks = outcome.content ?? [];
  let clip: Clip = {};
  for (const block of blocks) {
    const text =
      (block as { type?: string; text?: unknown }).type === "text"
        ? (block as { text?: unknown }).text
        : undefined;
    if (typeof text === "string") {
      try {
        const parsed = JSON.parse(text) as Clip;
        if (parsed && typeof parsed === "object" && ("frames" in parsed || "path" in parsed))
          clip = parsed;
      } catch {
        /* Not the clip's record. */
      }
    }
  }
  const structured = outcome.structuredContent as Record<string, unknown> | undefined;
  if (
    structured &&
    typeof structured === "object" &&
    ("frames" in structured || "path" in structured)
  )
    clip = { ...(structured as Clip), ...clip };
  for (const block of blocks) {
    const resource = (block as { type?: string; resource?: { blob?: unknown; mimeType?: unknown } })
      .resource;
    if ((block as { type?: string }).type === "resource" && typeof resource?.blob === "string")
      return { bytes: Buffer.from(resource.blob, "base64"), clip };
  }
  if (structured && typeof structured.data === "string")
    return { bytes: Buffer.from(structured.data, "base64"), clip };
  if (!clip.path) throw new Error(`The engine answered no clip: ${outcome.text.slice(0, 500)}`);
  return { bytes: await vfsBytes(client, clip.path), clip };
}

/** A file in the engine's VFS, read a window at a time through `vfs_fetch`. */
async function vfsBytes(client: Client, path: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const page = outcomeData(await client.callTool("vfs_fetch", { path, offset })) as {
      data?: string;
      next_offset?: number;
      nextOffset?: number;
      eof?: boolean;
      size?: number;
    };
    if (typeof page?.data !== "string") throw new Error(`Could not read ${path} from the engine`);
    const bytes = Buffer.from(page.data, "base64");
    parts.push(bytes);
    offset += bytes.length;
    const next = page.next_offset ?? page.nextOffset;
    if (page.eof || bytes.length === 0 || (typeof page.size === "number" && offset >= page.size))
      break;
    if (typeof next === "number") offset = next;
  }
  return Buffer.concat(parts);
}

/** Film the engine for `options.seconds` and write the MP4; answers where and what. */
export async function recordClip(
  client: Client,
  options: RecordOptions,
  now = new Date(),
): Promise<{ path: string; bytes: number; clip: Clip }> {
  const input = recordInput(options);
  let outcome = await client.callTool("capture", input);
  // An engine from before clips held to a size refuses the argument: it
  // films at its own rate, and the bound is checked on what it answers.
  if (outcome.isError && /'maxBytes' is not an argument/.test(outcome.text)) {
    const { maxBytes: _bound, ...unbounded } = input;
    outcome = await client.callTool("capture", unbounded);
  }
  const { bytes, clip } = await clipBytes(client, outcome);
  // An engine that holds a clip to a size states the bound it held; one
  // that answers a clip without it filmed at its own rate.
  if (bytes.length > options.maxBytes)
    throw new Error(
      `The engine filmed ${megabytes(bytes.length)} MB, over the ${megabytes(options.maxBytes)} MB a chat takes, ${
        clip.maxBytes === undefined
          ? "because it holds no clip to a size: zero update installs an engine that does"
          : "and kept nothing smaller"
      }. Record fewer seconds (--seconds) or a smaller picture (--width --height).`,
    );
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  const path = resolve(options.output ?? `clip-${stamp}.mp4`);
  writeFileSync(path, bytes);
  return { path, bytes: bytes.length, clip };
}

/** Bytes as megabytes (10^6): to one decimal place, two under a megabyte. */
export function megabytes(bytes: number): string {
  return (bytes / 1_000_000).toFixed(bytes < 1_000_000 ? 2 : 1);
}

// ── zero logs ──────────────────────────────────────────────────────────────

export type LogsOptions = { lines: number; level?: string; grep?: string };

const LEVELS = ["error", "warn", "info", "debug", "trace"];

export function parseLogs(args: string[]): LogsOptions {
  const options: LogsOptions = { lines: 50 };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-n" || a === "--lines") {
      const n = Number(required(args, ++i, a));
      if (!Number.isInteger(n) || n < 1 || n > 1000)
        throw new Error(`${a} takes a whole number from 1 to 1000`);
      options.lines = n;
    } else if (a === "--level") {
      const level = required(args, ++i, a);
      if (!LEVELS.includes(level)) throw new Error(`--level is one of ${LEVELS.join(", ")}`);
      options.level = level;
    } else if (a === "--grep") options.grep = required(args, ++i, a);
    else
      throw new Error(
        `Unexpected argument: ${a}\nUsage: zero logs [-n <lines>] [--level error|warn|info|debug] [--grep <text>]`,
      );
  }
  return options;
}

/** The query `/engine/logs` takes for `options`: the newest lines. */
export function logsQuery(options: LogsOptions): string {
  const query = new URLSearchParams({ limit: String(options.lines), order: "desc" });
  if (options.level) query.set("level", options.level);
  if (options.grep) query.set("contains", options.grep);
  return query.toString();
}

type LogEntry = {
  level?: unknown;
  type?: unknown;
  message?: unknown;
  text?: unknown;
  seq?: unknown;
};

/** Log entries as lines, oldest first so the last line is the newest. */
export function logLines(entries: LogEntry[], newestFirst: boolean): string {
  const ordered = newestFirst ? [...entries].reverse() : entries;
  return ordered
    .map((e) => {
      const level = String(e.level ?? "").toUpperCase();
      const type = e.type ? ` [${String(e.type)}]` : "";
      return `[${level}]${type} ${String(e.message ?? e.text ?? JSON.stringify(e))}`;
    })
    .join("\n");
}

/** The engine's log lines: its live log on a local engine, else its `logs.tail`. */
export async function readLogs(
  client: Client,
  local: LocalEngine | undefined,
  options: LogsOptions,
): Promise<string> {
  if (local) {
    const answer = await new LocalEngineClient(local).route(`/engine/logs?${logsQuery(options)}`);
    if (answer && answer.status === 200) {
      const page = JSON.parse(answer.text) as { entries?: LogEntry[] };
      const entries = Array.isArray(page.entries) ? page.entries : [];
      return entries.length > 0 ? logLines(entries, true) : "(no lines)";
    }
    // An engine that does not answer leaves its process log, which holds what
    // it wrote before it stopped.
    const tail = await logTail(local.log ?? localEngineLogPath(local.id), options.lines);
    return `(the engine did not answer; the last lines of its process log ${local.log}:)\n${tail}`;
  }
  const page = (await useTool(client, "logs", "tail", [
    {
      limit: options.lines,
      ...(options.level ? { level: options.level } : {}),
      ...(options.grep ? { contains: options.grep } : {}),
    },
  ])) as { entries?: LogEntry[] };
  const entries = Array.isArray(page?.entries) ? page.entries : [];
  return entries.length > 0 ? logLines(entries, false) : "(no lines)";
}

// ── zero status ────────────────────────────────────────────────────────────

/** What `zero status` reads from the engine as it runs. */
const STATUS_LUAU = `local activity = renderer.activity()
local picture = renderer.pictureSize()
return {
  mode = engine.mode,
  paused = engine.paused,
  fps = activity.fps,
  drawnFps = activity.drawnFps,
  width = picture.width,
  height = picture.height,
}`;

export type EngineStatus = {
  engine: Record<string, unknown>;
  world?: Record<string, unknown>;
  mode?: string;
  paused?: boolean;
  fps?: number;
  drawnFps?: number;
  picture?: { width: number; height: number };
  frameLoop?: Record<string, unknown>;
  renderer?: Record<string, unknown>;
  note?: string;
};

/** The engine's state, read from its status route (on a local engine) and from the running engine. */
export async function engineStatus(
  client: Client,
  local: LocalEngine | undefined,
): Promise<EngineStatus> {
  const status: EngineStatus = {
    engine: local
      ? {
          where: "this computer",
          name: local.name,
          pid: local.pid,
          port: local.port,
          rendering: local.softwareRendering ? "cpu" : "gpu",
          log: local.log,
          startedAt: local.startedAt,
        }
      : { where: "ZeroMind (this context's engine)" },
  };
  if (local) {
    const answer = await new LocalEngineClient(local).route("/engine/status");
    if (!answer || answer.status !== 200) {
      status.note = `The engine process ${local.pid} runs and its port does not answer; zero logs shows its process log.`;
      return status;
    }
    const body = JSON.parse(answer.text) as Record<string, unknown>;
    status.frameLoop = body.frame_loop as Record<string, unknown> | undefined;
    status.renderer = body.renderer as Record<string, unknown> | undefined;
    const binding = body.world_binding as Record<string, unknown> | undefined;
    status.world = {
      ...(local.world ? { guid: local.world } : { local: true }),
      ...(binding ? { state: binding.state } : {}),
    };
    if (status.frameLoop && status.frameLoop.advancing === false) {
      status.note = `The engine's frame loop is not advancing (${String(status.frameLoop.stopped_reason ?? status.frameLoop.last_system ?? "stalled")}); calls wait for it. zero logs shows what it logged.`;
      return status;
    }
  }
  const answer = outcomeData(await executeAndWait(client, STATUS_LUAU)) as {
    result?: Record<string, unknown>;
    error?: unknown;
    state?: { world?: Record<string, unknown> };
  };
  if (answer?.error)
    throw new Error(typeof answer.error === "string" ? answer.error : JSON.stringify(answer.error));
  const read = answer?.result ?? {};
  if (typeof read.mode === "string") status.mode = read.mode;
  if (typeof read.paused === "boolean") status.paused = read.paused;
  if (typeof read.fps === "number") status.fps = Math.round(read.fps * 10) / 10;
  if (typeof read.drawnFps === "number") status.drawnFps = Math.round(read.drawnFps * 10) / 10;
  if (typeof read.width === "number" && typeof read.height === "number")
    status.picture = { width: read.width, height: read.height };
  const world = answer?.state?.world;
  if (world && typeof world === "object") {
    status.world = {
      ...(status.world ?? {}),
      ...Object.fromEntries(Object.entries(world).filter(([, v]) => v !== null && v !== undefined)),
    };
  }
  return status;
}

/** `status` as the lines `zero status` prints. */
export function statusLines(status: EngineStatus): string[] {
  const lines: string[] = [];
  const engine = status.engine;
  lines.push(
    engine.where === "this computer"
      ? `engine:   local "${String(engine.name)}" (process ${String(engine.pid)}, port ${String(engine.port)}, ${engine.rendering === "cpu" ? "CPU" : "GPU"} rendering)`
      : `engine:   ${String(engine.where)}`,
  );
  if (status.world) {
    const w = status.world;
    const name = typeof w.title === "string" ? `"${w.title}" ` : "";
    lines.push(
      `world:    ${w.guid ? `${name}${String(w.guid)}` : "on this computer only (not in ZeroMind)"}${w.state ? ` [${String(w.state)}]` : ""}`,
    );
  }
  if (status.mode)
    lines.push(
      `mode:     ${status.mode}${status.mode === "play" ? (status.paused ? " (paused)" : " (running)") : ""}`,
    );
  if (status.fps !== undefined)
    lines.push(
      `frames:   ${status.fps} per second, ${status.drawnFps ?? 0} drawn${status.drawnFps === 0 ? " (nothing changes on screen, so none are drawn)" : ""}`,
    );
  if (status.picture) lines.push(`picture:  ${status.picture.width}x${status.picture.height}`);
  if (status.renderer?.state && status.renderer.state !== "running")
    lines.push(
      `renderer: ${String(status.renderer.state)}${status.renderer.reason ? ` (${String(status.renderer.reason)})` : ""}`,
    );
  if (engine.log) lines.push(`log:      ${String(engine.log)}`);
  if (status.note) lines.push(status.note);
  return lines;
}

/** This machine's link line, as `zeromind status` states it. */
async function linkLine(): Promise<string> {
  const { linkStatusLine } = await import("./cli-link.js");
  return `link:     ${linkStatusLine()}`;
}

/** What `zero play` and `zero edit` print of the engine's answer: where it now stands and what failed. */
export function runState(answer: unknown): unknown {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return answer;
  const row = answer as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const key of ["mode", "paused", "scriptErrors", "error", "note", "refused"])
    if (
      row[key] !== undefined &&
      !(Array.isArray(row[key]) && (row[key] as unknown[]).length === 0)
    )
      kept[key] = row[key];
  return Object.keys(kept).length > 0 ? kept : answer;
}

// ── dispatch ───────────────────────────────────────────────────────────────

/** Run one of {@link SHOW_COMMANDS} with `args` after the command name. */
export async function runShowCommand(
  command: ShowCommand,
  args: string[],
  context: string | undefined,
): Promise<void> {
  const out = (s: string) => {
    process.stdout.write(s);
  };
  const log = (line: string) => {
    process.stderr.write(line + "\n");
  };
  if (args.includes("--help") || args.includes("-h")) {
    out(SHOW_HELP);
    return;
  }
  // Arguments are checked before an engine is asked anything.
  const input = command === "input" ? parseInput(args) : undefined;
  const record = command === "record" ? parseRecord(args) : undefined;
  const logs = command === "logs" ? parseLogs(args) : undefined;
  const json = command === "status" && args.includes("--json");
  if ((command === "play" || command === "edit") && args.length > 0)
    throw new Error(`Unexpected argument: ${args[0]}\nUsage: zero ${command}`);
  if (command === "status" && args.some((a) => a !== "--json"))
    throw new Error(
      `Unexpected argument: ${args.find((a) => a !== "--json")}\nUsage: zero status [--json]`,
    );

  let resolved: { client: EngineClient; local?: LocalEngine };
  try {
    resolved = await engineClient(context, log);
  } catch (error) {
    // `zero status` answers with no engine too: that is part of where things stand.
    if (command !== "status") throw error;
    const line = await linkLine();
    if (json)
      out(
        JSON.stringify(
          { engine: null, why: (error as Error).message, link: line.replace(/^link:\s+/, "") },
          null,
          2,
        ) + "\n",
      );
    else out(`engine:   none (${(error as Error).message})\n${line}\n`);
    return;
  }
  const { client, local } = resolved;
  try {
    if (command === "play" || command === "edit") {
      // A rebuild that runs past the inline window answers with a handle; the
      // command ends once the engine is in the mode, so the next one meets it there.
      const answer = outcomeData(await callAndWait(client, command, {}));
      out(JSON.stringify(runState(answer), null, 2) + "\n");
      if (command === "play")
        log(
          "The game runs: zero input sends it keys and clicks, zero record films it, zero capture shows it, zero edit stops it.",
        );
    } else if (input) {
      const answer = await sendInput(client, input);
      out(JSON.stringify(answer ?? { sent: true }, null, 2) + "\n");
    } else if (record) {
      log(`Recording ${record.seconds} s...`);
      const saved = await recordClip(client, record);
      out(saved.path + "\n");
      const c = saved.clip;
      const fps = typeof c.fps === "number" ? Math.round(c.fps * 10) / 10 : undefined;
      log(
        `Saved video/mp4, ${megabytes(saved.bytes)} MB (under ${megabytes(record.maxBytes)} MB, a size chats take)${c.frames ? `, ${c.frames} frames` : ""}${c.width ? ` at ${c.width}x${c.height}` : ""}${fps ? `, ${fps} fps` : ""}. Attach the clip to your reply so the person you work for can watch it; zero publish --clip ${saved.path} shows it on the play page to a browser that cannot run the game.`,
      );
    } else if (logs) {
      out((await readLogs(client, local, logs)) + "\n");
    } else if (command === "status") {
      let status: EngineStatus;
      try {
        status = await engineStatus(client, local);
      } catch (error) {
        status = {
          engine: local
            ? { where: "this computer", name: local.name, pid: local.pid, log: local.log }
            : { where: "ZeroMind (this context's engine)" },
          note: `The engine did not answer: ${(error as Error).message}`,
        };
      }
      const line = await linkLine();
      if (json)
        out(JSON.stringify({ ...status, link: line.replace(/^link:\s+/, "") }, null, 2) + "\n");
      else out([...statusLines(status), line].join("\n") + "\n");
    }
  } finally {
    await client.close();
  }
}
