// The CLI as an agent runs it on a computer that stays: `zero new` for two
// games from two shells, commands that name their engine, `zero close`, and
// `zero open <folder>` bringing a game back. A stand-in executable plays the
// engine (`ZERO_ENGINE_BIN`), answering the renderer check, its help and its
// tools as the engine does.
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve("dist/index.js");
let dir: string;
let env: NodeJS.ProcessEnv;

const ENGINE = `#!${process.execPath}
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
if (args.includes("--help")) {
  console.log("--subclient --offline --world-guid --world-dir --world-start --headless --software-rendering --check-renderer --exit-after-idle-minutes");
  process.exit(0);
}
if (args.includes("--check-renderer")) {
  console.log(JSON.stringify({ headless: true, adapter: "stand-in", driver: "stand-in", kind: args.includes("--software-rendering") ? "cpu" : "gpu", width: Number(value("--headless-width")), height: Number(value("--headless-height")) }));
  process.exit(0);
}
const http = require("node:http");
const server = http.createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c));
  req.on("end", () => {
    const call = JSON.parse(body);
    const name = call.params && call.params.name;
    const value = name === "capture" ? { type: "image", data: "aGk=", mime_type: "image/png" } : { result: args, logs: [] };
    res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: { _meta: { zeroContent: value }, content: [] } }));
  });
});
server.listen(0, "127.0.0.1", () => console.log("ZERO_SUBCLIENT_READY " + process.env.ZERO_SUBCLIENT_LINK_SECRET + " port=" + server.address().port));
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-cli-games-"));
  const engine = join(dir, "engine");
  writeFileSync(engine, ENGINE);
  chmodSync(engine, 0o755);
  mkdirSync(join(dir, "work"));
  env = {
    PATH: process.env.PATH,
    HOME: dir,
    ZERO_DATA_DIR: join(dir, "data"),
    ZEROMIND_CONFIG_DIR: join(dir, "config"),
    ZERO_ENGINE_BIN: engine,
    // No ZeroMind: the games are offline, and the commands ask nothing of the network.
    ZEROMIND_URL: "http://127.0.0.1:9",
  };
});

afterEach(() => {
  spawnSync(process.execPath, [CLI, "close", "--all"], {
    env,
    cwd: join(dir, "work"),
    encoding: "utf8",
  });
  rmSync(dir, { recursive: true, force: true });
});

/** Run `zero <args>` in the work folder, as one shell would, with `extra` in its environment. */
function zero(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const ran = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...env, ...extra },
    cwd: join(dir, "work"),
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: ran.status, out: ran.stdout, err: ran.stderr };
}

/** The arguments the engine `zero run` reached was started with. */
function engineArgs(ran: { code: number | null; out: string; err: string }): string[] {
  expect(ran.code, ran.err).toBe(0);
  return JSON.parse(ran.out) as string[];
}

it("two zero new from two shells start two engines, and no command acts on one of them without naming it", () => {
  const racer = zero(["new", "Space Racer", "--offline"]);
  expect(racer.code, racer.err).toBe(0);
  const diver = zero(["new", "Cave Diver", "--offline"]);
  expect(diver.code, diver.err).toBe(0);
  // The second start names each next command's engine, since two run.
  expect(diver.err).toContain('zero --engine "Cave Diver" run');

  const engines = JSON.parse(zero(["engines"]).out) as {
    local: Array<{ name: string; dir: string }>;
  };
  expect(engines.local.map((e) => e.name)).toEqual(["Cave Diver", "Space Racer"]);
  // Each stops itself after the hour with no call the engines this CLI starts are given.
  expect(engines.local).toEqual([
    expect.objectContaining({
      stops_after_idle_minutes: 60,
      reach: 'zero --engine "Cave Diver" <command>',
    }),
    expect.objectContaining({
      stops_after_idle_minutes: 60,
      reach: 'zero --engine "Space Racer" <command>',
    }),
  ]);

  // Named by neither, every command that reaches an engine refuses, naming both.
  for (const command of [["run", "return 1"], ["capture", "-o", "shot.png"], ["close"]]) {
    const refused = zero(command);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/2 engines run on this computer \("Cave Diver", "Space Racer"\)/);
  }
  expect(existsSync(join(dir, "work", "shot.png"))).toBe(false);
  expect(JSON.parse(zero(["engines"]).out).local).toHaveLength(2);

  // Named, by the flag or by the shell's environment, each reaches its own.
  const racerArgs = engineArgs(zero(["--engine", "Space Racer", "run", "return 1"]));
  expect(racerArgs[racerArgs.indexOf("--world-dir") + 1]).toBe(join(dir, "work", "space-racer"));
  const diverArgs = engineArgs(zero(["run", "return 1"], { ZERO_ENGINE: "Cave Diver" }));
  expect(diverArgs[diverArgs.indexOf("--world-dir") + 1]).toBe(join(dir, "work", "cave-diver"));

  // A second engine for a game whose engine runs is refused.
  const again = zero(["new", "Space Racer", "--offline"]);
  expect(again.code).toBe(1);
  expect(again.err).toContain('The engine "Space Racer" already runs');

  // zero close stops only the engine it names; then the other is the one that runs.
  const closed = zero(["--engine", "Space Racer", "close"]);
  expect(closed.code, closed.err).toBe(0);
  expect(JSON.parse(closed.out).closed).toEqual([
    expect.objectContaining({ local: "Space Racer" }),
  ]);
  expect(engineArgs(zero(["run", "return 1"]))).toContain(join(dir, "work", "cave-diver"));
}, 120_000);

/** Start `zero <args>` in the work folder without waiting, as a second shell would. */
function zeroAsync(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, cwd: join(dir, "work") });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    child.on("close", (code) => done({ code, out, err }));
  });
}

it("two zero new started at once from two shells both start, and both games are kept", async () => {
  const [racer, diver] = await Promise.all([
    zeroAsync(["new", "Space Racer", "--offline"]),
    zeroAsync(["new", "Cave Diver", "--offline"]),
  ]);
  expect(racer.code, racer.err).toBe(0);
  expect(diver.code, diver.err).toBe(0);
  expect(JSON.parse(zero(["engines"]).out).local.map((e: { name: string }) => e.name)).toEqual([
    "Cave Diver",
    "Space Racer",
  ]);
  expect(readdirSync(join(dir, "data", "games")).sort()).toEqual(["cave-diver.json", "space-racer.json"]);
}, 120_000);

it("zero open <folder> brings a game back after its engine stopped, on the same folder", () => {
  const made = zero(["new", "My Game", "--offline", "--idle-minutes", "45"]);
  expect(made.code, made.err).toBe(0);
  const folder = join(dir, "work", "my-game");
  expect(JSON.parse(made.out)).toMatchObject({
    world: { name: "My Game", local: true, dir: folder },
    engine: { name: "My Game", stops_after_idle_minutes: 45 },
  });
  expect(made.err).toContain("zero open ./my-game");
  expect(existsSync(folder)).toBe(true);
  expect(zero(["close"]).code).toBe(0);
  // With the engine gone, the next command says so.
  const none = zero(["run", "return 1"]);
  expect(none.code).toBe(1);
  expect(none.err).toMatch(/No engine runs here/);

  const opened = zero(["open", "./my-game"]);
  expect(opened.code, opened.err).toBe(0);
  expect(JSON.parse(opened.out)).toMatchObject({
    reopened: true,
    world: { dir: folder },
    engine: { name: "My Game" },
  });
  const args = engineArgs(zero(["run", "return 1"]));
  expect(args).toEqual(expect.arrayContaining(["--offline", "--world-dir", folder]));
  // Opening it again while it runs starts nothing.
  const twice = zero(["open", "./my-game"]);
  expect(twice.code, twice.err).toBe(0);
  expect(JSON.parse(twice.out).engine).toMatchObject({ running: true });
  expect(JSON.parse(zero(["engines"]).out).local).toHaveLength(1);
  // By its name, the same game.
  expect(zero(["close"]).code).toBe(0);
  const byName = zero(["open", "My Game"]);
  expect(byName.code, byName.err).toBe(0);
  expect(engineArgs(zero(["run", "return 1"]))).toEqual(
    expect.arrayContaining(["--world-dir", folder]),
  );
  // The games this computer keeps, one file each.
  expect(readdirSync(join(dir, "data", "games"))).toEqual(["my-game.json"]);
  const game = JSON.parse(readFileSync(join(dir, "data", "games", "my-game.json"), "utf8"));
  expect(game).toEqual(expect.objectContaining({ id: "my-game", name: "My Game", dir: folder }));
}, 120_000);

it("zero open refuses a folder that is not there and flags that belong to a world in ZeroMind", () => {
  expect(zero(["new", "My Game", "--offline"]).code).toBe(0);
  expect(zero(["close"]).code).toBe(0);
  const missing = zero(["open", "./nothing-here"]);
  expect(missing.code).toBe(1);
  expect(missing.err).toContain(`There is no folder ${join(dir, "work", "nothing-here")}`);
  const branch = zero(["open", "./my-game", "--branch", "main"]);
  expect(branch.code).toBe(1);
  expect(branch.err).toContain(
    '--branch applies to a world in ZeroMind; "./my-game" is a game on this computer',
  );
  // A default folder never fills a folder that holds another's files.
  mkdirSync(join(dir, "work", "notes"));
  writeFileSync(join(dir, "work", "notes", "todo.txt"), "x");
  const taken = zero(["new", "Notes", "--offline"]);
  expect(taken.code).toBe(1);
  expect(taken.err).toContain("already holds files, and they are not a game this CLI made");
}, 120_000);
