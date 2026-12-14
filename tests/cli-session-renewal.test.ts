// A `zero --context` command that outlives the hosted connection's memory of
// it: the service restarts while a shell command runs, forgetting the
// transport session and the engine the conversation was connected to, and two
// engines on different worlds are live, so a call that names no engine is
// ambiguous. The command finishes on the engine the context is pinned to.
import { afterEach, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Call = { method: string; tool?: string; session?: string; engine?: string };

it("finishes a shell command on the pinned engine across a service restart", async () => {
  const config = mkdtempSync(join(tmpdir(), "zero-cli-renewal-"));
  directories.push(config);
  const engines = new Map([
    ["ses_a", "w-a"],
    ["ses_b", "w-b"],
  ]);
  // What the service holds in memory, and loses when it restarts.
  const transports = new Set<string>();
  const connected = new Map<string, string>();
  let minted = 0;
  const calls: Call[] = [];
  const restart = () => {
    transports.clear();
    connected.clear();
  };
  const server = createServer(async (req, res) => {
    if (req.url === "/v1/me") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ user: { id: "agent-one", username: "cli-agent", is_agent: true } }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    const session = req.headers["mcp-session-id"] as string | undefined;
    const named = req.headers["x-zm-engine-session"] as string | undefined;
    calls.push({
      method: request.method,
      ...(request.params?.name ? { tool: request.params.name } : {}),
      ...(session ? { session } : {}),
      ...(named ? { engine: named } : {}),
    });
    res.setHeader("content-type", "application/json");
    if (request.method === "initialize") {
      const id = `transport-${++minted}`;
      transports.add(id);
      res.setHeader("Mcp-Session-Id", id);
      res.end(JSON.stringify({ id: request.id, result: {} }));
      return;
    }
    // This service takes calls on a transport session only, and refuses one
    // it does not hold before running anything.
    if (!session || !transports.has(session)) {
      res
        .writeHead(404)
        .end(
          JSON.stringify({ error: "unknown or expired Mcp-Session-Id; send `initialize` again" }),
        );
      return;
    }
    if (request.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    const conversation = request.params._meta.threadId as string;
    const answer = (value: unknown, isError = false) =>
      res.end(
        JSON.stringify({
          id: request.id,
          result: {
            content: [
              { type: "text", text: typeof value === "string" ? value : JSON.stringify(value) },
            ],
            isError,
          },
        }),
      );
    if (request.params.name === "session.connect") {
      const engine = request.params.arguments.session as string;
      connected.set(conversation, engine);
      answer({ connected: true, session_id: engine, world_guid: engines.get(engine) });
      return;
    }
    const engine = named ?? connected.get(conversation);
    if (!engine) {
      answer(
        `you have engines on more than one world (${[...engines.values()].join(", ")}), so the target is ambiguous`,
        true,
      );
      return;
    }
    if (request.params.name === "execute") {
      const code = request.params.arguments.code as string;
      if (code.includes("rawget(shell")) {
        answer({ result: { legacy: true } });
        return;
      }
      // The command is running when the service restarts.
      answer({ status: "running", taskId: "task:1" });
      restart();
      return;
    }
    if (request.params.name === "wait") {
      answer({ result: { stdout: `staged on ${engines.get(engine)}\n`, stderr: "", exitCode: 0 } });
      return;
    }
    answer({});
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    join(config, "session.json"),
    JSON.stringify({ install_secret: "test", issuer: `http://127.0.0.1:${port}` }),
  );
  const run = (...args: string[]) =>
    new Promise<{ out: string; err: string; code: number | null }>((resolve, reject) => {
      const child = spawn(process.execPath, ["dist/index.js", "--context", "long", ...args], {
        env: {
          ...process.env,
          ZEROMIND_CONFIG_DIR: config,
          ZEROMIND_ISSUER: `http://127.0.0.1:${port}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "",
        err = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (err += c));
      child.on("error", reject);
      child.on("close", (code) => resolve({ out, err, code }));
    });

  expect((await run("connect", "--session", "ses_a")).code).toBe(0);
  const shell = await run("bash", "-c", "zm add .");
  expect(shell.err).toBe("");
  expect(shell.code).toBe(0);
  expect(shell.out).toBe("staged on w-a\n");

  const bash = calls.slice(calls.findIndex((c) => c.tool === "execute"));
  // The first call opened a transport when the service asked for one; the
  // poll the restart refused ran nothing and was sent again on a new
  // transport. Every call of the command named the pinned engine.
  expect(bash.filter((c) => c.method === "tools/call").map((c) => [c.tool, c.engine])).toEqual([
    ["execute", "ses_a"],
    ["execute", "ses_a"],
    ["execute", "ses_a"],
    ["wait", "ses_a"],
    ["wait", "ses_a"],
  ]);
  expect(bash.filter((c) => c.method === "initialize")).toHaveLength(2);
  const waits = bash.filter((c) => c.tool === "wait");
  expect(waits[0].session).not.toBe(waits[1].session);
});
