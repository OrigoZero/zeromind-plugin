import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolOutcome } from "../src/mcp-client.js";
import {
  clipBytes,
  controlValue,
  logLines,
  logsQuery,
  parseInput,
  parseLogs,
  parseRecord,
  recordClip,
  recordInput,
  runState,
  sendInput,
  statusLines,
} from "../src/cli-show.js";
import { describeScreen, parseCapture, toolValue } from "../src/cli-first-run.js";

const ok = (value: unknown, content?: unknown[]): ToolOutcome => ({
  text: JSON.stringify(value),
  isError: false,
  structuredContent: value,
  ...(content ? { content } : {}),
});

describe("zero input", () => {
  it("reads each kind of input and refuses what does not fit", () => {
    expect(parseInput(["key", "Space"])).toEqual({ kind: "key", key: "Space" });
    expect(parseInput(["key", "KeyW", "--seconds", "2"])).toEqual({
      kind: "key",
      key: "KeyW",
      seconds: 2,
    });
    expect(parseInput(["click"])).toEqual({ kind: "click", button: "left" });
    expect(parseInput(["click", "0.5", "0.25", "--right"])).toEqual({
      kind: "click",
      button: "right",
      at: { x: 0.5, y: 0.25 },
    });
    expect(parseInput(["move", "0", "1"])).toEqual({ kind: "move", at: { x: 0, y: 1 } });
    expect(parseInput(["scroll", "-3"])).toEqual({ kind: "scroll", notches: -3 });
    expect(parseInput(["action", "move", "0,1", "--seconds", "1.5"])).toEqual({
      kind: "action",
      control: "move",
      value: [0, 1],
      seconds: 1.5,
    });
    expect(parseInput(["controls"])).toEqual({ kind: "controls" });
    expect(parseInput(["touch", "0.25", "0.75", "--seconds", "0.5"])).toEqual({
      kind: "touch",
      at: { x: 0.25, y: 0.75 },
      seconds: 0.5,
    });
    expect(parseInput(["button", "jump"])).toEqual({ kind: "button", name: "jump" });
    expect(parseInput(["touch-controls"])).toEqual({ kind: "touch-controls" });
    expect(() => parseInput(["touch", "0.5"])).toThrow("x y");
    expect(() => parseInput(["button"])).toThrow("touch-controls lists them");
    expect(() => parseInput([])).toThrow("Usage: zero input");
    expect(() => parseInput(["dance"])).toThrow("zero input has no dance");
    expect(() => parseInput(["key"])).toThrow("names a key");
    expect(() => parseInput(["click", "0.5"])).toThrow("x y");
    expect(() => parseInput(["click", "400", "300"])).toThrow("fraction of the picture");
    expect(() => parseInput(["key", "W", "--seconds", "0"])).toThrow("above 0");
    expect(() => parseInput(["key", "W", "--wat"])).toThrow("Unexpected argument: --wat");
  });

  it("reads a control's value as a boolean, a number or an x,y pair", () => {
    expect(controlValue("true")).toBe(true);
    expect(controlValue("false")).toBe(false);
    expect(controlValue("0.5")).toBe(0.5);
    expect(controlValue("-1,0")).toEqual([-1, 0]);
    expect(() => controlValue("left")).toThrow("x,y");
  });

  it("sends a point as the picture's pixels through inputSim", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const client = {
      callTool: async (name: string, args: Record<string, unknown>) => {
        calls.push([name, args]);
        if (args.tool === "size")
          return ok({ ok: true, tool: "viewport.size", value: { width: 1280, height: 720 } });
        return ok({ ok: true, tool: `inputSim.${String(args.tool)}` });
      },
    };
    await sendInput(client, { kind: "click", button: "left", at: { x: 0.5, y: 0.25 } });
    expect(calls.at(-1)).toEqual([
      "use_tool",
      { toolbox: "inputSim", tool: "click", args: ["left", 640, 180, null] },
    ]);
    await sendInput(client, { kind: "key", key: "Space", seconds: 1 });
    expect(calls.at(-1)).toEqual([
      "use_tool",
      { toolbox: "inputSim", tool: "key", args: ["Space", 1] },
    ]);
    await sendInput(client, { kind: "touch", at: { x: 0.25, y: 0.5 } });
    expect(calls.at(-1)).toEqual([
      "use_tool",
      { toolbox: "inputSim", tool: "touch", args: [320, 360, null] },
    ]);
    await sendInput(client, { kind: "button", name: "jump", seconds: 0.2 });
    expect(calls.at(-1)?.[1]).toEqual({ toolbox: "inputSim", tool: "tapButton", args: ["jump", 0.2] });
    await sendInput(client, { kind: "touch-controls" });
    expect(calls.at(-1)?.[1]).toEqual({ toolbox: "inputSim", tool: "layout", args: [] });
    await sendInput(client, { kind: "action", control: "move", value: [0, 1] });
    expect(calls.at(-1)?.[1]).toEqual({
      toolbox: "inputSim",
      tool: "action",
      args: ["move", [0, 1], null],
    });
  });

  it("says what the engine refused", async () => {
    const client = {
      callTool: async () =>
        ok({ error: "Zin.scheme.drive: no live input map declares a control named 'jump'." }),
    };
    await expect(sendInput(client, { kind: "action", control: "jump" })).rejects.toThrow(
      "named 'jump'",
    );
  });
});

