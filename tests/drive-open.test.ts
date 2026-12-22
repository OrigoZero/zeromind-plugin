// `zero open <path>` for a path on the World Drive. A fake drive tree stands in
// for the mount: `<root>/zero/<world title>/<branch folder>/{committed,live}`, the root there named Zero
// with the `.zeromind-world.json` marker in the world folder. The resolver is
// checked on its own, and the command through the built CLI, which refuses or
// prints its target before any engine starts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { posix, win32, join, resolve } from "node:path";
import {
  assertOutsideDrive,
  driveOpenArgs,
  findDriveHit,
  realHost,
  type DriveHost,
} from "../src/drive-world";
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
    expect(findDriveHit(join(world, "main", "live", "scripts"))).toMatchObject({
      kind: "world",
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

  it("compares the scheme and host of the issuers without regard to case", () => {
    // A site's scheme and host are case-insensitive; a session file may hold either spelling.
    const upper = driveWorld(marker({ issuer: "https://OrigoZero.ai" }));
    expect(driveOpenArgs([upper], "https://origozero.ai")).toEqual([GUID]);
    expect(driveOpenArgs([world], "HTTPS://OrigoZero.AI/")).toEqual([GUID]);
    // The root of the drive compares the same way.
    const root = driveRoot(DRIVE_MARKER_TEXT("https://OrigoZero.ai"));
    expect(() => driveOpenArgs([root], "https://origozero.ai")).toThrow(
      /^[^]*is a World Drive, not a world\. /,
    );
    expect(() => driveOpenArgs([root], "https://origozero.ai")).not.toThrow(/signed in to/);
    // A different host is still a different ZeroMind.
    expect(() => driveOpenArgs([upper], "https://staging.example.com")).toThrow(
      /is a world in https:\/\/OrigoZero\.ai; this CLI is signed in to https:\/\/staging\.example\.com/,
    );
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
    expect(driveOpenArgs([join(dir, "nothing-here")], SIGNED_IN)).toBeUndefined();
  });
});

