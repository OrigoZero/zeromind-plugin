import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachePath, loadCache, installSecret } from "../src/config.js";
import { updateCache } from "./helpers/tmp-config.js";

describe("config: the engine's session cache", () => {
  beforeEach(() => {
    process.env.ZEROMIND_CONFIG_DIR = mkdtempSync(join(tmpdir(), "zm-cache-"));
  });

  it("lives at <dir>/session.json", () => {
    expect(cachePath()).toBe(join(process.env.ZEROMIND_CONFIG_DIR!, "session.json"));
    delete process.env.ZEROMIND_CONFIG_DIR;
    const p = cachePath();
    expect(p.endsWith(join("zero", "session.json"))).toBe(true);
  });

  it("merges a patch over what is there and writes the engine's keys", async () => {
    await updateCache({ session_token: "ses_human", issuer: "https://origozero.ai" });
    await updateCache({ install_id: "inst_1", install_secret: "ins_sec_a", install_private_key: "k", install_name: "zero-engine" });
    const raw = JSON.parse(readFileSync(cachePath(), "utf8"));
    expect(raw).toEqual({
      session_token: "ses_human", issuer: "https://origozero.ai", install_id: "inst_1",
      install_secret: "ins_sec_a", install_private_key: "k", install_name: "zero-engine",
    });
    expect(loadCache()?.session_token).toBe("ses_human");
  });

  it("reads the install secret from a cache written before the field existed", () => {
    expect(installSecret({ session_token: "ins_sec_old" })).toBe("ins_sec_old");
    expect(installSecret({ session_token: "ses_x" })).toBeUndefined();
    expect(installSecret({ session_token: "ses_x", install_secret: "ins_sec_n" })).toBe("ins_sec_n");
  });

  it.skipIf(process.platform === "win32")("writes mode 0600 off Windows", async () => {
    await updateCache({ issuer: "x" });
    expect(statSync(cachePath()).mode & 0o777).toBe(0o600);
  });

  // The engine and the proxy lock `.session.json.lock` with flock(2) for every
  // change of the file; a change the CLI makes waits for theirs and keeps it.
  const hasFlock = process.platform !== "win32" && spawnSync("flock", ["--version"]).status === 0;
  it.skipIf(!hasFlock)("waits for another writer's lock and keeps that writer's change", async () => {
    await updateCache({ issuer: "https://origozero.ai" });
    const lock = join(process.env.ZEROMIND_CONFIG_DIR!, ".session.json.lock");
    // Another process holds the lock and writes a field while the CLI waits.
    const other = spawn("flock", ["-x", lock, "sh", "-c", "echo held; sleep 1; cat > \"$0\"", cachePath()], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    other.stdin.end(JSON.stringify({ issuer: "https://origozero.ai", session_token: "ses_other" }));
    await new Promise<void>((held) => other.stdout.once("data", () => held()));
    const started = Date.now();
    await updateCache({ install_id: "inst_cli" });
    expect(Date.now() - started).toBeGreaterThan(500);
    expect(loadCache()).toEqual({
      issuer: "https://origozero.ai",
      session_token: "ses_other",
      install_id: "inst_cli",
    });
    await new Promise<void>((done) => (other.exitCode !== null ? done() : other.once("close", () => done())));
  });

  it("names the lock when another writer keeps it past the wait", async () => {
    const { withReplacementLock } = await import("../src/replacement-lock.js");
    if (!hasFlock) return;
    const lock = join(process.env.ZEROMIND_CONFIG_DIR!, ".session.json.lock");
    writeFileSync(lock, "");
    const other = spawn("flock", ["-x", lock, "-c", "echo held; sleep 5"], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((held) => other.stdout.once("data", () => held()));
    await expect(withReplacementLock(cachePath(), () => undefined, { waitMs: 1000 })).rejects.toThrow(
      /\.session\.json\.lock is held by another writer/,
    );
    other.kill();
  });

  // perl holds the lock where no `flock` program is installed (macOS).
  const hasPerl = hasFlock && spawnSync("perl", ["-v"]).status === 0;
  it.skipIf(!hasPerl)("holds the same lock through perl", async () => {
    const { lockHolders, withReplacementLock } = await import("../src/replacement-lock.js");
    const perl = lockHolders("linux").filter((h) => h.program === "perl");
    const lock = join(process.env.ZEROMIND_CONFIG_DIR!, ".session.json.lock");
    writeFileSync(lock, "");
    const other = spawn("flock", ["-x", lock, "-c", "echo held; sleep 1"], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((held) => other.stdout.once("data", () => held()));
    const started = Date.now();
    await withReplacementLock(cachePath(), () => undefined, { holders: perl });
    expect(Date.now() - started).toBeGreaterThan(500);
    // While perl holds it, flock cannot take it.
    await withReplacementLock(cachePath(), () => {
      expect(spawnSync("flock", ["-n", "-x", lock, "true"]).status).not.toBe(0);
    }, { holders: perl });
  });

  it("tries the next holder when one cannot run here, and calls only a held lock held", async () => {
    const { lockHolders, withReplacementLock } = await import("../src/replacement-lock.js");
    if (!hasFlock) return;
    const blocked = join(process.env.ZEROMIND_CONFIG_DIR!, "blocked");
    writeFileSync(blocked, "", { mode: 0o600 });
    const node = process.execPath;
    const cannot = [
      { program: blocked, args: [] },
      // PowerShell where a policy holds it to its constrained language, slow to say so.
      { program: node, args: ["-e", "setTimeout(() => process.exit(1), 1200)"] },
    ];
    const took = await withReplacementLock(cachePath(), () => "took it", {
      waitMs: 1000,
      holders: [...cannot, ...lockHolders("linux")],
    });
    expect(took).toBe("took it");
    const windows = lockHolders("win32");
    expect(windows.map((h) => h.program)).toEqual([
      expect.stringMatching(/^[A-Z]:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i),
    ]);
  });

  it("names every holder it tried when none can run", async () => {
    const { withReplacementLock } = await import("../src/replacement-lock.js");
    await expect(
      withReplacementLock(cachePath(), () => undefined, {
        holders: [{ program: "zero-no-such-lock-program", args: [] }],
      }),
    ).rejects.toThrow(/zero-no-such-lock-program is not installed/);
  });

  it("writes the file it locked even when the configuration directory changes meanwhile", async () => {
    const first = process.env.ZEROMIND_CONFIG_DIR!;
    const pending = updateCache({ issuer: "https://first.example" });
    const second = mkdtempSync(join(tmpdir(), "zm-cache-"));
    process.env.ZEROMIND_CONFIG_DIR = second;
    await pending;
    expect(existsSync(join(second, "session.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(first, "session.json"), "utf8"))).toEqual({
      issuer: "https://first.example",
    });
  });
});
