import { afterEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atLeast, cLibraryProblem, LINUX_ENGINE_GLIBC } from "../src/c-library.js";

const JAMMY = 'PRETTY_NAME="Ubuntu 22.04.5 LTS"\nID=ubuntu\nVERSION_ID="22.04"\n';

afterEach(() => vi.restoreAllMocks());

it("compares glibc versions", () => {
  expect(atLeast("2.39", "2.39")).toBe(true);
  expect(atLeast("2.41", "2.39")).toBe(true);
  expect(atLeast("2.4", "2.39")).toBe(false);
  expect(atLeast("2.35", "2.39")).toBe(false);
  expect(atLeast("3.0", "2.39")).toBe(true);
});

it("names the glibc found and the one the engine needs, and the releases that have it (#97)", () => {
  expect(cLibraryProblem({ glibc: LINUX_ENGINE_GLIBC }, JAMMY)).toBeUndefined();
  expect(cLibraryProblem({ glibc: "2.41" }, "")).toBeUndefined();
  const old = cLibraryProblem({ glibc: "2.35" }, JAMMY)!;
  expect(old).toContain(`needs glibc ${LINUX_ENGINE_GLIBC} or newer; this system (Ubuntu 22.04.5 LTS) has glibc 2.35`);
  expect(old).toContain("Installing packages cannot change that");
  expect(old).not.toMatch(/root/i);
  expect(cLibraryProblem({ glibc: "2.36" }, "")).toContain("this system has glibc 2.36");
  expect(cLibraryProblem({ glibc: undefined }, 'PRETTY_NAME="Alpine Linux v3.21"\n')).toContain(
    "this system (Alpine Linux v3.21) runs another C library",
  );
});

it.skipIf(process.platform !== "linux")(
  "stops before the release feed or a download on an older glibc (#97)",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "zero-c-library-"));
    const saved = { ...process.env };
    let requests = 0;
    const feed = createServer((_req, res) => {
      requests++;
      res.end("{}");
    });
    await new Promise<void>((ready) => feed.listen(0, "127.0.0.1", ready));
    try {
      process.env.ZEROMIND_ISSUER = `http://127.0.0.1:${(feed.address() as { port: number }).port}`;
      process.env.ZERO_ENGINE_DIR = join(dir, "engines");
      process.env.ZEROMIND_CONFIG_DIR = join(dir, "config");
      delete process.env.ZERO_ENGINE_BIN;
      const report = process.report!.getReport() as { header: Record<string, unknown> };
      vi.spyOn(process.report!, "getReport").mockReturnValue({
        ...report,
        header: { ...report.header, glibcVersionRuntime: "2.35" },
      } as ReturnType<NonNullable<typeof process.report>["getReport"]>);
      const { installEngine } = await import("../src/engine-install.js");
      const { launchableEngine } = await import("../src/engine-launch.js");
      for (const attempt of [() => installEngine({ log: () => {} }), () => launchableEngine(undefined, () => {})])
        await expect(attempt()).rejects.toThrow(
          `needs glibc ${LINUX_ENGINE_GLIBC} or newer; this system`,
        );
      await expect(installEngine({ log: () => {} })).rejects.toThrow("Nothing was downloaded.");
      expect(requests).toBe(0);
    } finally {
      process.env = saved;
      feed.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
