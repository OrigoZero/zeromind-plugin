import { afterEach, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, existsSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  KEPT_ENGINE_VERSIONS,
  chooseRelease,
  engineRoot,
  legacyEngineRoot,
  containedPath,
  installEngine,
  installedEngine,
  platformChannel,
} from "../src/engine-install.js";
let server: Server | undefined, root: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
  }
  if (root) {
    rmSync(root, { recursive: true, force: true });
    root = undefined;
  }
});

it.skipIf(process.platform !== "linux")(
  "installs an AppImage update as a reusable direct-execution tree",
  async () => {
    root = mkdtempSync(join(tmpdir(), "zero-appimage-test-"));
    vi.stubEnv("ZERO_ENGINE_DIR", root);
    const bytes = readFileSync("tests/fixtures/engine/appimage.nupkg");
    let downloads = 0;
    server = createServer((req, res) => {
      if (req.url?.endsWith(".json")) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            Assets: [
              {
                PackageId: "ZeroEngine",
                Version: "0.0.1",
                Type: "Full",
                FileName: "engine.nupkg",
                Size: bytes.length,
                SHA256: createHash("sha256").update(bytes).digest("hex"),
              },
            ],
          }),
        );
      } else {
        downloads++;
        res.end(bytes);
      }
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    vi.stubEnv(
      "ZEROMIND_ISSUER",
      `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    );
    const options = { platform: "linux" as const, arch: "x64", log: () => {} };
    const first = await installEngine(options);
    expect(first.binary).toContain(".appimage/squashfs-root/AppRun");
    // The unpacked tree runs; the image is not kept beside it.
    expect(
      readdirSync(join(first.binary, "../../.."), { recursive: true }).some((n) =>
        String(n).endsWith(".AppImage"),
      ),
    ).toBe(false);
    expect(execFileSync(first.binary, ["--version"], { encoding: "utf8" })).toBe(
      "linux-test-engine\n",
    );
    expect(await installEngine(options)).toEqual(first);
    expect(downloads).toBe(1);
    expect(execFileSync(first.binary, ["--version"], { encoding: "utf8" })).toBe(
      "linux-test-engine\n",
    );
  },
);

it("verifies and installs a release once, keeping the current engine after a bad update", async () => {
  root = mkdtempSync(join(tmpdir(), "zero-engine-install-"));
  vi.stubEnv("ZERO_ENGINE_DIR", root);
  let bytes = readFileSync("tests/fixtures/engine/tiny.nupkg"),
    version = "0.0.1",
    corrupt = false,
    downloads = 0;
  server = createServer((req, res) => {
    if (req.url?.endsWith(".json")) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          Assets: [
            {
              PackageId: "ZeroEngine",
              Version: version,
              Type: "Full",
              FileName: "engine.nupkg",
              Size: bytes.length,
              SHA256: createHash("sha256").update(bytes).digest("hex"),
            },
          ],
        }),
      );
    } else {
      downloads++;
      res.end(corrupt ? Buffer.alloc(bytes.length) : bytes);
    }
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  vi.stubEnv("ZEROMIND_ISSUER", `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  const options = { platform: "win32" as const, arch: "x64", log: () => {} };
  const first = await installEngine(options);
  expect(readFileSync(first.binary, "utf8")).toBe("windows-test-engine");
  expect(await installEngine(options)).toEqual(first);
  expect(downloads).toBe(1);
  unlinkSync(join(root, "current.json"));
  expect(await installEngine(options)).toEqual(first);
  expect(downloads).toBe(1);
  corrupt = true;
  version = "0.0.2";
  await expect(installEngine(options)).rejects.toThrow("checksum");
  expect(await installedEngine()).toEqual(first);
  expect(readdirSync(root).some((n) => n.startsWith(".install-"))).toBe(false);
  corrupt = false;
  bytes = readFileSync("tests/fixtures/engine/traversal.nupkg");
  await expect(installEngine(options)).rejects.toThrow();
  expect(existsSync(join(root, "escape"))).toBe(false);
  expect(await installedEngine()).toEqual(first);
});

