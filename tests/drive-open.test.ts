// `zero open <path>` for a path on the World Drive. A fake drive tree stands in
// for the mount: `<root>/Zero/zero/<world title>/<branch folder>/{committed,live}`
// with the `.zeromind-world.json` marker in the world folder. The resolver is
// checked on its own, and the command through the built CLI, which refuses or
// prints its target before any engine starts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { driveOpenArgs, findDriveWorld } from "../src/drive-world";
import { localOpenTarget } from "../src/cli-reopen";

const CLI = resolve("dist/index.js");
const GUID = "11111111-2222-4333-8444-555555555555";
const SIGNED_IN = "https://origozero.ai";

let dir: string;
let world: string;

function marker(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    guid: GUID,
    title: "Cave Diver",
    runtime: "zero",
    api: "https://api.origozero.ai",
    issuer: "https://origozero.ai",
    branches: { main: "main", "feature_x (2)": "feature/x" },
    ...extra,
  });
}

/** A drive world folder with a `main` and a sanitised `feature_x (2)` branch folder. */
function driveWorld(markerText = marker()): string {
  const folder = join(dir, "Zero", "zero", "Cave Diver");
  for (const branch of ["main", "feature_x (2)"])
    for (const side of ["committed", "live"])
      mkdirSync(join(folder, branch, side, "scripts"), { recursive: true });
  writeFileSync(join(folder, ".zeromind-world.json"), markerText);
  writeFileSync(join(folder, "main", "live", "scripts", "a.luau"), "return 1");
  return folder;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-drive-open-"));
  world = driveWorld();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("a path on the drive", () => {
  it("in live/ opens the world on the branch of its branch folder", () => {
    const path = join(world, "main", "live", "scripts", "a.luau");
    expect(driveOpenArgs([path, "--headless"], SIGNED_IN)).toEqual([
      GUID,
      "--headless",
      "--branch",
      "main",
    ]);
  });

  it("in committed/ opens the world on the branch of its branch folder", () => {
    const path = join(world, "feature_x (2)", "committed");
    expect(driveOpenArgs([path, "--native"], SIGNED_IN)).toEqual([
      GUID,
      "--native",
      "--branch",
      "feature/x",
    ]);
  });

  it("at the branch folder opens that branch, the branch's real name not the folder's", () => {
    expect(driveOpenArgs([join(world, "feature_x (2)")], SIGNED_IN)).toEqual([
      GUID,
      "--branch",
      "feature/x",
    ]);
  });

  it("at the world folder opens the default branch, with no --branch", () => {
    expect(driveOpenArgs([world, "--headless", "--width", "800"], SIGNED_IN)).toEqual([
      GUID,
      "--headless",
      "--width",
      "800",
    ]);
  });

  it("finds the path after flags that take a value, and keeps every flag", () => {
    const path = join(world, "main", "live");
    expect(
      driveOpenArgs(["--width", "640", "--height", "480", path, "--headless"], SIGNED_IN),
    ).toEqual(["--width", "640", "--height", "480", GUID, "--headless", "--branch", "main"]);
  });

  it("is taken for the world flow, not for a game made on this computer", () => {
    // An ordinary folder is a local game target; the drive path is resolved first.
    expect(localOpenTarget([join(world, "main")])).toBeDefined();
    const rewritten = driveOpenArgs([join(world, "main")], SIGNED_IN)!;
    expect(localOpenTarget(rewritten)).toBeUndefined();
  });

  it("reads only the marker file at each level, and no listing", () => {
    expect(findDriveWorld(join(world, "main", "live", "scripts"))).toMatchObject({
      worldDir: world,
      branchFolder: "main",
    });
  });

  it("ignores every field of the marker but guid, runtime, issuer and branches", () => {
    const rich = driveWorld(
      marker({
        description: "A cave",
        tags: ["cave", "dive"],
        category: "game",
        visibility: "public",
        owner: { id: "u1", name: "someone" },
        cover: { url: "https://cdn.example/c.png", width: 10, height: 20 },
        header: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: 1765000000,
        future_field: { nested: [1, 2, 3] },
      }),
    );
    expect(driveOpenArgs([join(rich, "main", "live")], SIGNED_IN)).toEqual([
      GUID,
      "--branch",
      "main",
    ]);
  });
});

describe("a path the drive world refuses", () => {
  it("names the folder and the branch folders it knows when the branch folder is unknown", () => {
    mkdirSync(join(world, "stray", "live"), { recursive: true });
    expect(() => driveOpenArgs([join(world, "stray", "live")], SIGNED_IN)).toThrow(
      /"?stray"? is not a branch folder[\s\S]*"main", "feature_x \(2\)"/,
    );
  });

  it("refuses a world whose runtime is not zero, naming the runtime", () => {
    const godot = driveWorld(marker({ runtime: "godot" }));
    expect(() => driveOpenArgs([join(godot, "main")], SIGNED_IN)).toThrow(
      /runs on godot; zero open starts Zero engines/,
    );
  });

  it("refuses a world in another ZeroMind, naming both", () => {
    const other = driveWorld(marker({ issuer: "https://staging.example.com" }));
    expect(() => driveOpenArgs([join(other, "main")], SIGNED_IN)).toThrow(
      /https:\/\/staging\.example\.com[\s\S]*signed in to https:\/\/origozero\.ai/,
    );
  });

  it("compares the issuer exactly, ignoring only a trailing slash, and the api as information only", () => {
    expect(driveOpenArgs([world], "https://origozero.ai/")).toEqual([GUID]);
    // The API host of the same ZeroMind is no match for the issuer.
    expect(() => driveOpenArgs([world], "https://api.origozero.ai")).toThrow(
      /signed in to https:\/\/api\.origozero\.ai/,
    );
    // A local stack: its issuer and its api sit on different ports.
    const local = driveWorld(
      marker({ issuer: "http://127.0.0.1:3000/", api: "http://127.0.0.1:3001" }),
    );
    expect(driveOpenArgs([local], "http://127.0.0.1:3000")).toEqual([GUID]);
    expect(() => driveOpenArgs([local], "http://127.0.0.1:3001")).toThrow(
      /is a world in http:\/\/127\.0\.0\.1:3000/,
    );
    // No api in the marker is no matter.
    const noApi = driveWorld(marker({ api: undefined }));
    expect(driveOpenArgs([noApi], SIGNED_IN)).toEqual([GUID]);
  });

  it("refuses a marker with no issuer, naming the file", () => {
    const noIssuer = driveWorld(marker({ issuer: undefined }));
    expect(() => driveOpenArgs([noIssuer], SIGNED_IN)).toThrow(
      /\.zeromind-world\.json does not name a world \(it needs guid, runtime, issuer and branches\)/,
    );
  });

  it("refuses --branch that names another branch than the path's branch folder, naming both", () => {
    const path = join(world, "main", "live");
    expect(() => driveOpenArgs([path, "--branch", "feature/x"], SIGNED_IN)).toThrow(
      /--branch feature\/x[\s\S]*"main"/,
    );
  });

  it("accepts --branch that agrees with the path, and one given with the world folder", () => {
    expect(driveOpenArgs([join(world, "main"), "--branch", "main"], SIGNED_IN)).toEqual([
      GUID,
      "--branch",
      "main",
    ]);
    expect(driveOpenArgs([world, "--branch", "feature/x"], SIGNED_IN)).toEqual([
      GUID,
      "--branch",
      "feature/x",
    ]);
  });

  it("refuses a marker that does not name a world", () => {
    const broken = driveWorld(JSON.stringify({ guid: GUID }));
    expect(() => driveOpenArgs([broken], SIGNED_IN)).toThrow(/does not name a world/);
  });
});

describe("a path that is not on the drive", () => {
  it("with no marker above it keeps every other behaviour", () => {
    const plain = join(dir, "work", "my-game", "live");
    mkdirSync(plain, { recursive: true });
    expect(driveOpenArgs([plain], SIGNED_IN)).toBeUndefined();
    expect(driveOpenArgs([join(dir, "work", "my-game")], SIGNED_IN)).toBeUndefined();
    expect(localOpenTarget([plain])).toBe(plain);
  });

  it("is left alone for a guid, a name, a URL and a path that is not there", () => {
    expect(driveOpenArgs([GUID], SIGNED_IN)).toBeUndefined();
    expect(driveOpenArgs(["Cave Diver"], SIGNED_IN)).toBeUndefined();
    expect(driveOpenArgs([`zero://open?world=${GUID}`], SIGNED_IN)).toBeUndefined();
    expect(driveOpenArgs([join(world, "main", "not-there")], SIGNED_IN)).toBeUndefined();
    expect(driveOpenArgs([join(dir, "nothing-here")], SIGNED_IN)).toBeUndefined();
  });
});

describe("zero open <path> through the CLI", () => {
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    // An engine that cannot start: a drive folder taken for a game would fail loudly, never launch.
    const engine = join(dir, "engine");
    writeFileSync(engine, `#!${process.execPath}\nprocess.exit(1);\n`);
    chmodSync(engine, 0o755);
    mkdirSync(join(dir, "work"), { recursive: true });
    env = {
      PATH: process.env.PATH,
      HOME: dir,
      ZERO_DATA_DIR: join(dir, "data"),
      ZEROMIND_CONFIG_DIR: join(dir, "config"),
      ZEROMIND_ISSUER: SIGNED_IN,
      ZERO_ENGINE_BIN: engine,
    };
  });
  const zero = (args: string[]) => {
    const ran = spawnSync(process.execPath, [CLI, ...args], {
      env,
      cwd: join(dir, "work"),
      encoding: "utf8",
      timeout: 60_000,
    });
    return { code: ran.status, out: ran.stdout, err: ran.stderr };
  };

  it("takes the world folder for the world flow, which asks for a sign-in as zero open <guid> does", () => {
    const ran = zero(["open", world, "--dry-run", "--browser"]);
    const byGuid = zero(["open", GUID, "--dry-run", "--browser"]);
    expect(ran.code).toBe(1);
    expect(ran.err).toBe(byGuid.err);
    expect(ran.err).toMatch(/zero login/);
    expect(ran.err).not.toMatch(/game on this computer/);
  });

  it("refuses an unknown branch folder, a runtime that is not zero, and another ZeroMind", () => {
    mkdirSync(join(world, "stray"), { recursive: true });
    const stray = zero(["open", join(world, "stray"), "--dry-run"]);
    expect(stray.code).toBe(1);
    expect(stray.err).toMatch(/not a branch folder/);

    const godot = driveWorld(marker({ runtime: "godot" }));
    const refusedRuntime = zero(["open", godot, "--dry-run"]);
    expect(refusedRuntime.code).toBe(1);
    expect(refusedRuntime.err).toMatch(/runs on godot; zero open starts Zero engines/);

    const other = driveWorld(marker({ issuer: "https://staging.example.com" }));
    const refusedApi = zero(["open", other, "--dry-run"]);
    expect(refusedApi.code).toBe(1);
    expect(refusedApi.err).toMatch(/staging\.example\.com[\s\S]*origozero\.ai/);
  });

  it("refuses --branch that conflicts with the path", () => {
    const ran = zero(["open", join(world, "main", "live"), "--branch", "feature/x", "--dry-run"]);
    expect(ran.code).toBe(1);
    expect(ran.err).toMatch(/--branch feature\/x[\s\S]*"main"/);
  });

  it("leaves an ordinary nested folder to the local game flow", () => {
    const plain = join(dir, "work", "game", "live");
    mkdirSync(plain, { recursive: true });
    const ran = zero(["open", plain]);
    // Taken for a game on this computer, whose engine cannot start here.
    expect(ran.err).not.toMatch(/branch folder|World Drive|runs on/);
    expect(ran.err).not.toMatch(/Unexpected open argument/);
  });
});
