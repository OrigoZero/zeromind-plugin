import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const zm = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
const net = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../src/zeromind-client.js", () => ({ zmPost: zm.post, zmGet: zm.get }));
vi.mock("../src/network.js", () => ({ request: net.request }));

const {
  awaitExport,
  downloadExport,
  failure,
  folderFiles,
  parseExport,
  publishAdvice,
  publishBatches,
  PUBLISH_BATCH_BYTES,
} = await import("../src/cli-export.js");

const WORLD = "b8e95838-cfcc-4c51-9cfa-79817d5c0915";
const MiB = 1024 * 1024;

const view = (over: Record<string, unknown> = {}) => ({
  id: "exp1",
  world_guid: WORLD,
  commit_id: "4cba2a51c5a9371ef858fedecb1c373ac8f49cdc05f5c13ed4133c7d7a1721e6",
  engine_commit: "f832956a637648d58adff17bd5a812e276f0fa67",
  target: "web",
  state: "queued",
  stage: "queued",
  progress_pct: 0,
  ...over,
});

beforeEach(() => {
  zm.post.mockReset();
  zm.get.mockReset();
  net.request.mockReset();
});

describe("parseExport", () => {
  it("takes the folder, a world and a commit", () => {
    expect(parseExport(["--web", "out", "--world", WORLD, "--commit", "main"])).toEqual({
      dir: "out",
      world: WORLD,
      commit: "main",
    });
  });
  it("needs --web with a folder, and a world given as a guid", () => {
    expect(() => parseExport([])).toThrow("--web <dir>");
    expect(() => parseExport(["--web"])).toThrow("--web needs a value");
    expect(() => parseExport(["--web", "out", "--world", "My Game"])).toThrow("world's guid");
    expect(() => parseExport(["--web", "out", "--zip"])).toThrow("Unexpected argument: --zip");
  });
});

describe("awaitExport", () => {
  it("asks for the web target and reads the state until the export is ready", async () => {
    zm.post.mockResolvedValue(view());
    zm.get
      .mockResolvedValueOnce(view({ state: "producing", stage: "sealing", progress_pct: 55 }))
      .mockResolvedValueOnce(
        view({ state: "ready", stage: "done", progress_pct: 100, download_url: "https://x/zip" }),
      );
    const lines: string[] = [];
    const ready = await awaitExport(
      "ins_x",
      WORLD,
      "main",
      (l) => lines.push(l),
      async () => {},
    );
    expect(zm.post).toHaveBeenCalledWith(
      { install_secret: "ins_x" },
      `/v1/worlds/${WORLD}/exports`,
      {
        target: "web",
        commit: "main",
      },
    );
    expect(zm.get).toHaveBeenLastCalledWith(
      { install_secret: "ins_x" },
      `/v1/worlds/${WORLD}/exports/exp1`,
    );
    expect(ready.download_url).toBe("https://x/zip");
    expect(lines).toContain("Export: sealing 55%");
  });

  it("says why an export failed, naming the host limit it broke", async () => {
    zm.post.mockResolvedValue(
      view({
        state: "failed",
        error_class: "too_large",
        error_message: "the pack is too large",
        limit: { kind: "total_bytes", limit: 500, actual: 600 },
      }),
    );
    await expect(
      awaitExport(
        "ins_x",
        WORLD,
        undefined,
        () => {},
        async () => {},
      ),
    ).rejects.toThrow(
      "larger than a static host takes (total_bytes: 600 over 500): the pack is too large",
    );
    expect(failure(view({ state: "failed", error_class: "commit_not_found" }) as never)).toContain(
      "zero publish first",
    );
  });
});

describe("downloadExport", () => {
  it("writes the ZIP and refuses one whose sha-256 is not the export's", async () => {
    const bytes = Buffer.from("PK zip bytes");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const dir = mkdtempSync(join(tmpdir(), "zero-export-test-"));
    net.request.mockImplementation(async () => new Response(bytes));
    await downloadExport(
      view({ download_url: "https://x/zip", zip_sha256: sha, size_bytes: bytes.length }) as never,
      join(dir, "a.zip"),
      () => {},
    );
    expect(readFileSync(join(dir, "a.zip"))).toEqual(bytes);
    await expect(
      downloadExport(
        view({ download_url: "https://x/zip", zip_sha256: "0".repeat(64) }) as never,
        join(dir, "b.zip"),
        () => {},
      ),
    ).rejects.toThrow("not the one ZeroMind made");
  });
});

describe("publishBatches", () => {
  it("puts the small files first and keeps every batch within one publish", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zero-export-batches-"));
    mkdirSync(join(dir, "pkg"));
    writeFileSync(join(dir, "index.html"), "x".repeat(100));
    writeFileSync(join(dir, "pkg", "zero_bg.wasm.gz.001"), Buffer.alloc(24 * MiB));
    writeFileSync(join(dir, "pkg", "zero_bg.wasm.gz.002"), Buffer.alloc(18 * MiB));
    writeFileSync(join(dir, "world.zpack.001"), Buffer.alloc(24 * MiB));
    writeFileSync(join(dir, "world.zpack.002"), Buffer.alloc(5 * MiB));
    const files = await folderFiles(dir);
    expect(files.map((f) => f.path)).toContain("pkg/zero_bg.wasm.gz.001");
    const batches = publishBatches(files);
    expect(batches.length).toBe(2);
    expect(batches[0][0].path).toBe("index.html");
    for (const b of batches)
      expect(b.reduce((n, f) => n + f.bytes, 0)).toBeLessThanOrEqual(PUBLISH_BATCH_BYTES);
    expect(batches.flat()).toHaveLength(files.length);
    const advice = publishAdvice(dir, batches);
    expect(advice).toContain("2 publishes");
    expect(advice).toContain("no special headers");
    expect(publishAdvice(dir, [files.slice(0, 1)])).not.toContain("publishes");
  });
});