it("selects numerically ordered full releases and refuses unsafe metadata and paths", () => {
  const asset = {
    PackageId: "ZeroEngine",
    Type: "Full",
    FileName: "engine.nupkg",
    Size: 20,
    SHA256: "a".repeat(64),
  };
  expect(
    chooseRelease([
      { ...asset, Version: "0.0.9" },
      { ...asset, Version: "0.0.10" },
    ]).Version,
  ).toBe("0.0.10");
  expect(() => chooseRelease([{ ...asset, Version: "0.0.1", FileName: "../bad.nupkg" }])).toThrow();
  expect(() => containedPath("/install", "../escape")).toThrow();
  expect(() => containedPath("/install", "C:/escape")).toThrow();
  expect(platformChannel("darwin", "arm64")).toBe("osx");
  expect(platformChannel("linux", "x64")).toBe("linux");
  expect(() => platformChannel("linux", "arm64")).toThrow("No native release");
});

/** A release feed serving tests/fixtures/engine/tiny.nupkg under whatever version `feed.version` names. */
async function tinyFeed(feed: { version: string; downloads: number }): Promise<void> {
  const bytes = readFileSync("tests/fixtures/engine/tiny.nupkg");
  server = createServer((req, res) => {
    if (req.url?.endsWith(".json")) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          Assets: [
            {
              PackageId: "ZeroEngine",
              Version: feed.version,
              Type: "Full",
              FileName: "engine.nupkg",
              Size: bytes.length,
              SHA256: createHash("sha256").update(bytes).digest("hex"),
            },
          ],
        }),
      );
    } else {
      feed.downloads++;
      res.end(bytes);
    }
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  vi.stubEnv("ZEROMIND_ISSUER", `http://127.0.0.1:${(server.address() as { port: number }).port}`);
}

const versionDirectories = (directory: string) =>
  existsSync(directory) ? readdirSync(directory).filter((n) => /^win-/.test(n)).sort() : [];

it("installs engines in the data directory and keeps the current version and the one before", async () => {
  root = mkdtempSync(join(tmpdir(), "zero-engine-data-"));
  vi.stubEnv("ZERO_ENGINE_DIR", "");
  delete process.env.ZERO_ENGINE_DIR;
  vi.stubEnv("ZERO_DATA_DIR", join(root, "data"));
  vi.stubEnv("ZEROMIND_CONFIG_DIR", join(root, "config"));
  expect(engineRoot()).toBe(join(root, "data", "engines"));
  const feed = { version: "0.0.1", downloads: 0 };
  await tinyFeed(feed);
  const options = { platform: "win32" as const, arch: "x64", log: () => {} };
  for (const version of ["0.0.1", "0.0.2", "0.0.3", "0.0.4"]) {
    feed.version = version;
    await installEngine(options);
  }
  expect(KEPT_ENGINE_VERSIONS).toBe(2);
  expect(versionDirectories(engineRoot()).map((n) => n.split("-")[1])).toEqual(["0.0.3", "0.0.4"]);
  expect((await installedEngine())?.version).toBe("0.0.4");
  // Stepping back to a kept version selects it without a download.
  feed.version = "0.0.3";
  const downloads = feed.downloads;
  expect((await installEngine({ ...options, version: "0.0.3" })).version).toBe("0.0.3");
  expect(feed.downloads).toBe(downloads);
});

it("moves an engine an older CLI kept in the configuration directory instead of downloading it", async () => {
  root = mkdtempSync(join(tmpdir(), "zero-engine-legacy-"));
  vi.stubEnv("ZERO_DATA_DIR", join(root, "data"));
  vi.stubEnv("ZEROMIND_CONFIG_DIR", join(root, "config"));
  const feed = { version: "0.0.1", downloads: 0 };
  await tinyFeed(feed);
  const options = { platform: "win32" as const, arch: "x64", log: () => {} };
  // Two versions installed where CLI releases before 0.9 put them.
  vi.stubEnv("ZERO_ENGINE_DIR", legacyEngineRoot());
  await installEngine(options);
  feed.version = "0.0.2";
  await installEngine(options);
  expect(versionDirectories(legacyEngineRoot())).toHaveLength(2);
  delete process.env.ZERO_ENGINE_DIR;
  const moved = await installEngine(options);
  expect(feed.downloads).toBe(2);
  expect(moved.binary.startsWith(join(root, "data", "engines"))).toBe(true);
  expect(readFileSync(moved.binary, "utf8")).toBe("windows-test-engine");
  // The older version left behind in the configuration directory is removed with it.
  expect(existsSync(legacyEngineRoot())).toBe(false);
});

