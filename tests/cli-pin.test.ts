import { afterEach, describe, expect, it } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lostPinMessage, pinFromAnswer } from "../src/cli-pin.js";

const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("context pin", () => {
  it("reads the engine a connect answered", () => {
    expect(
      pinFromAnswer({ connected: true, session_id: "ses_a", world_guid: "w-a", branch: "main" }),
    ).toEqual({ session: "ses_a", world: "w-a", branch: "main" });
    expect(pinFromAnswer({ connected: false, session_id: "ses_a" })).toBeUndefined();
    expect(pinFromAnswer({ connected: true })).toBeUndefined();
    expect(pinFromAnswer("text")).toBeUndefined();
  });

  it("names the pinned engine, its world and how to pin again when the service cannot reach it", () => {
    const pin = { session: "ses_a", world: "w-a", pinnedAt: "" };
    const message = lostPinMessage(
      "bench",
      pin,
      "no live engine of yours has session id 'ses_a' — it may have been closed",
    );
    expect(message).toContain("--context bench is pinned to engine ses_a on world w-a");
    expect(message).toContain("zero --context bench open w-a");
    expect(message).toContain("zero --context bench connect --session <id>");
    expect(lostPinMessage("bench", pin, "an unrelated failure")).toBeUndefined();
  });

  it("keeps a context on its engine when another engine appears, and fails naming it once it is gone", async () => {
    const config = mkdtempSync(join(tmpdir(), "zero-cli-pin-"));
    directories.push(config);
    // Engines the service knows: the pinned one, and one on another world that
    // the service would choose for a conversation that names none.
    const live = new Set(["ses_a", "ses_b"]);
    const seen: IncomingHttpHeaders[] = [];
    const server = createServer(async (req, res) => {
      if (req.url === "/v1/me") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ user: { id: "agent-one", username: "cli-agent", is_agent: true } }));
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      res.setHeader("content-type", "application/json");
      if (request.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (request.method === "initialize") {
        res.end(JSON.stringify({ id: request.id, result: {} }));
        return;
      }
      seen.push(req.headers);
      const named = req.headers["x-zm-engine-session"] as string | undefined;
      let value: unknown;
      let isError = false;
      if (request.params.name === "session.connect")
        value = { connected: true, session_id: request.params.arguments.session, world_guid: "w-a" };
      else if (request.params.name === "execute") {
        const engine = named ?? "ses_b";
        if (!live.has(engine)) {
          isError = true;
          value = `no live engine of yours has session id '${engine}' — it may have been closed`;
        } else value = { result: engine === "ses_a" ? "w-a" : "w-b" };
      } else value = {};
      res.end(
        JSON.stringify({
          id: request.id,
          result: {
            content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
            isError,
          },
        }),
      );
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
        const child = spawn(process.execPath, ["dist/index.js", "--context", "bench", ...args], {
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
    const measured = await run("call", "execute", "--input", '{"code":"return world.guid()"}');
    expect(measured.code, measured.err).toBe(0);
    expect(measured.out).toContain("w-a");
    expect(seen.at(-1)!["x-zm-engine-session"]).toBe("ses_a");
    const ran = await run("run", "return world.guid()");
    expect(ran.code, ran.err).toBe(0);
    expect(ran.out).toContain("w-a");
    // A tool that chooses the engine itself names none.
    expect((await run("call", "session.list")).code).toBe(0);
    expect(seen.at(-1)!["x-zm-engine-session"]).toBeUndefined();

    live.delete("ses_a");
    const gone = await run("call", "execute", "--input", '{"code":"return world.guid()"}');
    expect(gone.code).toBe(1);
    expect(gone.err).toContain("--context bench is pinned to engine ses_a on world w-a");
    expect(gone.out).not.toContain("w-b");

    expect((await run("disconnect")).code).toBe(0);
    const released = await run("call", "execute", "--input", '{"code":"return world.guid()"}');
    expect(released.code).toBe(0);
    expect(seen.at(-1)!["x-zm-engine-session"]).toBeUndefined();
  });
});
