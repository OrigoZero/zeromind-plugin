import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolOutcome } from "../src/mcp-client.js";
import {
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
import { describeScreen, luauValue, parseCapture, toolValue, useTool } from "../src/cli-first-run.js";

/** What the CLI hands `tools.use` in the Luau it sends, each argument as it is written there. */
const used = (code: unknown) =>
  /tools\.use, ([\s\S]*?)\)\)\n/.exec(String(code))?.[1].replace(/\[=\[\n([\s\S]*?)\]=\]/g, "'$1'");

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
    const calls: Array<[string, string | undefined]> = [];
    const client = {
      callTool: async (name: string, args: Record<string, unknown>) => {
        const call = used(args.code);
        calls.push([name, call]);
        if (call === "'viewport', 'size'")
          return ok({ result: { ok: true, tool: "viewport.size", value: { width: 1280, height: 720 } } });
        return ok({ result: { ok: true, tool: "inputSim" } });
      },
    };
    const sent = async (request: Parameters<typeof sendInput>[1]) => {
      await sendInput(client, request);
      return calls.at(-1);
    };
    expect(await sent({ kind: "click", button: "left", at: { x: 0.5, y: 0.25 } })).toEqual([
      "execute",
      "'inputSim', 'click', 'left', 640, 180, nil",
    ]);
    expect((await sent({ kind: "key", key: "Space", seconds: 1 }))?.[1]).toBe("'inputSim', 'key', 'Space', 1");
    expect((await sent({ kind: "touch", at: { x: 0.25, y: 0.5 } }))?.[1]).toBe("'inputSim', 'touch', 320, 360, nil");
    expect((await sent({ kind: "button", name: "jump", seconds: 0.2 }))?.[1]).toBe(
      "'inputSim', 'tapButton', 'jump', 0.2",
    );
    expect((await sent({ kind: "touch-controls" }))?.[1]).toBe("'inputSim', 'layout'");
    expect((await sent({ kind: "action", control: "move", value: [0, 1] }))?.[1]).toBe(
      "'inputSim', 'action', 'move', { 0, 1 }, nil",
    );
  });

  it("writes any value as Luau, and follows a tool past the engine's inline window", async () => {
    expect(luauValue({ limit: 4, grep: undefined, contains: 'a "]=]" \\n' })).toBe(
      '{ [ [=[\nlimit]=] ] = 4, [ [=[\ncontains]=] ] = [==[\na "]=]" \\n]==] }',
    );
    const calls: string[] = [];
    const slow = {
      callTool: async (name: string) => {
        calls.push(name);
        return name === "execute"
          ? ok({ status: "running", taskId: 7 })
          : ok({ status: "completed", result: { ok: true, tool: "inputSim.key", value: 3 } });
      },
    };
    expect(await useTool(slow, "inputSim", "key", ["KeyW", 25])).toBe(3);
    expect(calls).toEqual(["execute", "wait"]);
  });

  it("says what the engine refused", async () => {
    const client = {
      callTool: async () =>
        ok({ result: { ok: false, tool: "inputSim.action", error: "no live input map declares a control named 'jump'." } }),
    };
    await expect(sendInput(client, { kind: "action", control: "jump" })).rejects.toThrow(
      "named 'jump'",
    );
  });
});

