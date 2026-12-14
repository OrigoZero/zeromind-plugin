import { afterEach, beforeEach, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOCAL_CLIENT_ID,
  LocalEngineClient,
  localEngineStatePath,
  localOutcome,
  runningLocalEngine,
  type LocalEngine,
} from "../src/local-engine.js";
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
    name: "Mine",
    pid: process.pid,
    keeper: process.pid,
    port: 1,
    token: "t",
    softwareRendering: true,
    log: join(dir, "log"),
    startedAt: new Date().toISOString(),
  };
  writeFileSync(localEngineStatePath(), JSON.stringify(engine));
  expect(runningLocalEngine()?.name).toBe("Mine");
  writeFileSync(localEngineStatePath(), JSON.stringify({ ...engine, pid: 2 ** 22 + 12345 }));
  expect(runningLocalEngine()).toBeUndefined();
  writeFileSync(localEngineStatePath(), JSON.stringify({ name: "Mine", exited: 1, log: "x" }));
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
