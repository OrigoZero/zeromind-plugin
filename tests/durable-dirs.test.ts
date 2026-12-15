import { afterEach, beforeEach, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chooseDurableRoot,
  mountOf,
  parseMountinfo,
  useDurableDataRoot,
  type DurableServices,
} from "../src/durable-dirs.js";

// A ChatGPT dot as it was measured: the root, /tmp and the home folder are
// tmpfs, the work disk is ext4 (one mount point name carries an escaped space).
const DOT = [
  "24 1 0:22 / / rw,relatime - tmpfs tmpfs rw,size=4785152k",
  "25 24 0:23 / /proc rw - proc proc rw",
  "26 24 0:24 / /tmp rw - tmpfs tmpfs rw,size=4785152k",
  "27 24 0:25 / /home/agent rw - tmpfs tmpfs rw,size=4785152k",
  "28 24 259:1 / /workspace rw,relatime - ext4 /dev/vdb rw",
  "29 24 259:2 / /mnt/big\\040disk rw,relatime - xfs /dev/vdc rw",
  "30 24 0:26 /resolv.conf /etc/resolv.conf rw - ext4 /dev/vda rw",
].join("\n");

const services = (over: Partial<DurableServices> = {}): DurableServices => ({
  mounts: () => parseMountinfo(DOT),
  writable: (path) => !path.startsWith("/etc") && path !== "/",
  freeBytes: (path) => (path === "/mnt/big disk" ? 100e9 : path === "/workspace" ? 20e9 : 0),
  isDirectory: (path) => !path.startsWith("/etc"),
  ...over,
});
const HOME_DATA = "/home/agent/.local/share/zero";

it("reads the mount table, escapes and all", () => {
  const mounts = parseMountinfo(DOT);
  expect(mounts.find((m) => m.mountPoint === "/mnt/big disk")?.fsType).toBe("xfs");
  expect(mountOf(HOME_DATA, mounts)?.mountPoint).toBe("/home/agent");
  expect(mountOf("/workspace/game", mounts)?.fsType).toBe("ext4");
  expect(mountOf("/workspaces", mounts)?.mountPoint).toBe("/");
});

it("keeps the data root on the work disk when the home folder is held in memory", () => {
  expect(chooseDurableRoot(HOME_DATA, "/workspace/my-game", services())).toEqual({
    root: "/workspace/.zero",
    from: HOME_DATA,
    fsType: "tmpfs",
  });
  // A mount point this user may not write to: the folder the agent works in.
  expect(
    chooseDurableRoot(
      HOME_DATA,
      "/workspace/my-game",
      services({ writable: (p) => p === "/workspace/my-game" }),
    )?.root,
  ).toBe("/workspace/my-game/.zero");
  // Working in memory too: the writable disk with the most room, never a single bind-mounted file.
  expect(chooseDurableRoot(HOME_DATA, "/home/agent", services())?.root).toBe("/mnt/big disk/.zero");
});

