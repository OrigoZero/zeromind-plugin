import { afterEach, beforeEach, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOCAL_CLIENT_ID,
  LocalEngineClient,
  localEngineStatePath,
  localOutcome,
  runningLocalEngine,
  stoppedLocalEngines,
  type LocalEngine,
} from "../src/local-engine.js";

/** Write `engine` as its keeper states it. */
function writeState(engine: Partial<LocalEngine> & { id: string }): void {
  mkdirSync(join(dir, "local-engines", engine.id), { recursive: true });
  writeFileSync(localEngineStatePath(engine.id), JSON.stringify(engine));
}
import { executeAndWait } from "../src/engine-execution.js";
import { saveCapture } from "../src/cli-first-run.js";

let dir: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-local-engine-"));
  process.env.ZERO_DATA_DIR = dir;
});

afterEach(() => {
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

it("reads a sub-client's answer: a value, a string, an image, or plain blocks", () => {
  expect(localOutcome({ _meta: { zeroContent: { result: 42 } }, content: [] })).toMatchObject({
    isError: false,
    structuredContent: { result: 42 },
    text: '{"result":42}',
  });
  expect(localOutcome({ _meta: { zeroContent: "done" } }).text).toBe("done");
  const image = localOutcome({
    _meta: { zeroContent: { type: "image", data: "aGk=", mime_type: "image/png", cells: [1] } },
    content: [],
  });
  expect(image.content).toEqual([{ type: "image", data: "aGk=", mimeType: "image/png" }]);
  expect(image.structuredContent).toEqual({ cells: [1] });
  expect(localOutcome({ content: [{ type: "text", text: "refused" }], isError: true })).toMatchObject({
    text: "refused",
    isError: true,
  });
});

it("knows a local engine only while its process runs", () => {
  expect(runningLocalEngine()).toBeUndefined();
  const engine: LocalEngine = {
    id: "mine",
    name: "Mine",
    pid: process.pid,
    keeper: process.pid,
    port: 1,
    token: "t",
    softwareRendering: true,
    log: join(dir, "log"),
    startedAt: new Date().toISOString(),
  };
  writeState(engine);
  expect(runningLocalEngine()?.name).toBe("Mine");
  writeState({ ...engine, pid: 2 ** 22 + 12345 });
  expect(runningLocalEngine()).toBeUndefined();
  writeState({ id: "mine", name: "Mine", exited: 1, log: "x" } as unknown as LocalEngine);
  expect(runningLocalEngine()).toBeUndefined();
});

/** A stand-in for a local engine's `/engine/mcp`: what it saw, and answers by tool. */
function standIn(answers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const seen: Array<{ auth?: string; client?: string; tool: string; args: Record<string, unknown> }> = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const call = JSON.parse(body) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
      seen.push({
        auth: req.headers.authorization,
        client: req.headers["x-zero-client"] as string | undefined,
        tool: call.params.name,
        args: call.params.arguments,
      });
      const value = answers[call.params.name]?.(call.params.arguments);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: { _meta: { zeroContent: value }, content: [] } }));
    });
  });
  return { server, seen };
}