describe("a path in a branch folder with --play or --dry-run", () => {
  const live = () => join(world, "main", "live");

  it("is refused before the call, naming the branch and the world folder that opens", () => {
    for (const flag of ["--dry-run", "--play"]) {
      let message = "";
      try {
        driveOpenArgs([live(), flag], SIGNED_IN);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('branch folder "main"');
      expect(message).toContain(`${flag} opens a world's default branch only`);
      expect(message).toContain(`Pass the world folder ${world}`);
    }
  });

  it("is refused for an explicit --branch with them too, and open on the world folder without one", () => {
    expect(() => driveOpenArgs([world, "--branch", "dev", "--dry-run"], SIGNED_IN)).toThrow(
      /--branch dev names a branch, and --dry-run opens a world's default branch only/,
    );
    expect(driveOpenArgs([world, "--dry-run"], SIGNED_IN)).toEqual([GUID, "--dry-run"]);
    expect(driveOpenArgs([world, "--play", "--browser"], SIGNED_IN)).toEqual([
      GUID,
      "--play",
      "--browser",
    ]);
  });

  it("refuses --dry-run with a branch even when the play is one the CLI launches itself", () => {
    for (const managed of [["--headless"], ["--scenario", "ride"], ["--bin", "engine"]]) {
      expect(() => driveOpenArgs([live(), "--play", ...managed, "--dry-run"], SIGNED_IN)).toThrow(
        /--dry-run opens a world's default branch only/,
      );
    }
    expect(() => driveOpenArgs([live(), "--play", "--dry-run"], SIGNED_IN)).toThrow(
      /--play and --dry-run open a world's default branch only/,
    );
  });

  it("opens as before when the play is one the CLI launches itself", () => {
    expect(driveOpenArgs([live(), "--play", "--headless"], SIGNED_IN)).toEqual([
      GUID,
      "--play",
      "--headless",
      "--branch",
      "main",
    ]);
  });
});

describe("a file directly in the world folder", () => {
  it("names the world folder, which opens the default branch", () => {
    writeFileSync(join(world, "WORLD.txt"), "Cave Diver");
    expect(driveOpenArgs([join(world, "WORLD.txt")], SIGNED_IN)).toEqual([GUID]);
    expect(driveOpenArgs([join(world, ".zeromind-world.json"), "--headless"], SIGNED_IN)).toEqual([
      GUID,
      "--headless",
    ]);
  });

  it("is no branch folder when it is a folder that the marker does not list", () => {
    mkdirSync(join(world, "stray"));
    expect(() => driveOpenArgs([join(world, "stray")], SIGNED_IN)).toThrow(/Pass the world folder/);
  });
});

/** A drive on a platform whose path rules are `pathModule`'s, held in memory. */
function fakeHost(
  platform: NodeJS.Platform,
  pathModule: typeof posix,
  tree: { files: Record<string, string>; dirs: string[] },
  cwd: string,
  home = "/home/me",
): DriveHost {
  const fold = platform === "win32" || platform === "darwin";
  const key = (x: string) => {
    const n = pathModule.normalize(x).replace(/[\\/]+$/, "");
    return fold ? n.normalize("NFC").toLowerCase() : n;
  };
  const files = new Map(Object.entries(tree.files).map(([k, v]) => [key(k), v]));
  const dirs = new Set(tree.dirs.map(key));
  return {
    path: pathModule,
    platform,
    cwd: () => cwd,
    home: () => home,
    readText: (file) => {
      const text = files.get(key(file));
      if (text === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return text;
    },
    exists: (x) => files.has(key(x)) || dirs.has(key(x)),
    isDirectory: (x) => dirs.has(key(x)),
  };
}

describe("a path as Windows, macOS and other platforms write it", () => {
  const dirsOf = (root: string, sep: string) => [
    root,
    `${root}${sep}main`,
    `${root}${sep}main${sep}live`,
    `${root}${sep}main${sep}live${sep}scripts`,
    `${root}${sep}feature_x (2)`,
  ];
  const winTree = (root: string) => ({
    files: {
      [`${root}\\.zeromind-world.json`]: marker(),
      [`${root}\\WORLD.txt`]: "x",
      [`${root}\\main\\live\\scripts\\a.luau`]: "return 1",
    },
    dirs: dirsOf(root, "\\"),
  });

  it("takes backslashes, a drive root and any case of the branch folder", () => {
    const root = "D:\\Zero\\zero\\Cave Diver";
    const host = fakeHost("win32", win32, winTree(root), "C:\\work");
    expect(driveOpenArgs([`${root}\\main\\live\\scripts\\a.luau`], SIGNED_IN, host)).toEqual([
      GUID,
      "--branch",
      "main",
    ]);
    expect(driveOpenArgs([`${root}\\MAIN\\Live`], SIGNED_IN, host)).toEqual([
      GUID,
      "--branch",
      "main",
    ]);
    expect(driveOpenArgs([`d:/zero/zero/cave diver/Main`], SIGNED_IN, host)).toEqual([
      GUID,
      "--branch",
      "main",
    ]);
    expect(driveOpenArgs([`${root}\\WORLD.txt`], SIGNED_IN, host)).toEqual([GUID]);
  });

  it("finds the marker on a drive root, where there is nothing above to walk to", () => {
    const host = fakeHost(
      "win32",
      win32,
      {
        files: { "D:\\.zeromind-world.json": marker() },
        dirs: ["D:\\", "D:\\main"],
      },
      "C:\\work",
    );
    expect(driveOpenArgs(["D:\\main"], SIGNED_IN, host)).toEqual([GUID, "--branch", "main"]);
    expect(driveOpenArgs(["D:\\"], SIGNED_IN, host)).toEqual([GUID]);
  });

  it("takes a UNC path", () => {
    const root = "\\\\server\\share\\Zero\\zero\\Cave Diver";
    const host = fakeHost("win32", win32, winTree(root), "C:\\work");
    expect(driveOpenArgs([`${root}\\feature_x (2)`], SIGNED_IN, host)).toEqual([
      GUID,
      "--branch",
      "feature/x",
    ]);
    // Nothing above the share is walked to.
    const none = fakeHost(
      "win32",
      win32,
      { files: {}, dirs: ["\\\\server\\share\\a"] },
      "C:\\work",
    );
    expect(driveOpenArgs(["\\\\server\\share\\a"], SIGNED_IN, none)).toBeUndefined();
  });

  it("takes a relative path from a working folder inside the drive", () => {
    const root = "D:\\Zero\\zero\\Cave Diver";
    const host = fakeHost("win32", win32, winTree(root), `${root}\\main\\live`);
    expect(driveOpenArgs([".\\scripts"], SIGNED_IN, host)).toEqual([GUID, "--branch", "main"]);
    expect(driveOpenArgs(["..\\..\\feature_x (2)"], SIGNED_IN, host)).toEqual([
      GUID,
      "--branch",
      "feature/x",
    ]);
    expect(driveOpenArgs(["..\\.."], SIGNED_IN, host)).toEqual([GUID]);
  });

  describe("with the working folder inside a drive world, an argument that does not exist", () => {
    const root = "D:\\Zero\\zero\\Cave Diver";
    const win = () => fakeHost("win32", win32, winTree(root), `${root}\\main\\live`);
    const unix = () => {
      const base = "/mnt/drive/Zero/zero/Cave Diver";
      return fakeHost(
        "linux",
        posix,
        {
          files: { [`${base}/.zeromind-world.json`]: marker() },
          dirs: [base, `${base}/main`, `${base}/main/live`],
        },
        `${base}/main/live`,
      );
    };

    it("goes to the world lookup when it is a name, even one that holds a slash", () => {
      for (const name of ["AC/DC tribute", "owner/name", "Cave Diver", "~name", "...dots/x"]) {
        expect(driveOpenArgs([name, "--headless"], SIGNED_IN, unix())).toBeUndefined();
      }
      for (const name of ["acme\\tribute", "owner/name", "Cave Diver"]) {
        expect(driveOpenArgs([name], SIGNED_IN, win())).toBeUndefined();
      }
    });

    it("is a path of the drive world when it is written as one, and is said not to exist", () => {
      for (const given of [
        "./missing",
        "../missing",
        "/mnt/drive/Zero/zero/Cave Diver/main/missing",
      ])
        expect(() => driveOpenArgs([given], SIGNED_IN, unix())).toThrow(
          /does not exist, in the world folder/,
        );
      for (const given of [
        ".\\missing",
        "..\\missing",
        "D:\\Zero\\zero\\Cave Diver\\main\\missing",
      ])
        expect(() => driveOpenArgs([given], SIGNED_IN, win())).toThrow(
          /does not exist, in the world folder/,
        );
    });

    it("takes the backslash forms as paths only where the platform's separator is a backslash", () => {
      // On posix `.\x` is a name.
      for (const name of [".\\x", "..\\x", "~\\x"])
        expect(driveOpenArgs([name], SIGNED_IN, unix())).toBeUndefined();
      expect(() => driveOpenArgs([".\\x"], SIGNED_IN, win())).toThrow(
        /does not exist, in the world folder/,
      );
    });

    it("takes a missing ~, ~/x and ~\\x as paths, from the home folder of the host", () => {
      const base = "/mnt/drive/Zero/zero/Cave Diver";
      const home = fakeHost(
        "linux",
        posix,
        { files: { [`${base}/.zeromind-world.json`]: marker() }, dirs: [base, `${base}/main`] },
        "/work",
        base,
      );
      expect(() => driveOpenArgs(["~"], SIGNED_IN, home)).not.toThrow();
      expect(driveOpenArgs(["~"], SIGNED_IN, home)).toEqual([GUID]);
      expect(() => driveOpenArgs(["~/x"], SIGNED_IN, home)).toThrow(
        /does not exist, in the world folder/,
      );
      const winHome = fakeHost("win32", win32, winTree(root), "C:\\work", root);
      expect(() => driveOpenArgs(["~\\x"], SIGNED_IN, winHome)).toThrow(
        /does not exist, in the world folder/,
      );
      expect(() => driveOpenArgs(["~/x"], SIGNED_IN, winHome)).toThrow(
        /does not exist, in the world folder/,
      );
      // A bare ~ whose folder is not there is a missing path of the drive world.
      const gone = fakeHost(
        "linux",
        posix,
        { files: { [`${base}/.zeromind-world.json`]: marker() }, dirs: [base] },
        "/work",
        `${base}/gone`,
      );
      expect(() => driveOpenArgs(["~"], SIGNED_IN, gone)).toThrow(
        /does not exist, in the world folder/,
      );
      // Home outside any drive world: a missing path of it is no drive path.
      const outside = fakeHost(
        "linux",
        posix,
        { files: {}, dirs: ["/home/me"] },
        "/work",
        "/home/me",
      );
      expect(driveOpenArgs(["~/x"], SIGNED_IN, outside)).toBeUndefined();
    });

    it("is a path of a UNC share when it is written as one", () => {
      const unc = "\\\\server\\share\\Zero\\zero\\Cave Diver";
      const host = fakeHost("win32", win32, winTree(unc), "C:\\work");
      expect(() => driveOpenArgs([`${unc}\\main\\missing`], SIGNED_IN, host)).toThrow(
        /does not exist, in the world folder/,
      );
    });
  });

  it("expands ~ with the home folder of the host", () => {
    const root = "C:\\Users\\me\\Drive\\Zero\\zero\\Cave Diver";
    const host = fakeHost("win32", win32, winTree(root), "C:\\work", "C:\\Users\\me");
    expect(driveOpenArgs(["~\\Drive\\Zero\\zero\\Cave Diver\\main"], SIGNED_IN, host)).toEqual([
      GUID,
      "--branch",
      "main",
    ]);
    expect(driveOpenArgs(["~/Drive/Zero/zero/Cave Diver"], SIGNED_IN, host)).toEqual([GUID]);
  });

  it.runIf(process.platform === "win32")(
    "takes USERPROFILE for ~ when HOME is unset on Windows",
    () => {
      const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      try {
        delete process.env.HOME;
        process.env.USERPROFILE = "C:\\Users\\someone";
        expect(realHost.home()).toBe("C:\\Users\\someone");
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    },
  );

  it("keeps case on a case-sensitive platform and folds case and Unicode form on macOS and Windows", () => {
    const root = "/mnt/drive/Zero/zero/Cave Diver";
    const cafe = "caf\u00e9";
    const tree = {
      files: {
        [`${root}/.zeromind-world.json`]: marker({
          branches: { main: "main", [cafe]: "cafe-branch" },
        }),
      },
      dirs: [root, `${root}/main`, `${root}/MAIN`, `${root}/${cafe}`],
    };
    const linux = fakeHost("linux", posix, tree, "/work");
    expect(() => driveOpenArgs([`${root}/MAIN`], SIGNED_IN, linux)).toThrow(/not a branch folder/);
    const mac = fakeHost("darwin", posix, tree, "/work");
    expect(driveOpenArgs([`${root}/MAIN`], SIGNED_IN, mac)).toEqual([GUID, "--branch", "main"]);
    expect(driveOpenArgs([`${root}/CAFE\u0301`], SIGNED_IN, mac)).toEqual([
      GUID,
      "--branch",
      "cafe-branch",
    ]);
  });

  it("refuses names that differ only by case when the drive names two folders so", () => {
    const root = "D:\\W";
    const host = fakeHost(
      "win32",
      win32,
      {
        files: { [`${root}\\.zeromind-world.json`]: marker({ branches: { Dev: "a", dev: "b" } }) },
        dirs: [root, `${root}\\Dev`],
      },
      "C:\\work",
    );
    expect(() => driveOpenArgs([`${root}\\DEV`], SIGNED_IN, host)).toThrow(
      /more than one branch folder/,
    );
    expect(driveOpenArgs([`${root}\\Dev`], SIGNED_IN, host)).toEqual([GUID, "--branch", "a"]);
  });
});

describe("what zero open <path> checks and when", () => {
  it("reads the signed-in ZeroMind only once a world is found", () => {
    const plain = join(dir, "work", "my-game");
    mkdirSync(plain, { recursive: true });
    const damaged = () => {
      throw new Error("session.json is not valid JSON");
    };
    expect(driveOpenArgs([plain], damaged)).toBeUndefined();
    expect(driveOpenArgs(["My Game"], damaged)).toBeUndefined();
    expect(driveOpenArgs([GUID], damaged)).toBeUndefined();
    expect(() => driveOpenArgs([world], damaged)).toThrow(/not valid JSON/);
  });

  it("says a path of a drive world that is not there does not exist, and where to go instead", () => {
    const missing = join(world, "main", "not-there");
    expect(() => driveOpenArgs([missing], SIGNED_IN)).toThrow(
      new RegExp(
        `does not exist, in the world folder .*Cave Diver. Check the path, or run zero open`,
      ),
    );
  });

  it("refuses --branch with no branch after it, naming the flag", () => {
    expect(() => driveOpenArgs([join(world, "main"), "--branch"], SIGNED_IN)).toThrow(
      /--branch takes a branch name/,
    );
  });

  it("says in every refusal what to do next", () => {
    expect(() => driveOpenArgs([join(world, "main"), "--branch", "x"], SIGNED_IN)).toThrow(
      /Drop --branch/,
    );
    const godot = driveWorld(marker({ runtime: "godot" }));
    expect(() => driveOpenArgs([godot], SIGNED_IN)).toThrow(
      /Open a world in the drive's zero folder, or open this one with the tools of godot/,
    );
    const other = driveWorld(marker({ issuer: "https://staging.example.com" }));
    // zero login takes no issuer and does not keep one: the variable names the ZeroMind in the
    // shell that sets it, so both shells' forms are given and it stays set for zero open.
    let refusal = "";
    try {
      driveOpenArgs([other], SIGNED_IN);
    } catch (error) {
      refusal = (error as Error).message;
    }
    expect(refusal).toContain("export ZEROMIND_ISSUER=https://staging.example.com");
    expect(refusal).toContain('$env:ZEROMIND_ISSUER = "https://staging.example.com"');
    expect(refusal).toMatch(/run zero login/);
    expect(refusal).toMatch(/every shell that runs zero open/);
    expect(refusal).toMatch(/or open a world of https:\/\/origozero\.ai\.$/);
    // Not the bare "Run zero login for <issuer>", which is no command.
    expect(refusal).not.toMatch(/Run zero login for|Sign in to .* with ZEROMIND_ISSUER=\S+ zero login/);
    const broken = driveWorld("{");
    expect(() => driveOpenArgs([broken], SIGNED_IN)).toThrow(/restart the drive/);
  });
});

const DRIVE_MARKER_TEXT = (issuer = SIGNED_IN) =>
  JSON.stringify({ kind: "zeromind-drive", issuer });

/** The mount's root, whose `.zeromind-drive.json` the drive writes. */
function driveRoot(markerText = DRIVE_MARKER_TEXT()): string {
  const root = join(dir, "Zero");
  mkdirSync(join(root, "zero"), { recursive: true });
  writeFileSync(join(root, ".zeromind-drive.json"), markerText);
  return root;
}

/**
 * The grep a refusal offers for finding a world by its title: a pattern the
 * WORLD.txt files hold, and a path with forward slashes, which every shell takes.
 */
const grepHint = (root: string): string =>
  `grep -l "Title: <title>" "${root.replace(/\\/g, "/")}"/zero/*/WORLD.txt`;

/** Whether `dir` is `path` or one of its ancestors, by whole path segments. */
function isAncestorOrSelf(dir: string, path: string, pathModule: typeof posix): boolean {
  const between = pathModule.relative(dir, path);
  return between === "" || (!between.startsWith("..") && !pathModule.isAbsolute(between));
}

describe("the root of the drive, and any folder above the worlds", () => {
  const refused = /is a World Drive, not a world/;

  it("is refused for the root and the runtime folder, naming the root and where a world is", () => {
    const root = driveRoot();
    for (const path of [root, join(root, "zero")]) {
      let message = "";
      try {
        driveOpenArgs([path, "--headless"], SIGNED_IN);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(refused);
      expect(message).toContain(root);
      expect(message).toContain(join(root, "zero", "<world>"));
      expect(message).not.toContain("<runtime>");
      expect(message).toContain(grepHint(root));
    }
  });

  it("is refused in every form zero open takes the path: --world, flags before it, a missing path", () => {
    const root = driveRoot();
    expect(() => driveOpenArgs(["--world", root], SIGNED_IN)).toThrow(refused);
    expect(() => driveOpenArgs(["--width", "640", root, "--native"], SIGNED_IN)).toThrow(refused);
    expect(() => driveOpenArgs([join(root, "zero", "Nothing Here")], SIGNED_IN)).toThrow(refused);
    expect(() => driveOpenArgs([root, "--play", "--dry-run"], SIGNED_IN)).toThrow(refused);
  });

  it("leaves a world of the drive to the world flow, the world's marker coming first", () => {
    const root = driveRoot();
    // The tree's world folder is below the root.
    expect(world.startsWith(root)).toBe(true);
    expect(driveOpenArgs([world], SIGNED_IN)).toEqual([GUID]);
  });

  it("applies the issuer rule: a root of another ZeroMind is refused, naming both", () => {
    const root = driveRoot(DRIVE_MARKER_TEXT("https://staging.example.com"));
    expect(() => driveOpenArgs([root], SIGNED_IN)).toThrow(
      /World Drive of https:\/\/staging\.example\.com, not a world; this CLI is signed in to https:\/\/origozero\.ai, and the worlds of this drive open when it is signed in to https:\/\/staging\.example\.com\. Open a world folder/,
    );
    // Logging in does not open the root, so no login command is offered.
    expect(() => driveOpenArgs([root], SIGNED_IN)).not.toThrow(/zero login/);
    driveRoot();
    expect(() => driveOpenArgs([root], "https://origozero.ai/")).toThrow(refused);
  });

  it("names the zero folder, not a <runtime> placeholder, in what to open for a game kept in the drive", () => {
    const root = driveRoot();
    expect(() => assertOutsideDrive(join(root, "zero", "mygame"))).toThrow(
      `open a world folder ${join(root, "zero", "<world>")} with zero open`,
    );
  });

  it("is refused too when the marker is damaged, in one message that says what to open", () => {
    for (const text of ['{"kind":"other"}', "{ not json", '{"kind":"zeromind-drive"}']) {
      const root = driveRoot(text);
      let message = "";
      try {
        driveOpenArgs([join(root, "zero")], SIGNED_IN);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain(
        `${join(root, ".zeromind-drive.json")} is not a valid World Drive marker`,
      );
      expect(message).toContain(
        `${root} holds it, so ${root} is the root of a World Drive, not a world`,
      );
      expect(message).toContain(
        `Open a world folder ${join(root, "zero", "<world>")} instead`,
      );
      expect(message).toContain(grepHint(root));
      expect(message).not.toMatch(/does not name|is in a World Drive/);
    }
  });

  it("is refused when the signed-in ZeroMind cannot be read, with the plain wording", () => {
    const root = driveRoot();
    expect(() =>
      driveOpenArgs([root], () => {
        throw new Error("session file damaged");
      }),
    ).toThrow(refused);
  });

  describe("as Windows, UNC and macOS write it", () => {
    const winRoot = "D:\\Zero";
    const winDrive = (root: string, cwd = "C:\\work") =>
      fakeHost(
        "win32",
        win32,
        {
          files: {
            [`${root}\\.zeromind-drive.json`]: DRIVE_MARKER_TEXT(),
            [`${root}\\zero\\Cave Diver\\.zeromind-world.json`]: marker(),
          },
          dirs: [
            root,
            `${root}\\zero`,
            `${root}\\zero\\Cave Diver`,
            `${root}\\zero\\Cave Diver\\main`,
          ],
        },
        cwd,
      );

    it("refuses the drive root, a drive letter alone, the runtime folder and a trailing backslash", () => {
      const host = winDrive(winRoot);
      for (const path of [
        "D:\\Zero",
        "D:\\Zero\\",
        "D:/Zero",
        "d:\\zero",
        "D:\\Zero\\zero",
        "D:\\Zero\\zero\\",
      ])
        expect(() => driveOpenArgs([path], SIGNED_IN, host)).toThrow(
          /is a World Drive, not a world/,
        );
    });

    it("names the root with backslashes", () => {
      const host = winDrive(winRoot);
      expect(() => driveOpenArgs(["D:\\Zero\\zero"], SIGNED_IN, host)).toThrow(
        /D:\\Zero\\zero\\<world>[\s\S]*grep -l "Title: <title>" "D:\/Zero"\/zero\/\*\/WORLD\.txt\./,
      );
    });

    it("quotes the root in the grep hint, so a root with a space, a parenthesis or a $ is one argument", () => {
      const spaced = "D:\\My $Drive (x86)\\Zero";
      const host = winDrive(spaced);
      expect(() => driveOpenArgs([spaced], SIGNED_IN, host)).toThrow(
        'grep -l "Title: <title>" "D:/My \\$Drive (x86)/Zero"/zero/*/WORLD.txt.',
      );
    });

    it("refuses a drive that is a whole volume (D:\\ holds the marker)", () => {
      const host = fakeHost(
        "win32",
        win32,
        { files: { "D:\\.zeromind-drive.json": DRIVE_MARKER_TEXT() }, dirs: ["D:\\", "D:\\zero"] },
        "C:\\work",
      );
      expect(() => driveOpenArgs(["D:\\zero"], SIGNED_IN, host)).toThrow(/is a World Drive/);
      expect(() => driveOpenArgs(["D:\\"], SIGNED_IN, host)).toThrow(/is a World Drive/);
    });

    it("refuses a UNC root and a path from a working folder at the root", () => {
      const unc = "\\\\server\\share\\Zero";
      expect(() => driveOpenArgs([`${unc}\\zero`], SIGNED_IN, winDrive(unc))).toThrow(
        /is a World Drive/,
      );
      const host = winDrive(winRoot, winRoot);
      expect(() => driveOpenArgs([".\\zero"], SIGNED_IN, host)).toThrow(/is a World Drive/);
      expect(() =>
        driveOpenArgs(["..\\Zero"], SIGNED_IN, winDrive(winRoot, "D:\\Zero\\zero")),
      ).toThrow(/is a World Drive/);
    });

    it("keeps opening a world below the root", () => {
      expect(
        driveOpenArgs(["D:\\Zero\\zero\\Cave Diver\\main"], SIGNED_IN, winDrive(winRoot)),
      ).toEqual([GUID, "--branch", "main"]);
    });

    it("refuses on macOS paths with case differences", () => {
      const host = fakeHost(
        "darwin",
        posix,
        {
          files: { "/Volumes/Zero/.zeromind-drive.json": DRIVE_MARKER_TEXT() },
          dirs: ["/Volumes/Zero", "/Volumes/Zero/zero"],
        },
        "/work",
      );
      expect(() => driveOpenArgs(["/volumes/zero/ZERO"], SIGNED_IN, host)).toThrow(
        /is a World Drive/,
      );
    });
  });

  it("reads only the markers of the path's ancestors, and lists nothing", () => {
    const read: string[] = [];
    const base = fakeHost(
      "linux",
      posix,
      {
        files: { "/mnt/drive/.zeromind-drive.json": DRIVE_MARKER_TEXT() },
        dirs: ["/mnt/drive", "/mnt/drive/zero", "/mnt/drive/zero/some world"],
      },
      "/work",
    );
    const host = { ...base, readText: (f: string) => (read.push(f), base.readText(f)) };
    expect(() => driveOpenArgs(["/mnt/drive/zero/some world"], SIGNED_IN, host)).toThrow(
      /is a World Drive/,
    );
    const names = new Set(read.map((f) => posix.basename(f)));
    expect([...names].sort()).toEqual([".zeromind-drive.json", ".zeromind-world.json"]);
    // Each file read sits in a folder that is the path or one of its ancestors.
    for (const f of read)
      expect(isAncestorOrSelf(posix.dirname(f), "/mnt/drive/zero/some world", posix)).toBe(true);
  });

  it("counts a folder as an ancestor only at a separator: D:\\drive2 is not under D:\\drive", () => {
    expect(isAncestorOrSelf("D:\\drive", "D:\\drive\\x\\y", win32)).toBe(true);
    expect(isAncestorOrSelf("D:\\drive", "D:\\drive", win32)).toBe(true);
    expect(isAncestorOrSelf("D:\\", "D:\\drive", win32)).toBe(true);
    expect(isAncestorOrSelf("D:\\drive", "D:\\drive2\\x", win32)).toBe(false);
    expect(isAncestorOrSelf("/mnt/drive/zero/some", "/mnt/drive/zero/some world", posix)).toBe(
      false,
    );
  });

  it("walks no further than the path's own ancestors: a drive marker in D:\\drive does not reach D:\\drive2", () => {
    const read: string[] = [];
    const base = fakeHost(
      "win32",
      win32,
      {
        files: { "D:\\drive\\.zeromind-drive.json": DRIVE_MARKER_TEXT() },
        dirs: ["D:\\drive", "D:\\drive2", "D:\\drive2\\x"],
      },
      "C:\\work",
    );
    const host = { ...base, readText: (f: string) => (read.push(f), base.readText(f)) };
    expect(driveOpenArgs(["D:\\drive2\\x"], SIGNED_IN, host)).toBeUndefined();
    for (const f of read)
      expect(isAncestorOrSelf(win32.dirname(f), "D:\\drive2\\x", win32)).toBe(true);
    expect(read.some((f) => f.toLowerCase().startsWith("d:\\drive\\"))).toBe(false);
  });
});

describe("a game kept on this computer", () => {
  it("is never started inside the drive: not at the root, not in a runtime folder, not in a world", () => {
    const root = driveRoot();
    for (const path of [
      join(root, "game"),
      join(root, "zero", "game"),
      join(world, "main", "game"),
      root,
      world,
    ]) {
      expect(() => assertOutsideDrive(path)).toThrow(/inside a World Drive|is a World Drive/);
    }
  });

  it("is made anywhere else, as before", () => {
    driveRoot();
    expect(() => assertOutsideDrive(join(dir, "work", "game"))).not.toThrow();
  });

  it("says in each command's own terms where to put it instead", () => {
    const root = driveRoot();
    expect(() => assertOutsideDrive(join(root, "game"), undefined, "reopen")).toThrow(
      /Move the game's folder outside the drive/,
    );
    expect(() => assertOutsideDrive(join(root, "game"), undefined, "reopen")).not.toThrow(/--dir/);
    expect(() => assertOutsideDrive(join(root, "game"))).toThrow(
      /--dir <folder outside the drive>/,
    );
  });

  it("takes Windows forms", () => {
    const host = fakeHost(
      "win32",
      win32,
      { files: { "D:\\Zero\\.zeromind-drive.json": DRIVE_MARKER_TEXT() }, dirs: ["D:\\Zero"] },
      "C:\\work",
    );
    expect(() => assertOutsideDrive("D:\\Zero\\mygame", host)).toThrow(/inside a World Drive/);
    expect(() => assertOutsideDrive("C:\\work\\mygame", host)).not.toThrow();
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
  const zero = (args: string[], cwd = join(dir, "work")) => {
    const ran = spawnSync(process.execPath, [CLI, ...args], {
      env,
      cwd,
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

  it("refuses a branch folder with --dry-run before any call, and names the world folder to pass", () => {
    const ran = zero(["open", join(world, "main", "live"), "--dry-run"]);
    expect(ran.code).toBe(1);
    expect(ran.err).toContain("--dry-run opens a world's default branch only");
    expect(ran.err).toContain(`Pass the world folder ${world}`);
    expect(ran.err).not.toMatch(/unknown flag/);
  });

  it("refuses --play --headless --dry-run in a branch folder before any call, as --dry-run still previews", () => {
    const ran = zero(["open", join(world, "main", "live"), "--play", "--headless", "--dry-run"]);
    expect(ran.code).toBe(1);
    expect(ran.err).toContain("--dry-run opens a world's default branch only");
    expect(ran.err).toContain(`Pass the world folder ${world}`);
  });

  it("opens an ordinary folder as before when the session file is damaged", () => {
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config", "session.json"), "{ not json");
    const { ZEROMIND_ISSUER: _kept, ...withoutIssuer } = env;
    env = withoutIssuer;
    const plain = join(dir, "work", "game");
    mkdirSync(plain, { recursive: true });
    const ran = zero(["open", plain]);
    expect(ran.err).not.toMatch(/not valid JSON/);
    // A world of the drive does need the signed-in ZeroMind, so the damage is named there.
    const driven = zero(["open", world]);
    expect(driven.code).toBe(1);
    expect(driven.err).toMatch(/not valid JSON/);
  });

  it("refuses the root of the drive and its runtime folder, and starts no game there", () => {
    const root = driveRoot();
    for (const path of [root, join(root, "zero")]) {
      const ran = zero(["open", path]);
      expect(ran.code).toBe(1);
      expect(ran.err).toBe(
        `zeromind: ${root} is a World Drive, not a world. Open a world folder ${join(root, "zero", "<world>")} instead, found by its title or with ${grepHint(root)}.\n`,
      );
    }
  });

  it("refuses zero new inside the drive, with --dir or from a working folder in it", () => {
    const root = driveRoot();
    const withDir = zero(["new", "Inside", "--offline", "--dir", join(root, "zero", "inside")]);
    expect(withDir.code).toBe(1);
    expect(withDir.err).toMatch(/inside a World Drive/);
    expect(existsSync(join(root, "zero", "inside"))).toBe(false);
    const fromInside = zero(["new", "Inside", "--offline"], join(root, "zero"));
    expect(fromInside.code).toBe(1);
    expect(fromInside.err).toMatch(/inside a World Drive/);
    expect(existsSync(join(root, "zero", "inside"))).toBe(false);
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

describe("what the docs say of the drive's folders", () => {
  const layout = "`<root>/<runtime>/<world title>/<branch folder>/{committed,live}`";
  const root = "by default `%USERPROFILE%\\Zero`";
  const docs: Record<string, string> = {
    "README.md": "README.md",
    "the skill": "agent-skill/zero-engine/SKILL.md",
    "its ChatGPT copy": "dist-publishing/chatgpt-plugin/skills/zero-engine/SKILL.md",
    "its Grok copy": "dist-publishing/grok-plugin/skills/zero-engine/SKILL.md",
  };

  for (const [name, file] of Object.entries(docs)) {
    it(`${name} gives <root> one meaning: the drive's folder, holding the runtime folders`, () => {
      const text = readFileSync(resolve(file), "utf8");
      expect(text).toContain(layout);
      expect(text).toContain(root);
      expect(text).not.toContain("<root>/Zero/");
    });

    it(`${name} gives a grep with the root quoted`, () => {
      const text = readFileSync(resolve(file), "utf8");
      expect(text).toContain('grep -l "Title: <title>" "<root>"/zero/*/WORLD.txt');
    });
  }

  it("the resolver's header gives the same layout", () => {
    const text = readFileSync(resolve("src/drive-world.ts"), "utf8");
    expect(text).toContain("`<root>/<runtime>/<world title>/<branch folder>/{committed,live}`");
    expect(text).not.toContain("<root>/Zero/");
  });
});