it("leaves a home folder on disk alone, and stays when no disk can be written", () => {
  const onDisk = "24 1 259:1 / / rw - ext4 /dev/vda rw";
  expect(
    chooseDurableRoot(HOME_DATA, "/workspace", services({ mounts: () => parseMountinfo(onDisk) })),
  ).toBeUndefined();
  expect(
    chooseDurableRoot(HOME_DATA, "/workspace", services({ writable: () => false })),
  ).toBeUndefined();
  expect(
    chooseDurableRoot(HOME_DATA, "/workspace", services({ mounts: () => [] })),
  ).toBeUndefined();
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-durable-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it.skipIf(process.platform !== "linux")(
  "points the engine at the disk, says so once, and keeps the choice",
  () => {
    const work = join(dir, "work");
    const config = join(dir, "config");
    const mounts = () =>
      parseMountinfo(
        [`1 0 0:1 / / rw - tmpfs tmpfs rw`, `2 1 259:1 / ${work} rw - ext4 /dev/vdb rw`].join("\n"),
      );
    const machine = services({ mounts, writable: () => true, isDirectory: (p) => existsSync(p) });
    const said: string[] = [];
    for (let round = 0; round < 2; round++) {
      const env: NodeJS.ProcessEnv = {};
      expect(
        useDurableDataRoot(
          HOME_DATA,
          config,
          (l) => said.push(l),
          env,
          join(work, "game"),
          machine,
        ),
      ).toBe(join(work, ".zero"));
      expect(env.ZERO_DATA_DIR).toBe(join(work, ".zero"));
      expect(env.MESA_SHADER_CACHE_DIR).toBe(join(work, ".zero", "mesa-shader-cache"));
      expect(env.ZERO_BLOB_CACHE_DIR).toBe(join(work, ".zero", "blob_cache"));
    }
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`${HOME_DATA} is held in memory (tmpfs)`);
    expect(said[0]).toContain(join(work, ".zero"));
    expect(JSON.parse(readFileSync(join(config, "data-root.json"), "utf8")).root).toBe(
      join(work, ".zero"),
    );
    // The person's own choice wins, and a Mesa cache they named is kept.
    const named: NodeJS.ProcessEnv = { ZERO_DATA_DIR: "/data/zero" };
    expect(useDurableDataRoot(HOME_DATA, config, () => {}, named, work, machine)).toBeUndefined();
    expect(named.ZERO_DATA_DIR).toBe("/data/zero");
    const mesa: NodeJS.ProcessEnv = { MESA_SHADER_CACHE_DIR: "/cache/mesa" };
    useDurableDataRoot(HOME_DATA, config, () => {}, mesa, work, machine);
    expect(mesa.MESA_SHADER_CACHE_DIR).toBe("/cache/mesa");
  },
);

it("reads a mount point named in UTF-8 and escaped byte by byte", () => {
  const mounts = parseMountinfo("31 24 259:3 / /mnt/p\\303\\244iv\\303\\244 rw - ext4 /dev/vdd rw");
  expect(mounts[0].mountPoint).toBe("/mnt/päivä");
});

it.skipIf(process.platform !== "linux")(
  "chooses again when the kept folder is no longer a writable disk, and says when no disk can be used",
  () => {
    const work = join(dir, "work");
    const other = join(dir, "other");
    const config = join(dir, "config");
    let table = [`1 0 0:1 / / rw - tmpfs tmpfs rw`, `2 1 259:1 / ${work} rw - ext4 /dev/vdb rw`];
    const machine = () =>
      services({
        mounts: () => parseMountinfo(table.join("\n")),
        writable: () => true,
        isDirectory: (p) => existsSync(p),
      });
    expect(useDurableDataRoot(HOME_DATA, config, () => {}, {}, join(work, "g"), machine())).toBe(
      join(work, ".zero"),
    );
    // The work disk is gone (its folder now sits in memory); another disk is chosen.
    table = [`1 0 0:1 / / rw - tmpfs tmpfs rw`, `3 1 259:2 / ${other} rw - xfs /dev/vdc rw`];
    const said: string[] = [];
    expect(
      useDurableDataRoot(HOME_DATA, config, (l) => said.push(l), {}, join(other, "g"), machine()),
    ).toBe(join(other, ".zero"));
    expect(said[0]).toContain(join(other, ".zero"));
    // No disk at all, and nothing kept: said once that memory is used.
    const none: string[] = [];
    const env: NodeJS.ProcessEnv = {};
    expect(
      useDurableDataRoot(
        HOME_DATA,
        join(dir, "fresh"),
        (l) => none.push(l),
        env,
        "/",
        services({
          mounts: () => parseMountinfo(`1 0 0:1 / / rw - tmpfs tmpfs rw`),
        }),
      ),
    ).toBeUndefined();
    expect(none[0]).toContain("no disk here can be written to");
    expect(env.ZERO_DATA_DIR).toBeUndefined();
  },
);
