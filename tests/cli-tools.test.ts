// The engine's tools from this computer's shell, in the words the engine's
// guides use: `zero --search <words>`, `zero <toolbox> <tool> [args]`. A
// stand-in engine answers each shell command with the command itself, and an
// unknown toolbox the way the engine does.
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { localEngineStatePath } from "../src/local-engine.js";

const CLI = resolve("dist/index.js");
let dir: string;
let server: Server | undefined;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-cli-tools-"));
  process.env.ZERO_DATA_DIR = dir;
});

afterEach(() => {
  server?.close();
  server = undefined;
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

/** The shell command a call's Luau runs. */
const shellCommand = (code: string) => /shell\.runAsync\(\[(=+)\[\n([\s\S]*)\]\1\]\)/.exec(code)?.[2];

/** Start the stand-in engine, as one `zero new` keeps running. */
async function engine(): Promise<void> {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const call = JSON.parse(body) as { id: number; params: { arguments: { code?: string } } };
      const command = shellCommand(call.params.arguments.code ?? "") ?? "";
      const unknown = command.startsWith("'zero' 'statsu'");
      const result = unknown
        ? { stdout: "", stderr: "zero: unknown toolbox 'statsu'.\n", exitCode: 1 }
        : { stdout: `${command}\n`, stderr: "", exitCode: 0 };
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: call.id,
          result: { _meta: { zeroContent: { result } }, content: [] },
        }),
      );
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  mkdirSync(join(dir, "local-engines", "mine"), { recursive: true });
  writeFileSync(
    localEngineStatePath("mine"),
    JSON.stringify({
      id: "mine",
      name: "Mine",
      pid: process.pid,
      keeper: process.pid,
      port: (server.address() as { port: number }).port,
      token: "t",
      softwareRendering: true,
      log: join(dir, "log"),
      startedAt: new Date().toISOString(),
    }),
  );
}

/** Run `zero <args>` in a shell that is not signed in. */
function zero(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        ZERO_DATA_DIR: dir,
        ZEROMIND_CONFIG_DIR: join(dir, "config"),
        ZEROMIND_URL: "http://127.0.0.1:9",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => done({ code, out, err }));
  });
}

it("passes a search and a toolbox's tool on to the engine as they were typed", async () => {
  await engine();
  for (const [args, command] of [
    [["--search", "rolling ball player"], "'zero' '--search' 'rolling ball player'"],
    [["-k", "ball"], "'zero' '-k' 'ball'"],
    [["client", "list"], "'zero' 'client' 'list'"],
    [["scene", "player", "--help"], "'zero' 'scene' 'player' '--help'"],
    [["lighting", "sun", "--color", "it's {1, 2}"], `'zero' 'lighting' 'sun' '--color' 'it'\\''s {1, 2}'`],
    [["--engine", "Mine", "scene", "player", "spawns"], "'zero' 'scene' 'player' 'spawns'"],
    [["tool"], "'zero'"],
    [["tool", "logs", "tail"], "'zero' 'logs' 'tail'"],
    // Toolboxes that share a name with a command here, told by the bare word after it.
    [["capture", "frame"], "'zero' 'capture' 'frame'"],
    [["logs", "tail"], "'zero' 'logs' 'tail'"],
    [["agent", "list"], "'zero' 'agent' 'list'"],
  ] as Array<[string[], string]>) {
    const ran = await zero(args);
    expect({ args, code: ran.code, out: ran.out }).toEqual({ args, code: 0, out: `${command}\n` });
  }
});

it("a word neither this program nor the engine knows says where each lists what it has", async () => {
  await engine();
  const ran = await zero(["statsu"]);
  expect(ran.code).toBe(1);
  expect(ran.err).toContain("unknown toolbox 'statsu'");
  expect(ran.err).toContain("zero --help lists this program's own commands, and zero tool the engine's toolboxes.");
});

it("with no engine running, a toolbox's name says that it needs one and how to start it", async () => {
  const ran = await zero(["client", "list"]);
  expect(ran.code).toBe(1);
  expect(ran.err).toContain('"client" is no command of this program');
  expect(ran.err).toContain("zero new");
});

it("a flag this program does not have stays an unknown command, and the agent skill still prints", async () => {
  const flag = await zero(["--serach", "ball"]);
  expect(flag.code).toBe(1);
  expect(flag.err).toContain("Unknown command: --serach. Run zero --help.");
  expect((await zero(["agent"])).out).toContain("zero agent --skill");
});