describe("zero record", () => {
  it("reads its options and asks capture for a video", () => {
    expect(parseRecord([])).toEqual({ seconds: 5, audio: true, maxBytes: 8_000_000 });
    const options = parseRecord(["-o", "clip.mp4", "--seconds", "3", "--fps", "24", "--no-audio"]);
    expect(recordInput(options)).toEqual({ mode: "video", seconds: 3, audio: false, fps: 24, maxBytes: 8_000_000 });
    expect(parseRecord(["--max-mb", "15.5"]).maxBytes).toBe(15_500_000);
    expect(() => parseRecord(["--max-mb", "0"])).toThrow("0.1 to 500");
    expect(() => parseRecord(["-o", "clip.gif"])).toThrow(".mp4");
    expect(() => parseRecord(["--seconds", "61"])).toThrow("at most 60");
    expect(() => parseRecord(["--width", "640"])).toThrow("go together");
  });

  it("takes the clip from the file the answer embeds, with its record", async () => {
    const mp4 = Buffer.from("not really an mp4");
    const outcome: ToolOutcome = {
      text: "",
      isError: false,
      content: [
        {
          type: "resource",
          resource: {
            blob: mp4.toString("base64"),
            mimeType: "video/mp4",
            uri: "zero://vfs/x.mp4",
          },
        },
        {
          type: "text",
          text: JSON.stringify({
            frames: 61,
            fps: 30,
            width: 1024,
            height: 576,
            path: "/zero/source/tmp/x.mp4",
          }),
        },
      ],
    };
    const { bytes, clip } = await clipBytes({ callTool: async () => ok({}) }, outcome);
    expect(bytes.equals(mp4)).toBe(true);
    expect(clip).toMatchObject({ frames: 61, width: 1024 });
  });

  it("reads the clip from the engine's files when the answer only names it", async () => {
    const mp4 = Buffer.from("0123456789");
    const client = {
      callTool: async (name: string, args: Record<string, unknown>) => {
        expect(name).toBe("vfs_fetch");
        const offset = Number(args.offset);
        const part = mp4.subarray(offset, offset + 6);
        return ok({
          data: part.toString("base64"),
          size: mp4.length,
          eof: offset + part.length >= mp4.length,
        });
      },
    };
    const { bytes } = await clipBytes(client, ok({ path: "/zero/source/tmp/x.mp4", frames: 3 }));
    expect(bytes.toString()).toBe("0123456789");
  });
});

describe("zero logs and zero status", () => {
  it("asks for the newest lines and prints them oldest first", () => {
    expect(parseLogs([])).toEqual({ lines: 50 });
    const options = parseLogs(["-n", "5", "--level", "warn", "--grep", "shader"]);
    expect(logsQuery(options)).toBe("limit=5&order=desc&level=warn&contains=shader");
    expect(() => parseLogs(["--level", "loud"])).toThrow("--level is one of");
    expect(
      logLines(
        [
          { level: "ERROR", type: "SCRIPT", message: "second" },
          { level: "INFO", message: "first" },
        ],
        true,
      ),
    ).toBe("[INFO] first\n[ERROR] [SCRIPT] second");
  });

  it("states the engine, its world, the mode and the frame rate", () => {
    const lines = statusLines({
      engine: {
        where: "this computer",
        name: "mygame",
        pid: 7,
        port: 4000,
        rendering: "cpu",
        log: "/l.log",
      },
      world: { local: true, state: "session_only" },
      mode: "play",
      paused: false,
      fps: 29.9,
      drawnFps: 29.9,
      picture: { width: 640, height: 360 },
      renderer: { state: "running" },
    });
    expect(lines).toEqual([
      'engine:   local "mygame" (process 7, port 4000, CPU rendering)',
      "world:    on this computer only (not in ZeroMind) [session_only]",
      "mode:     play (running)",
      "frames:   29.9 per second, 29.9 drawn",
      "picture:  640x360",
      "log:      /l.log",
    ]);
  });

  it("keeps where play or edit left the engine and what failed", () => {
    expect(
      runState({ mode: "play", paused: false, scriptErrors: [], timings: { frames: 3 } }),
    ).toEqual({
      mode: "play",
      paused: false,
    });
    expect(runState({ mode: "play", paused: false, scriptErrors: ["boom"] })).toEqual({
      mode: "play",
      paused: false,
      scriptErrors: ["boom"],
    });
  });
});