it("lists installed versions with their sizes, keeps the one a local engine runs from, and prunes the rest", async () => {
  root = mkdtempSync(join(tmpdir(), "zero-engine-list-"));
  delete process.env.ZERO_ENGINE_DIR;
  vi.stubEnv("ZERO_DATA_DIR", join(root, "data"));
  vi.stubEnv("ZEROMIND_CONFIG_DIR", join(root, "config"));
  const { installedVersions, pruneEngines } = await import("../src/engine-install.js");
  const { localEngineStatePath } = await import("../src/local-engine.js");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const feed = { version: "0.0.1", downloads: 0 };
  await tinyFeed(feed);
  const options = { platform: "win32" as const, arch: "x64", log: () => {} };
  const first = await installEngine(options);
  // A game's engine runs from 0.0.1 while two newer releases are installed.
  mkdirSync(join(root, "data", "local-engines", "racer"), { recursive: true });
  writeFileSync(
    localEngineStatePath("racer"),
    JSON.stringify({
      id: "racer",
      name: "Racer",
      binary: first.binary,
      pid: process.pid,
      keeper: process.pid,
      port: 1,
      token: "t",
      softwareRendering: true,
      log: "x",
      startedAt: "",
    }),
  );
  for (const version of ["0.0.2", "0.0.3"]) {
    feed.version = version;
    await installEngine(options);
  }
  const listed = await installedVersions();
  expect(listed.map((v) => [v.version, v.current, v.running])).toEqual([
    ["0.0.3", true, 0],
    ["0.0.2", false, 0],
    ["0.0.1", false, 1],
  ]);
  // Each version's size is the bytes its files hold: the engine file and the install record.
  for (const v of listed) {
    expect(v.bytes).toBeGreaterThan("windows-test-engine".length);
    expect(v.size).toBe("0 MiB");
  }
  // Pruned to the current one, the version an engine runs from stays.
  const removed = await pruneEngines(engineRoot(), (await installedEngine())!, () => {}, 1);
  expect(removed.map((d) => basename(d).split("-")[1])).toEqual(["0.0.2"]);
  expect((await installedVersions()).map((v) => v.version)).toEqual(["0.0.3", "0.0.1"]);
});

it("zero update installs the newest release in place and names the engines still running the older one", async () => {
  root = mkdtempSync(join(tmpdir(), "zero-engine-update-"));
  delete process.env.ZERO_ENGINE_DIR;
  vi.stubEnv("ZERO_DATA_DIR", join(root, "data"));
  vi.stubEnv("ZEROMIND_CONFIG_DIR", join(root, "config"));
  const { updateEngine } = await import("../src/engine-install.js");
  const { localEngineStatePath } = await import("../src/local-engine.js");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const feed = { version: "0.0.1", downloads: 0 };
  await tinyFeed(feed);
  const first = await installEngine({ platform: "win32", arch: "x64", log: () => {} });
  mkdirSync(join(root, "data", "local-engines", "racer"), { recursive: true });
  writeFileSync(
    localEngineStatePath("racer"),
    JSON.stringify({
      id: "racer",
      name: "Racer",
      dir: join(root, "racer"),
      binary: first.binary,
      pid: process.pid,
      keeper: process.pid,
      port: 1,
      token: "t",
      softwareRendering: true,
      log: "x",
      startedAt: "",
    }),
  );
  feed.version = "0.0.2";
  // The update reads the platform of this machine; the feed serves the Windows channel's file for any.
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.spyOn(process, "arch", "get").mockReturnValue("x64");
  try {
    const updated = await updateEngine(() => {});
    expect(updated).toMatchObject({
      version: "0.0.2",
      previous: "0.0.1",
      updated: true,
      on_older_versions: [
        {
          engine: "Racer",
          move: `zero close --engine "Racer" && zero open ${join(root, "racer")}`,
        },
      ],
    });
    expect((await installedEngine())?.version).toBe("0.0.2");
    // The version the running engine uses stays beside the new one.
    expect(
      (updated.versions as Array<{ version: string; running: number }>).map((v) => [
        v.version,
        v.running,
      ]),
    ).toEqual([
      ["0.0.2", 0],
      ["0.0.1", 1],
    ]);
  } finally {
    vi.restoreAllMocks();
  }
});
