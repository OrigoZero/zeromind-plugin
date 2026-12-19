import { afterEach, beforeEach, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { defaultGameName, ZeroMcpServer, type McpDeps, type ToolSource } from "../src/cli-mcp.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-mcp-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for a local engine's `/engine/mcp`, answering in the full shape a direct caller gets. */
function standInEngine(): {
  server: Server;
  calls: Array<{ method: string; name?: string; args?: unknown }>;
} {
  const calls: Array<{ method: string; name?: string; args?: unknown }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const message = JSON.parse(body) as {
        id: number;
        method: string;
        params: { name?: string; arguments?: Record<string, unknown> };
      };
      calls.push({
        method: message.method,
        name: message.params.name,
        args: message.params.arguments,
      });
      let result: unknown;
      if (req.headers.authorization !== "Bearer engine-token") result = undefined;
      else if (message.method === "tools/list")
        result = {
          tools: [
            { name: "execute", inputSchema: { type: "object" } },
            { name: "capture", inputSchema: { type: "object" } },
          ],
        };
      else if (message.params.name === "capture")
        result = {
          content: [
            { type: "image", data: "aGk=", mimeType: "image/jpeg" },
            { type: "text", text: '{"cells":[]}' },
          ],
        };
      else if (message.params.name === "execute")
        result = { content: [{ type: "text", text: JSON.stringify({ result: 2 }) }] };
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          result === undefined
            ? { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "refused" } }
            : { jsonrpc: "2.0", id: message.id, result },
        ),
      );
    });
  });
  return { server, calls };
}

/** Run `zero mcp` from the built CLI and talk to it a message a line. */
function startMcp(env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [resolve("dist/index.js"), "mcp"], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const answers = new Map<number, (message: Record<string, unknown>) => void>();
  const notes: Array<Record<string, unknown>> = [];
  const stdout: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    stdout.push(line);
    const message = JSON.parse(line) as Record<string, unknown>;
    const id = message.id as number | undefined;
    if (id !== undefined && answers.has(id)) answers.get(id)!(message);
    else notes.push(message);
  });
  let next = 0;
  const ask = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((done) => {
      const id = ++next;
      answers.set(id, done);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return { child, ask, notes, stdout };
}

it("zero mcp lists and calls the local engine's tools over stdio, a capture answering an image block", async () => {
  const { server, calls } = standInEngine();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const data = join(dir, "data");
  const config = join(dir, "config");
  mkdirSync(join(data, "local-engines", "mine"), { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(data, "local-engines", "mine", "state.json"),
    JSON.stringify({
      id: "mine",
      name: "Mine",
      pid: process.pid,
      keeper: process.pid,
      port,
      token: "engine-token",
      softwareRendering: false,
      log: join(data, "log"),
      startedAt: new Date().toISOString(),
    }),
  );
  // Not signed in: the configuration folder holds no credential.
  const mcp = startMcp({ ZERO_DATA_DIR: data, ZEROMIND_CONFIG_DIR: config, ZERO_CONTEXT: "test" });
  try {
    const init = await mcp.ask("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "zero" },
    });
    mcp.child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
    );
    const listed = (await mcp.ask("tools/list")).result as { tools: Array<{ name: string }> };
    expect(listed.tools.map((t) => t.name)).toEqual([
      "new_game",
      "publish_game",
      "close_engine",
      "execute",
      "capture",
    ]);
    const shot = (await mcp.ask("tools/call", { name: "capture", arguments: {} })).result;
    expect(shot).toEqual({
      content: [
        { type: "image", data: "aGk=", mimeType: "image/jpeg" },
        { type: "text", text: '{"cells":[]}' },
      ],
    });
    const run = (
      await mcp.ask("tools/call", { name: "execute", arguments: { code: "return 1 + 1" } })
    ).result as { content: Array<{ text: string }> };
    expect(JSON.parse(run.content[0].text)).toEqual({ result: 2 });
    expect(calls.filter((c) => c.method === "tools/call").map((c) => c.args)).toEqual([
      {},
      { code: "return 1 + 1" },
    ]);
    // stdout carries the protocol alone.
    expect(mcp.stdout.every((line) => JSON.parse(line).jsonrpc === "2.0")).toBe(true);
  } finally {
    mcp.child.kill();
    server.close();
  }
});

