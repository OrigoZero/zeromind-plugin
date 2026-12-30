// The commands that reach a game's engine through ZeroMind, run as a person
// runs them against a server that has the tools ZeroMind's `/mcp` lists and no
// other. `tests/fixtures/hosted-tools.json` is that list as ZeroMind publishes
// it (`node tools/check-hosted-tools.mjs --write`), so a command that calls a
// tool only an engine has fails here as it does there.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENGINE_TOOLS, HOSTED_TOOLS } from "../src/tool-names.js";

const LISTED = JSON.parse(
  readFileSync(fileURLToPath(new URL("./fixtures/hosted-tools.json", import.meta.url)), "utf8"),
) as string[];

/** Bigger than one answer brings, so it is fetched in parts; no two parts alike. */
const FILM = Buffer.alloc(9 * 1024 * 1024 + 7, "0123456789abcdef-");
const FILM_PATH = "/zero/source/tmp/capture/clip_1.mp4";

type Call = { name: string; args: Record<string, unknown>; engine?: string };

/** What the engine behind the server returns for the Luau the CLI sends. */
function engineResult(code: string): unknown {
  const names = (toolbox: string, tool: string) =>
    code.includes("tools.use") && code.includes(toolbox) && code.includes(`\n${tool}]`);
  const value = (tool: string, answer: unknown) => ({ ok: true, tool, value: answer });
  if (code.includes("vfs.read(")) {
    const window = /string\.sub\(bytes, (\d+), (\d+)\)/.exec(code);
    if (!code.includes(FILM_PATH) || !window) return undefined;
    return {
      size: FILM.length,
      data: FILM.subarray(Number(window[1]) - 1, Number(window[2])).toString("base64"),
    };
  }
  if (names("viewport", "size")) return value("viewport.size", { width: 1000, height: 500 });
  if (names("viewport", "describe"))
    return value("viewport.describe", { text: "Play mode, a 1000x500 picture." });
  if (names("logs", "tail"))
    return value("logs.tail", { entries: [{ level: "WARN", message: "the lamp is out" }] });
  if (names("capture", "video"))
    return value("capture.video", { path: FILM_PATH, frames: 30, fps: 30, width: 640, height: 360 });
  if (names("zeromind", "worldInfo")) return value("zeromind.worldInfo", {});
  if (names("zeromind", "setMedia"))
    return value("zeromind.setMedia", { added: { sha256: "c1ip" } });
  if (names("inputSim", "click") || names("inputSim", "key"))
    return { ok: true, tool: "inputSim" };
  if (code.includes("zm push") || code.includes("zm commit") || code.includes("zm add"))
    return { stdout: "nothing to commit", stderr: "", exitCode: 0 };
  return undefined;
}

describe("the CLI on an engine reached through ZeroMind", () => {
  const calls: Call[] = [];
  let server: Server;
  let dir: string;
  let issuer: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "zero-hosted-"));
    server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/me") return void res.end(JSON.stringify({ user: { id: "agent-one", username: "cli-agent", is_agent: true } }));
      const request = body ? JSON.parse(body) : {};
      if (request.id === undefined) return void res.writeHead(202).end();
      const answer = (result: unknown) => res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
      if (request.method === "initialize") return answer({});
      if (request.method === "tools/list") return answer({ tools: LISTED.map((name) => ({ name })) });
      const { name, arguments: args } = request.params as { name: string; arguments: Record<string, unknown> };
      calls.push({ name, args, engine: req.headers["x-zm-engine-session"] as string | undefined });
      const say = (value: unknown, isError = false) =>
        answer({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], isError });
      if (!LISTED.includes(name)) return say(`unknown tool: ${name}`, true);
      if (name === "session.connect") return say({ connected: true, session_id: args.session, world_guid: "w-1" });
      // The service has forgotten the conversation; the engine still runs.
      if (name === "session.list")
        return say({ pinned: null, sessions: [{ session_id: "ses_1", world_guid: "w-1" }] });
      if (name === "world.undraft") return say({ visibility: "public" });
      if (name === "set_world_cover") return say({ ok: true, result: { thumbnail_sha256: "c0ver" } });
      if (name === "write_file" || name === "capture") return say({ ok: true });
      if (name === "execute") {
        const result = engineResult(String(args.code));
        return result === undefined ? say(`no answer for: ${String(args.code)}`, true) : say({ result });
      }
      return say(`the test has no answer for ${name}`, true);
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    mkdirSync(join(dir, "config"));
    writeFileSync(join(dir, "config", "session.json"), JSON.stringify({ install_secret: "test", issuer }));
    const connected = await zero("connect", "--session", "ses_1");
    expect(connected.code, connected.err).toBe(0);
  });

  afterAll(async () => {
    await new Promise((closed) => server.close(closed));
    rmSync(dir, { recursive: true, force: true });
  });

  const zero = (...args: string[]) => {
    calls.length = 0;
    return new Promise<{ out: string; err: string; code: number | null }>((resolve, reject) => {
      const child = spawn(process.execPath, ["dist/index.js", "--context", "hosted", ...args], {
        env: { ...process.env, ZEROMIND_CONFIG_DIR: join(dir, "config"), ZEROMIND_ISSUER: issuer },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (err += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ out, err, code }));
    });
  };

  it("sends input", async () => {
    const click = await zero("input", "click", "0.5", "0.25");
    expect(click).toMatchObject({ code: 0, err: "" });
    // The point is the picture's pixels, and what the call leaves out is nil.
    expect(String(calls.at(-1)?.args.code).replace(/\s+/g, "")).toContain(
      "tools.use,[=[inputSim]=],[=[click]=],[=[left]=],500,125,nil)",
    );
    expect(await zero("input", "key", "KeyW", "--seconds", "2")).toMatchObject({ code: 0, err: "" });
    expect(calls.every((call) => call.engine === "ses_1")).toBe(true);
  });

  it("prints the engine's logs", async () => {
    expect(await zero("logs", "-n", "4")).toMatchObject({ code: 0, out: "[WARN] the lamp is out\n" });
  });

  it("describes the screen", async () => {
    expect(await zero("capture", "--describe")).toMatchObject({
      code: 0,
      out: "Play mode, a 1000x500 picture.\n",
    });
  });

  it("brings a clip larger than one answer here, whole", async () => {
    const clip = join(dir, "clip.mp4");
    expect(await zero("record", "-o", clip, "--seconds", "1")).toMatchObject({ code: 0 });
    expect(readFileSync(clip).equals(FILM)).toBe(true);
    expect(calls.length).toBe(4);
  });

  it("publishes with a cover and a clip on the page", async () => {
    const clip = join(dir, "short.mp4");
    writeFileSync(clip, "mp4");
    const published = await zero("publish", "--clip", clip);
    expect(published.code, published.err).toBe(0);
    expect(published.err + published.out).not.toContain("unknown tool");
    expect(published.out + published.err).toContain("c0ver");
    expect(published.out + published.err).toContain("c1ip");
  });

  it("calls by name only what ZeroMind lists", () => {
    expect(HOSTED_TOOLS.filter((name) => !LISTED.includes(name))).toEqual([]);
    expect(ENGINE_TOOLS.filter((name) => !LISTED.includes(name))).toEqual([]);
  });
});