describe("zero capture --describe", () => {
  it("reads the flag and refuses an image file beside it", () => {
    expect(parseCapture(["--describe"])).toEqual({ input: {}, describe: true, json: false });
    expect(parseCapture(["--describe", "--json"])).toMatchObject({ describe: true, json: true });
    expect(() => parseCapture(["--describe", "-o", "a.png"])).toThrow("saves no image");
    expect(() => parseCapture(["--json"])).toThrow("goes with --describe");
  });

  it("answers the description viewport.describe returned", async () => {
    const calls: unknown[] = [];
    const client = {
      callTool: async (name: string, args: Record<string, unknown>) => {
        calls.push([name, args]);
        return ok({
          ok: true,
          tool: "viewport.describe",
          value: { text: "Play mode, a 640x360 picture.", onScreen: 1 },
        });
      },
    };
    const described = await describeScreen(client);
    expect(described.text).toBe("Play mode, a 640x360 picture.");
    expect(calls).toEqual([["use_tool", { toolbox: "viewport", tool: "describe", args: [] }]]);
  });

  it("says how to get a describing engine when this one has none", async () => {
    const client = {
      callTool: async () => ({
        text: "use_tool: toolbox 'viewport' has no tool 'describe'. Available: labels, setSize, size.",
        isError: true,
      }),
    };
    await expect(describeScreen(client)).rejects.toThrow("zero engine install updates it");
  });

  it("unwraps a tool's value from use_tool's and execute's answers", () => {
    expect(toolValue(ok({ ok: true, tool: "t", value: { a: 1 } }))).toEqual({ a: 1 });
    expect(toolValue(ok({ result: { a: 2 } }))).toEqual({ a: 2 });
    expect(() => toolValue(ok({ error: "nope" }))).toThrow("nope");
  });
});

describe("zero record's size", () => {
  const answer = (bytes: number, record: Record<string, unknown>): ToolOutcome => ({
    text: "",
    isError: false,
    content: [
      { type: "resource", resource: { blob: Buffer.alloc(bytes).toString("base64"), mimeType: "video/mp4" } },
      { type: "text", text: JSON.stringify({ frames: 30, path: "/zero/source/tmp/x.mp4", ...record }) },
    ],
  });
  it("asks the engine for a clip under the bound and refuses one that comes back over it", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const over = {
      callTool: async (_name: string, args: Record<string, unknown>) => {
        asked.push(args);
        return answer(120_000, {});
      },
    };
    const options = parseRecord(["--max-mb", "0.1"]);
    await expect(recordClip(over, options)).rejects.toThrow(
      "The engine filmed 0.12 MB, over the 0.10 MB a chat takes, because it holds no clip to a size: zero update installs an engine that does",
    );
    expect(asked[0]).toMatchObject({ mode: "video", maxBytes: 100_000 });
  });
  it("films without the bound on an engine that refuses it, and keeps a clip under it", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const older = {
      callTool: async (_name: string, args: Record<string, unknown>) => {
        asked.push(args);
        if ("maxBytes" in args)
          return {
            text: "capture: 'maxBytes' is not an argument this tool takes. It takes: audio, fps, mode, seconds.",
            isError: true,
            content: [],
          } as ToolOutcome;
        return answer(50_000, {});
      },
    };
    const options = parseRecord(["--max-mb", "0.1", "-o", join(tmpdir(), `zero-record-${process.pid}.mp4`)]);
    const saved = await recordClip(older, options);
    expect(saved.bytes).toBe(50_000);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatchObject({ maxBytes: 100_000 });
    expect(asked[1]).not.toHaveProperty("maxBytes");
    expect(asked[1]).toMatchObject({ mode: "video", seconds: 5 });
  });
});