/** Stand-ins for everything the server reaches, recording what was asked. */
function fakeDeps(options: { signedIn?: boolean; saved?: unknown[] } = {}) {
  const asked: string[] = [];
  let engine: { key: string; tools: ToolSource } | undefined;
  const engineTools: ToolSource = {
    listTools: async () => [{ name: "execute" }, { name: "capture" }],
    callTool: async (name) => {
      asked.push(`local:${name}`);
      return { content: [{ type: "text", text: `local ${name}` }] };
    },
  };
  const hosted: ToolSource = {
    listTools: async () => [{ name: "execute" }, { name: "world.create" }],
    callTool: async (name) => {
      asked.push(`hosted:${name}`);
      return { content: [{ type: "text", text: `hosted ${name}` }] };
    },
  };
  let saved = options.saved ?? [];
  const deps: McpDeps = {
    local: () => engine,
    hosted: async () => (options.signedIn ? hosted : undefined),
    start: async (start, log) => {
      asked.push(`start:${start.name}${start.offline ? ":offline" : ""}`);
      log("Starting a local engine.");
      await new Promise((r) => setTimeout(r, 20));
      engine = { key: "1", tools: engineTools };
      return { world: { name: start.name } };
    },
    publish: async () => ({ url: "https://example.test/worlds/x" }),
    close: async () => {
      engine = undefined;
      return [{ local: "game" }];
    },
    savedTools: () => saved,
    saveTools: (tools) => {
      saved = tools;
    },
    defaultName: () => "folder",
  };
  return { deps, asked };
}

function serve(deps: McpDeps) {
  const sent: Array<Record<string, unknown>> = [];
  const server = new ZeroMcpServer(deps, (m) => sent.push(m));
  let id = 0;
  const ask = async (method: string, params: Record<string, unknown> = {}) => {
    const n = ++id;
    await server.handle({ jsonrpc: "2.0", id: n, method, params });
    return sent.find((m) => m.id === n)!;
  };
  return { ask, sent };
}