it("runs Luau through the local engine, following a promoted call to its answer", async () => {
  const { server, seen } = standIn({
    execute: () => ({ status: "running", taskId: 7, hint: "started, answer pending" }),
    wait: () => ({ result: 42, logs: [] }),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const client = new LocalEngineClient({
    id: "mine",
    name: "Mine",
    pid: process.pid,
    keeper: process.pid,
    port,
    token: "secret-token",
    softwareRendering: true,
    log: "log",
    startedAt: "",
  });
  try {
    const answer = await executeAndWait(client, "return 6 * 7");
    expect(answer.structuredContent).toEqual({ result: 42, logs: [] });
    expect(seen.map((s) => s.tool)).toEqual(["execute", "wait"]);
    expect(seen[1].args).toMatchObject({ taskId: 7 });
    expect(seen.every((s) => s.auth === "Bearer secret-token" && s.client === LOCAL_CLIENT_ID)).toBe(true);
  } finally {
    server.close();
  }
});

it("saves the image a local capture answers", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  const { server } = standIn({ capture: () => ({ type: "image", data: png, mime_type: "image/png", cells: [] }) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const client = new LocalEngineClient({
    id: "mine",
    name: "Mine",
    pid: process.pid,
    keeper: process.pid,
    port,
    token: "t",
    softwareRendering: true,
    log: "log",
    startedAt: "",
  });
  try {
    const saved = saveCapture(await client.callTool("capture", {}), join(dir, "shot.png"));
    expect(saved).toMatchObject({ mimeType: "image/png", bytes: 4 });
  } finally {
    server.close();
  }
});

it("asks the engine for the format the capture's file name names", async () => {
  const { parseCapture } = await import("../src/cli-first-run.js");
  expect(parseCapture(["-o", "shot.png"]).input).toEqual({ format: "png" });
  expect(parseCapture(["-o", "shot.JPG"]).input).toEqual({ format: "jpeg" });
  expect(parseCapture(["-o", "shot.png", "--input", '{"format":"jpeg"}']).input).toEqual({ format: "jpeg" });
  expect(parseCapture([]).input).toEqual({});
});

it("never takes a process that reused the engine's id for the engine, and never signals it", async () => {
  const { stopLocalEngine, processStart } = await import("../src/local-engine.js");
  const start = processStart(process.pid);
  if (start === undefined) return; // The kernel states no start times here.
  const engine: LocalEngine = {
    id: "mine",
    name: "Mine",
    pid: process.pid,
    keeper: process.pid,
    pidStart: String(Number(start) + 1),
    keeperStart: String(Number(start) + 1),
    port: 1,
    token: "t",
    softwareRendering: true,
    log: join(dir, "log"),
    startedAt: "",
  };
  writeState(engine);
  expect(runningLocalEngine()).toBeUndefined();
  // This test process holds the reused id; a stop that signalled it would end the run.
  expect(await stopLocalEngine(engine)).toBeUndefined();
  expect(runningLocalEngine()).toBeUndefined();
});

// Process states are read from /proc.
it.skipIf(process.platform !== "linux")("reports an engine stopped when the processes it ended are left unreaped (#98)", async () => {
  const { spawn } = await import("node:child_process");
  const { stopLocalEngine, processStart, processState } = await import("../src/local-engine.js");
  // A parent that never reaps, as a container's process 1 that is not an init:
  // the shell starts a child, then becomes a sleep that waits for nothing.
  const parent = spawn("sh", ["-c", "sleep 300 & echo $!; exec sleep 300"], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const pid = Number(
      await new Promise<string>((resolve) => parent.stdout!.once("data", (chunk: Buffer) => resolve(String(chunk).trim()))),
    );
    const engine: LocalEngine = {
      id: "mine",
      name: "Mine",
      pid,
      keeper: pid,
      pidStart: processStart(pid),
      keeperStart: processStart(pid),
      port: 1,
      token: "t",
      softwareRendering: true,
      log: join(dir, "log"),
      startedAt: "",
    };
    writeState(engine);
    expect(runningLocalEngine()?.pid).toBe(pid);
    const started = Date.now();
    expect((await stopLocalEngine(engine))?.pid).toBe(pid);
    expect(Date.now() - started).toBeLessThan(5000);
    // The process ended and stays a zombie of its parent; it counts as stopped.
    expect(processState(pid)).toBe("Z");
    expect(runningLocalEngine()).toBeUndefined();
    expect(await stopLocalEngine(engine)).toBeUndefined();
  } finally {
    parent.kill("SIGKILL");
  }
}, 30_000);

it("starts, reaches and stops an engine through the keeper, and refuses a second", async () => {
  const { chmodSync } = await import("node:fs");
  // The build's modules: the keeper runs as its compiled file.
  const local = await import("../dist/local-engine.js");
  const engine = join(dir, "fake-engine");
  writeFileSync(
    engine,
    `#!${process.execPath}
const http = require("node:http");
const server = http.createServer((req, res) => {
  const ok = req.headers.authorization === "Bearer " + process.env.ZERO_SUBCLIENT_TOKEN;
  res.statusCode = ok ? 200 : 401;
  let body = ""; req.on("data", (c) => (body += c));
  req.on("end", () => {
    const id = ok ? JSON.parse(body).id : 0;
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { _meta: { zeroContent: { result: process.argv.slice(2) } }, content: [] } }));
  });
});
server.listen(0, "127.0.0.1", () => console.log("ZERO_SUBCLIENT_READY " + process.env.ZERO_SUBCLIENT_LINK_SECRET + " port=" + server.address().port));
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`,
  );
  chmodSync(engine, 0o755);
  const options = {
    name: "Mine",
    binary: engine,
    softwareRendering: true,
    width: 64,
    height: 36,
    worldStart: "empty",
    waitMs: 20_000,
  };
  const started = await local.startLocalEngine(options, process.env, () => {});
  try {
    expect(local.runningLocalEngine()?.port).toBe(started.port);
    const answer = await new local.LocalEngineClient(started).callTool("execute", { code: "x" });
    expect(answer.structuredContent).toMatchObject({ result: expect.arrayContaining(["--subclient", "--offline", "--software-rendering"]) });
    // The offline session starts as the start it names.
    const args = (answer.structuredContent as { result: string[] }).result;
    expect(args[args.indexOf("--world-start") + 1]).toBe("empty");
    await expect(local.startLocalEngine(options, process.env, () => {})).rejects.toThrow("already runs");
  } finally {
    expect((await local.stopLocalEngine(started))?.pid).toBe(started.pid);
  }
  expect(local.runningLocalEngine()).toBeUndefined();
}, 30_000);

it("draws the first frame before zero new returns, asking again while the scene is not in", async () => {
  const { drawFirstFrame } = await import("../src/cli-first-run.js");
  let refusals = 2;
  const answers = {
    capture: () => (refusals-- > 0 ? undefined : { type: "image", data: "aGk=", mime_type: "image/jpeg", cells: [] }),
  };
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const call = JSON.parse(body) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
      seen.push(JSON.stringify(call.params.arguments));
      const value = answers.capture();
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          value
            ? { jsonrpc: "2.0", id: call.id, result: { _meta: { zeroContent: value }, content: [] } }
            : { jsonrpc: "2.0", id: call.id, result: { content: [{ type: "text", text: "no camera draws the viewport" }], isError: true } },
        ),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const engine: LocalEngine = {
    id: "mine",
    name: "Mine",
    pid: process.pid,
    keeper: process.pid,
    port,
    token: "t",
    softwareRendering: true,
    log: "log",
    startedAt: "",
  };
  const lines: string[] = [];
  try {
    expect(await drawFirstFrame(engine, (l) => lines.push(l), 20_000)).toBe(true);
    expect(seen).toEqual(["{}", "{}", "{}"]);
    // A frame never drawn within the wait is left to the first capture.
    refusals = 1_000;
    expect(await drawFirstFrame(engine, (l) => lines.push(l), 1_500)).toBe(false);
    expect(lines.at(-1)).toContain("no camera draws the viewport");
  } finally {
    server.close();
  }
}, 30_000);

/** A stand-in engine executable: it serves like a sub-client, and with an idle limit it stops itself as the engine says it does. */
async function fakeEngine(): Promise<string> {
  const { chmodSync } = await import("node:fs");
  const engine = join(dir, "fake-engine");
  writeFileSync(
    engine,
    `#!${process.execPath}
const http = require("node:http");
const server = http.createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c));
  req.on("end", () => {
    const id = JSON.parse(body).id;
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { _meta: { zeroContent: { result: process.argv.slice(2) } }, content: [] } }));
  });
});
server.listen(0, "127.0.0.1", () => {
  console.log("ZERO_SUBCLIENT_READY " + process.env.ZERO_SUBCLIENT_LINK_SECRET + " port=" + server.address().port);
  const idle = process.argv.indexOf("--exit-after-idle-minutes");
  if (idle >= 0) setTimeout(() => {
    console.log("[INFO] [idle-exit] stopping: no tool call for " + process.argv[idle + 1] + " minutes");
    process.exit(0);
  }, 500);
});
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`,
  );
  chmodSync(engine, 0o755);
  return engine;
}

it("runs two engines side by side, each reached by its game's name, and refuses a command that names neither", async () => {
  const local = await import("../dist/local-engine.js");
  const binary = await fakeEngine();
  const options = (name: string) => ({ name, binary, softwareRendering: true, width: 64, height: 36, waitMs: 20_000 });
  const first = await local.startLocalEngine(options("Space Racer"), process.env, () => {});
  const second = await local.startLocalEngine(options("Cave Diver"), process.env, () => {});
  try {
    expect(first.port).not.toBe(second.port);
    expect(local.runningLocalEngines().map((e) => e.name)).toEqual(["Cave Diver", "Space Racer"]);
    // Named, each command reaches its own engine.
    expect(local.chooseLocalEngine("Space Racer")?.port).toBe(first.port);
    expect(local.chooseLocalEngine("space-racer")?.port).toBe(first.port);
    expect(local.chooseLocalEngine("Cave Diver")?.port).toBe(second.port);
    process.env.ZERO_ENGINE = "Cave Diver";
    expect(local.chooseLocalEngine()?.port).toBe(second.port);
    delete process.env.ZERO_ENGINE;
    // Named by neither, a command acts on neither: it names them and how to choose.
    expect(() => local.chooseLocalEngine()).toThrow(/2 engines run on this computer \("Cave Diver", "Space Racer"\).*--engine/);
    expect(local.runningLocalEngine()).toBeUndefined();
    // A name no engine runs under is refused, naming the ones that run.
    expect(() => local.chooseLocalEngine("Tetris")).toThrow(/No engine named "Tetris" runs.*"Cave Diver", "Space Racer"/);
    // A second engine for the same game is refused; its name decides, not its spelling.
    await expect(local.startLocalEngine(options("space racer"), process.env, () => {})).rejects.toThrow(
      /"Space Racer" already runs/,
    );
    expect((await local.stopLocalEngine(first))?.pid).toBe(first.pid);
    // With one left, it is the one a command reaches.
    expect(local.chooseLocalEngine()?.name).toBe("Cave Diver");
  } finally {
    for (const engine of local.runningLocalEngines()) await local.stopLocalEngine(engine);
  }
  expect(local.runningLocalEngines()).toEqual([]);
}, 30_000);

it("an engine that stops itself after an idle period says why, and what brings its game back", async () => {
  const local = await import("../dist/local-engine.js");
  const binary = await fakeEngine();
  const game = join(dir, "my-game");
  const started = await local.startLocalEngine(
    { name: "My Game", binary, softwareRendering: true, width: 64, height: 36, idleMinutes: 60, dir: game, waitMs: 20_000 },
    process.env,
    () => {},
  );
  expect(started).toMatchObject({ name: "My Game", dir: game, idleMinutes: 60, binary });
  const deadline = Date.now() + 10_000;
  while (local.runningLocalEngines().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  expect(local.runningLocalEngines()).toEqual([]);
  expect(local.stoppedLocalEngines()).toEqual([
    expect.objectContaining({ name: "My Game", dir: game, stopped: "it stopped itself: no tool call for 60 minutes" }),
  ]);
  expect(() => local.chooseLocalEngine("My Game")).toThrow(
    `The engine "My Game" stopped: it stopped itself: no tool call for 60 minutes. zero open ${game} brings the game back.`,
  );
  // Asked for no engine by name, a command finds none running.
  expect(local.chooseLocalEngine()).toBeUndefined();
}, 30_000);

it("asked between an engine's end and its keeper's word on it, answers with the keeper's word", () => {
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const engine = { id: "mine", name: "Mine", pid: gone, port: 1, token: "t", softwareRendering: false, log: "log", startedAt: "" };
  // A keeper that says why its engine ended a moment after the engine has.
  const why = "it stopped itself: no tool call for 60 minutes";
  const record = JSON.stringify({ id: "mine", name: "Mine", stopped: why, stoppedAt: "now", log: "log" });
  const keeper = spawn(
    process.execPath,
    ["-e", "setTimeout(() => require('fs').writeFileSync(process.argv[1], process.argv[2]), 700)", localEngineStatePath("mine"), record],
    { stdio: "ignore" },
  );
  writeState({ ...engine, keeper: keeper.pid! });
  expect(stoppedLocalEngines()).toEqual([expect.objectContaining({ name: "Mine", stopped: why })]);

  // With the keeper gone too, nobody is left to say why.
  writeState({ ...engine, keeper: gone });
  expect(stoppedLocalEngines()).toEqual([
    expect.objectContaining({ stopped: "its process is gone (the computer restarted, or it was ended)" }),
  ]);
});

it("keeps the reason an engine gave when it is read after the engine's process has ended", async () => {
  const local = await import("../dist/local-engine.js");
  const { chmodSync } = await import("node:fs");
  const binary = join(dir, "late-engine");
  // Its last line reaches the keeper 300 ms after its process ended.
  writeFileSync(
    binary,
    `#!${process.execPath}
console.log("ZERO_SUBCLIENT_READY " + process.env.ZERO_SUBCLIENT_LINK_SECRET + " port=1");
setTimeout(() => {
  require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => console.log('[INFO] [idle-exit] stopping: no tool call for 5 minutes'), 300)"], { stdio: ["ignore", "inherit", "ignore"] });
  process.exit(0);
}, 1000);
`,
  );
  chmodSync(binary, 0o755);
  await local.startLocalEngine({ name: "Late", binary, softwareRendering: true, width: 64, height: 36, waitMs: 20_000 }, process.env, () => {});
  const deadline = Date.now() + 10_000;
  while (local.runningLocalEngines().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  expect(local.stoppedLocalEngines()).toEqual([
    expect.objectContaining({ name: "Late", stopped: "it stopped itself: no tool call for 5 minutes" }),
  ]);
}, 30_000);
