import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMockServer, type MockServerHandle } from "../tools/mock-zeromind/index.js";
import {
  installation,
  isNewer,
  parseRelease,
  runUpgradeCli,
  upgradeStep,
  type CliRelease,
} from "../src/cli-release.js";
import { doctorChecks, type DoctorServices } from "../src/cli-doctor.js";
import { VERSION } from "../src/package-version.js";

const BIN = join(process.cwd(), "dist", "index.js");
const NEWER: CliRelease = {
  version: "999.0.0",
  url: "https://github.com/OrigoZero/zeromind-plugin/releases/download/v999.0.0/zero-cli-999.0.0.tgz",
  sha256: "a".repeat(64),
  node: "20",
};

let dir: string;
let server: MockServerHandle;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "zero-release-"));
  server = await startMockServer();
});
afterEach(async () => {
  await server.stop();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const environment = (manifest = `${server.url}/dist.json`) => ({
  ...process.env,
  ZERO_NO_UPDATE_CHECK: "",
  ZEROMIND_CONFIG_DIR: join(dir, "config"),
  ZERO_DATA_DIR: join(dir, "data"),
  ZERO_CLI_MANIFEST: manifest,
});
/** A command that reads files alone, run as a person runs it; the mock server answers meanwhile. */
const zero = async (env: NodeJS.ProcessEnv, ...args: string[]) => {
  const { execFile } = await import("node:child_process");
  return new Promise<{ stdout: string; stderr: string; code: number }>((resolve) =>
    execFile(process.execPath, [BIN, ...args], { env, encoding: "utf8" }, (error, stdout, stderr) =>
      resolve({ stdout, stderr, code: error ? Number(error.code) : 0 }),
    ),
  );
};
const seenFile = () => join(dir, "config", "cli-release.json");
const seen = () => JSON.parse(readFileSync(seenFile(), "utf8"));
const until = async (what: () => boolean) => {
  for (let i = 0; i < 200 && !what(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(what()).toBe(true);
};

describe("the daily look for a newer CLI", () => {
  it("says a newer release in one line, once a day, and asks for it once a day", async () => {
    server.state.cliManifest = JSON.stringify(NEWER);
    const env = environment();
    const first = await zero(env, "engine", "status");
    expect(first).toMatchObject({ code: 0, stderr: "" });
    await until(() => seen().newest !== undefined);
    const second = await zero(env, "engine", "status");
    expect(second.stderr).toMatch(/^zero CLI 999\.0\.0 is out, this is [\d.]+\. To get it: .+\n$/);
    expect(JSON.parse(second.stdout).cli).toBe(VERSION);
    expect((await zero(env, "engine", "status")).stderr).toBe("");
    expect(server.state.cliManifestReads).toBe(1);
    // A day later it asks and says again.
    const yesterday = Date.now() - 25 * 60 * 60 * 1000;
    writeFileSync(seenFile(), JSON.stringify({ ...seen(), checkedAt: yesterday, toldAt: yesterday }));
    expect((await zero(env, "engine", "status")).stderr).toContain("zero CLI 999.0.0 is out");
    await until(() => server.state.cliManifestReads === 2);
  });

  it("never holds a command for the answer", async () => {
    let answer = () => {};
    server.state.cliManifest = JSON.stringify(NEWER);
    server.state.cliManifestHeld = new Promise((resolve) => (answer = resolve));
    // The command ends while the server still holds the request.
    expect(await zero(environment(), "engine", "status")).toMatchObject({ code: 0, stderr: "" });
    await until(() => server.state.cliManifestReads === 1);
    expect(seen().newest).toBeUndefined();
    answer();
    await until(() => seen().newest !== undefined);
  });

  it("is silent offline, and asks again no sooner than the next day", async () => {
    const env = environment("http://127.0.0.1:9/dist.json");
    expect(await zero(env, "engine", "status")).toMatchObject({ code: 0, stderr: "" });
    const asked = seen().checkedAt;
    expect(await zero(env, "engine", "status")).toMatchObject({ code: 0, stderr: "" });
    expect(seen()).toEqual({ checkedAt: asked });
  });

  it("is silent on an answer it cannot read, and with a broken file of its own", async () => {
    const { look } = await import("../src/cli-release.js");
    vi.stubEnv("ZEROMIND_CONFIG_DIR", join(dir, "config"));
    vi.stubEnv("ZERO_CLI_MANIFEST", `${server.url}/dist.json`);
    for (const answer of [
      undefined,
      "<html>sign in to this network</html>",
      "null",
      JSON.stringify({ ...NEWER, version: "latest" }),
      JSON.stringify({ ...NEWER, url: "https://h/a.tgz; rm -rf ~" }),
      JSON.stringify({ ...NEWER, url: "http://example.com/a.tgz" }),
    ]) {
      server.state.cliManifest = answer;
      await expect(look()).rejects.toThrow();
      expect(existsSync(seenFile())).toBe(false);
    }
    const env = environment();
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(seenFile(), "{ half");
    expect(await zero(env, "engine", "status")).toMatchObject({ code: 0, stderr: "" });
  });

  it("asks nothing when it is turned off, and for text a program reads whole", async () => {
    const env = environment();
    await zero({ ...env, ZERO_NO_UPDATE_CHECK: "1" }, "engine", "status");
    await zero(env, "--version");
    await zero(env, "agent", "--skill");
    expect(existsSync(seenFile())).toBe(false);
  });
});

it("names the CLI's number and the engine's in the version, and in the engine's status", () => {
  const env = environment();
  const run = (...args: string[]) => execFileSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" });
  expect(run("--version")).toBe(`zero CLI ${VERSION}\nZero engine none installed yet\n`);
  expect(JSON.parse(run("engine", "status"))).toEqual({ product: "Zero engine", installed: false, cli: VERSION });
  const engines = join(dir, "data", "engines");
  mkdirSync(engines, { recursive: true });
  const record = { binary: process.execPath, version: "0.0.12", platform: "linux", sha256: "b" };
  writeFileSync(join(engines, "current.json"), JSON.stringify(record));
  expect(run("--version")).toBe(`zero CLI ${VERSION}\nZero engine 0.0.12\n`);
  expect(JSON.parse(run("engine", "status"))).toEqual({ product: "Zero engine", ...record, cli: VERSION });
  expect(run("--help")).toMatch(/zero --version/);
});

it("orders releases, a pre-release before its release", () => {
  expect(isNewer("0.10.0", "0.9.19")).toBe(true);
  expect(isNewer("0.9.19", "0.9.19")).toBe(false);
  expect(isNewer("0.9.18", "0.9.19")).toBe(false);
  expect(isNewer("0.9.19", "0.9.19-rc.1")).toBe(true);
  expect(isNewer("0.9.19", "0.9.20-rc.1")).toBe(false);
  expect(isNewer("0.9.19", "0.9.19+local-1")).toBe(false);
  expect(parseRelease(NEWER)).toEqual(NEWER);
});

it("knows how it was installed, and names what moves it", () => {
  const all = () => true;
  const step = (root: string, exists = all) => upgradeStep(NEWER, installation(root, exists));
  expect(
    step("/home/linuxbrew/.linuxbrew/Cellar/zero/0.9.18/libexec/lib/node_modules/@origozero/zeromind/"),
  ).toBe("brew update && brew upgrade origozero/tap/zero");
  // Homebrew's own npm is npm.
  expect(installation("/opt/homebrew/lib/node_modules/@origozero/zeromind", all)).toMatchObject({
    how: "npm",
    prefix: "/opt/homebrew",
    name: "@origozero/zeromind",
  });
  expect(step("/home/u/.local/lib/node_modules/@origozero/zero")).toBe("zero upgrade");
  expect(installation("/c/Users/u/AppData/Roaming/npm/node_modules/@origozero/zeromind", all)).toMatchObject({
    how: "npm",
    prefix: "/c/Users/u/AppData/Roaming/npm",
  });
  expect(step("/home/u/.npm/_npx/1a2b/node_modules/@origozero/zeromind")).toContain(`npx -y ${NEWER.url}`);
  expect(step("/home/u/game/node_modules/@origozero/zeromind", () => false)).toContain(`install ${NEWER.url} with`);
  expect(step("/home/u/zeromind-plugin")).toContain("git pull");
});

describe("zero upgrade", () => {
  const npmInstall = () => {
    const root = join(dir, "lib", "node_modules", "@origozero", "zeromind");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: VERSION }));
    return { how: "npm" as const, root, prefix: dir, name: "@origozero/zeromind" };
  };
  const output = () => {
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((text) => (lines.push(String(text)), true));
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    return () => JSON.parse(lines.join(""));
  };
  beforeEach(() => vi.stubEnv("ZERO_CLI_MANIFEST", `${server.url}/dist.json`));

  it("installs the newest release where npm put this one", async () => {
    server.state.cliManifest = JSON.stringify(NEWER);
    const from = npmInstall();
    const said = output();
    const ran: string[][] = [];
    await runUpgradeCli([], from, async (args) => {
      ran.push(args);
      writeFileSync(join(from.root, "package.json"), JSON.stringify({ version: NEWER.version }));
      return 0;
    });
    expect(ran).toEqual([
      ["install", "--global", "--prefix", dir, "--no-audit", "--no-fund", `@origozero/zeromind@${NEWER.url}`],
    ]);
    expect(said()).toEqual({ cli: NEWER.version, previous: VERSION, updated: true });
  });

  it("says that npm failed, and what is installed", async () => {
    server.state.cliManifest = JSON.stringify(NEWER);
    output();
    await expect(runUpgradeCli([], npmInstall(), async () => 243)).rejects.toThrow(
      `npm did not install it (exit 243); this is still zero CLI ${VERSION}`,
    );
  });

  it("names the brew command under Homebrew, and runs nothing", async () => {
    server.state.cliManifest = JSON.stringify(NEWER);
    const npm = vi.fn();
    await expect(runUpgradeCli([], { how: "homebrew", root: "/r" }, npm)).rejects.toThrow(
      "Homebrew installed it, and moves it: brew update && brew upgrade origozero/tap/zero",
    );
    expect(npm).not.toHaveBeenCalled();
  });

  it("leaves the newest release as it is, and says a Node that is too old", async () => {
    server.state.cliManifest = JSON.stringify({ ...NEWER, version: VERSION });
    const said = output();
    await runUpgradeCli([], npmInstall(), vi.fn());
    expect(said()).toEqual({ cli: VERSION, newest: VERSION, updated: false });
    server.state.cliManifest = JSON.stringify({ ...NEWER, node: "900" });
    await expect(runUpgradeCli([], npmInstall(), vi.fn())).rejects.toThrow("needs Node 900 or newer");
  });
});

it("doctor always states the CLI's version, and what moves an old one", async () => {
  const cli = async (newestCli: DoctorServices["newestCli"]) =>
    (
      await doctorChecks({
        cli: { version: "0.9.18", installation: { how: "homebrew", root: "/r" } },
        newestCli,
        nodeVersion: "v24.1.0",
        platform: "linux",
        arch: "arm64",
        env: {},
        agent: async () => ({ username: "tester" }),
      } as unknown as DoctorServices)
    ).find((c) => c.name === "cli");
  expect(await cli(async () => NEWER)).toEqual({
    name: "cli",
    status: "warn",
    detail: "zero CLI 0.9.18; the newest is 999.0.0",
    fix: "brew update && brew upgrade origozero/tap/zero",
  });
  expect(await cli(async () => ({ ...NEWER, version: "0.9.18" }))).toMatchObject({ status: "ok" });
  const offline = await cli(async () => Promise.reject(new Error("no answer")));
  expect(offline).toMatchObject({ status: "ok" });
  expect(offline?.detail).toContain("zero CLI 0.9.18; the newest release could not be read (no answer)");
});

describe("tools/release.mjs", () => {
  const formula = `class Zero < Formula
  url "https://registry.npmjs.org/@origozero/zeromind/-/zeromind-0.8.2.tgz"
  sha256 "${"b".repeat(64)}"

  livecheck do
    url :stable
  end
end
`;
  const load = () => import("../tools/release.mjs" as string);

  it("writes the manifest from the archive, in the shape the CLI reads", () => {
    const archive = join(dir, "zero-cli.tgz");
    writeFileSync(archive, "archive");
    const made = spawnSync(process.execPath, ["tools/release.mjs", "manifest", archive, "1.2.3", "https://h/zero-cli-1.2.3.tgz"], {
      encoding: "utf8",
    });
    expect(parseRelease(JSON.parse(made.stdout))).toEqual({
      version: "1.2.3",
      url: "https://h/zero-cli-1.2.3.tgz",
      sha256: "0eb3e36bfb24dcd9bb1d1bece1531216b59539a8fde17ee80224af0653c92aa3",
      node: "20",
    });
  });

  it("moves the formula's address and checksum, and nothing else", async () => {
    const { renderFormula } = await load();
    const moved = renderFormula(formula, NEWER);
    expect(moved).toBe(
      formula
        .replace("https://registry.npmjs.org/@origozero/zeromind/-/zeromind-0.8.2.tgz", NEWER.url)
        .replace("b".repeat(64), NEWER.sha256),
    );
    expect(renderFormula(moved, NEWER)).toBe(moved);
    expect(() => renderFormula("class Zero < Formula\nend\n", NEWER)).toThrow("0 `url` lines");
  });

  it("fails for a channel that lags, and states npm's lag without failing for it", async () => {
    const { channels, renderFormula, report } = await load();
    const { createHash } = await import("node:crypto");
    const release = { ...NEWER, sha256: createHash("sha256").update("archive").digest("hex") };
    const npm: Record<string, string | undefined> = { "@origozero/zeromind": "0.8.2" };
    const get = async (url: string) => {
      if (url.endsWith("/dist.json")) return new Response(JSON.stringify(release));
      if (url.endsWith(".tgz")) return new Response("archive");
      const version = npm[/npmjs\.org\/(.*)\/latest$/.exec(url)![1]];
      return version ? new Response(JSON.stringify({ version })) : new Response("", { status: 404 });
    };
    const behind = report(await channels(formula, get));
    expect(behind.ok).toBe(false);
    expect(behind.text).toMatch(/FAIL {2}brew origozero\/tap\/zero\s+has 0\.8\.2/);
    const current = report(await channels(renderFormula(formula, release), get));
    expect(current.ok).toBe(true);
    expect(current.text).toMatch(/LAGS {2}npm @origozero\/zeromind\s+has 0\.8\.2/);
    expect(current.text).toMatch(/LAGS {2}npm @origozero\/zero\s+has nothing/);
    expect(current.text).toContain("issues/93");
    npm["@origozero/zeromind"] = npm["@origozero/zero"] = release.version;
    expect(report(await channels(renderFormula(formula, release), get)).text).not.toContain("LAGS");
  });
});