const names = (answer: Record<string, unknown>) =>
  ((answer.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);

it("starts the engine once on first use, from concurrent calls, and says the tool list changed", async () => {
  const { deps, asked } = fakeDeps({ saved: [{ name: "execute" }, { name: "capture" }] });
  const { ask, sent } = serve(deps);
  // Before any engine runs, the list kept from the last engine is served.
  expect(names(await ask("tools/list"))).toEqual([
    "new_game",
    "publish_game",
    "close_engine",
    "execute",
    "capture",
  ]);
  const [a, b] = await Promise.all([
    ask("tools/call", {
      name: "execute",
      arguments: { code: "return 1" },
      _meta: { progressToken: "t" },
    }),
    ask("tools/call", { name: "capture", arguments: {} }),
  ]);
  expect(asked.filter((x) => x.startsWith("start:"))).toEqual(["start:folder"]);
  expect(asked).toContain("local:execute");
  expect(asked).toContain("local:capture");
  expect((a.result as { content: Array<{ text: string }> }).content[0].text).toBe("local execute");
  expect((b.result as { isError?: boolean }).isError).toBeUndefined();
  expect(sent.some((m) => m.method === "notifications/tools/list_changed")).toBe(true);
  expect(
    sent.some(
      (m) =>
        m.method === "notifications/progress" &&
        (m.params as { progressToken: string; message: string }).message ===
          "Starting a local engine.",
    ),
  ).toBe(true);
});

it("new_game starts a named game, refuses a second while one runs, and close_engine stops it", async () => {
  const { deps, asked } = fakeDeps();
  const { ask } = serve(deps);
  expect(names(await ask("tools/list"))).toEqual(["new_game", "publish_game", "close_engine"]);
  const missing = (await ask("tools/call", { name: "new_game", arguments: {} })).result as {
    isError: boolean;
  };
  expect(missing.isError).toBe(true);
  const started = (
    await ask("tools/call", { name: "new_game", arguments: { name: "Space Dodge", offline: true } })
  ).result as { content: Array<{ text: string }>; isError?: boolean };
  expect(started.isError).toBeUndefined();
  expect(started.content[0].text).toContain('"Space Dodge"');
  expect(asked).toEqual(["start:Space Dodge:offline"]);
  const second = (await ask("tools/call", { name: "new_game", arguments: { name: "Again" } }))
    .result as {
    content: Array<{ text: string }>;
    isError: boolean;
  };
  expect(second.isError).toBe(true);
  expect(second.content[0].text).toMatch(/close_engine/);
  expect(names(await ask("tools/list"))).toEqual([
    "new_game",
    "publish_game",
    "close_engine",
    "execute",
    "capture",
  ]);
  await ask("tools/call", { name: "close_engine", arguments: {} });
  expect(deps.local()).toBeUndefined();
});

it("signed in, serves the hosted catalogue, and a local engine's tools go to the local engine", async () => {
  const { deps, asked } = fakeDeps({ signedIn: true });
  const { ask } = serve(deps);
  expect(names(await ask("tools/list"))).toEqual([
    "new_game",
    "publish_game",
    "close_engine",
    "execute",
    "world.create",
  ]);
  await ask("tools/call", { name: "execute", arguments: {} });
  expect(asked).toEqual(["hosted:execute"]);
  await ask("tools/call", { name: "new_game", arguments: { name: "Mine", offline: true } });
  expect(names(await ask("tools/list"))).toEqual([
    "new_game",
    "publish_game",
    "close_engine",
    "execute",
    "capture",
    "world.create",
  ]);
  await ask("tools/call", { name: "execute", arguments: {} });
  await ask("tools/call", { name: "world.create", arguments: { name: "x" } });
  expect(asked.slice(-2)).toEqual(["local:execute", "hosted:world.create"]);
});

it("a source that cannot list its tools leaves its own tools and the engine's kept list served", async () => {
  const kept = [{ name: "execute" }, { name: "capture" }];
  const refusing: ToolSource = {
    listTools: async () => {
      throw new Error("HTTP 401");
    },
    callTool: async () => ({ content: [] }),
  };
  // Signed in with a credential the catalogue refuses, and no engine here.
  const signedIn = fakeDeps({ signedIn: true, saved: kept });
  signedIn.deps.hosted = async () => refusing;
  const listed = await serve(signedIn.deps).ask("tools/list");
  expect(listed.error).toBeUndefined();
  expect(names(listed)).toEqual(["new_game", "publish_game", "close_engine", "execute", "capture"]);
  // An engine here that does not answer its listing.
  const silent = fakeDeps({ saved: kept });
  silent.deps.local = () => ({ key: "1", tools: refusing });
  const fromKept = await serve(silent.deps).ask("tools/list");
  expect(fromKept.error).toBeUndefined();
  expect(names(fromKept)).toEqual([
    "new_game",
    "publish_game",
    "close_engine",
    "execute",
    "capture",
  ]);
});

it("answers the protocol's own requests and refuses what it does not serve", async () => {
  const { deps } = fakeDeps();
  const { ask } = serve(deps);
  const init = await ask("initialize", { protocolVersion: "2024-11-05" });
  expect((init.result as { protocolVersion: string }).protocolVersion).toBe("2024-11-05");
  const unknown = await ask("initialize", { protocolVersion: "1999-01-01" });
  expect((unknown.result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");
  expect((await ask("ping")).result).toEqual({});
  expect((await ask("resources/list")).error).toMatchObject({ code: -32601 });
  expect((await ask("tools/call", {})).error).toMatchObject({ code: -32602 });
});

it("names a game started on first use after its folder", () => {
  expect(defaultGameName("/work/space-dodge")).toBe("space-dodge");
  expect(defaultGameName("/")).toBe("My game");
});

it("signed in, a relink while zero mcp runs reaches the hosted catalogue with the new credential", async () => {
  const bearers: string[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/me") {
      res.end(JSON.stringify({ user: { id: "agent", username: "agent", is_agent: true } }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw) as { id?: number; method: string };
    if (request.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    const bearer = String(req.headers.authorization ?? "");
    if (request.method === "initialize") {
      res.setHeader("Mcp-Session-Id", bearer);
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }));
      return;
    }
    bearers.push(bearer);
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        result: { tools: [{ name: `world.${bearer.replace("Bearer ", "")}` }] },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const data = join(dir, "data");
  const config = join(dir, "config");
  mkdirSync(data, { recursive: true });
  mkdirSync(config, { recursive: true });
  const link = (secret: string) =>
    writeFileSync(join(config, "session.json"), JSON.stringify({ install_secret: secret, issuer }));
  link("first");
  const mcp = startMcp({
    ZERO_DATA_DIR: data,
    ZEROMIND_CONFIG_DIR: config,
    ZEROMIND_ISSUER: issuer,
    ZERO_CONTEXT: "test",
  });
  try {
    await mcp.ask("initialize", { protocolVersion: "2025-06-18" });
    const listed = async () =>
      ((await mcp.ask("tools/list")).result as { tools: Array<{ name: string }> }).tools
        .map((t) => t.name)
        .filter((n) => n.startsWith("world."));
    expect(await listed()).toEqual(["world.first"]);
    link("second");
    expect(await listed()).toEqual(["world.second"]);
    expect(bearers).toEqual(["Bearer first", "Bearer second"]);
  } finally {
    mcp.child.kill();
    server.close();
  }
});