describe("zero record", () => {
  it("reads its options and what it asks the engine to film", () => {
    expect(parseRecord([])).toEqual({ seconds: 5, audio: true, maxBytes: 8_000_000 });
    const options = parseRecord(["-o", "clip.mp4", "--seconds", "3", "--fps", "24", "--no-audio"]);
    expect(recordInput(options)).toEqual({ seconds: 3, audio: false, fps: 24, maxBytes: 8_000_000 });
    expect(parseRecord(["--max-mb", "15.5"]).maxBytes).toBe(15_500_000);
    expect(() => parseRecord(["--max-mb", "0"])).toThrow("0.1 to 500");
    expect(() => parseRecord(["-o", "clip.gif"])).toThrow(".mp4");
    expect(() => parseRecord(["--seconds", "61"])).toThrow("at most 60");
    expect(() => parseRecord(["--width", "640"])).toThrow("go together");
  });

  /** An engine that films to `path`, whose files hold `film`. */
  const engine = (film: Buffer, path = "/zero/source/tmp/x.mp4") => {
    const codes: string[] = [];
    return {
      codes,
      callTool: async (_name: string, args: Record<string, unknown>) => {
        const code = String(args.code);
        codes.push(code);
        const window = /string\.sub\(bytes, (\d+), (\d+)\)/.exec(code);
        return window
          ? ok({
              result: {
                size: film.length,
                data: film.subarray(Number(window[1]) - 1, Number(window[2])).toString("base64"),
              },
            })
          : ok({ result: { ok: true, tool: "capture.video", value: { path, frames: 61, width: 1024 } } });
      },
    };
  };

  it("films without the clip's bytes in the answer, then brings the file here in parts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zero-record-"));
    try {
      const film = Buffer.alloc(5 * 1024 * 1024, "0123456789abcdef-");
      const filming = engine(film);
      const output = join(dir, "clip.mp4");
      const saved = await recordClip(filming, parseRecord(["-o", output, "--max-mb", "15.5"]));
      expect(saved).toMatchObject({ path: output, bytes: film.length, clip: { frames: 61, width: 1024 } });
      expect(readFileSync(output).equals(film)).toBe(true);
      expect(filming.codes).toHaveLength(3);
      expect(used(filming.codes[0])).toContain("[ 'maxBytes' ] = 15500000");
      expect(filming.codes[0]).toContain("answer[2][ [=[\ndata]=] ] = nil");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says where a clip is that is filmed and cannot be brought here", async () => {
    const output = join(tmpdir(), `zero-record-lost-${process.pid}.mp4`);
    const filmed = engine(Buffer.alloc(0));
    await expect(recordClip(filmed, parseRecord(["-o", output]))).rejects.toThrow(
      "The clip is filmed and was not brought here: the file is empty. It is in the engine's files at /zero/source/tmp/x.mp4",
    );
    expect(existsSync(output)).toBe(false);
  });

  it("says why nothing was filmed, and names the update when the engine holds no clip to a size", async () => {
    const refusing = (error: string) => ({
      callTool: async () => ok({ result: { ok: false, tool: "capture.video", error } }),
    });
    await expect(recordClip(refusing("no camera draws"), parseRecord([]))).rejects.toThrow("no camera draws");
    await expect(
      recordClip(refusing("capture.video: argument #1 'opts': no field 'maxBytes'"), parseRecord([])),
    ).rejects.toThrow("zero update installs an engine that does");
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
        calls.push([name, used(args.code)]);
        return ok({
          result: {
            ok: true,
            tool: "viewport.describe",
            value: { text: "Play mode, a 640x360 picture.", onScreen: 1 },
          },
        });
      },
    };
    const described = await describeScreen(client);
    expect(described.text).toBe("Play mode, a 640x360 picture.");
    expect(calls).toEqual([["execute", "'viewport', 'describe'"]]);
  });

  it("says how to get a describing engine when this one has none", async () => {
    const client = {
      callTool: async () =>
        ok({
          result: {
            ok: false,
            tool: "viewport.describe",
            error: "tools.use: toolbox 'viewport' has no tool 'describe'. Available: labels, setSize, size.",
          },
        }),
    };
    await expect(describeScreen(client)).rejects.toThrow("zero engine install updates it");
  });

  it("unwraps a tool's value from its envelope and from an execute's answer", () => {
    expect(toolValue(ok({ ok: true, tool: "t", value: { a: 1 } }))).toEqual({ a: 1 });
    expect(toolValue(ok({ result: { a: 2 } }))).toEqual({ a: 2 });
    expect(() => toolValue(ok({ error: "nope" }))).toThrow("nope");
  });
});
