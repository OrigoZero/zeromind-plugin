import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolOutcome } from "../src/mcp-client.js";
import {
  parseNew,
  publishGuestWorld,
  publishWorld,
  readGuide,
  runLuau,
  runSource,
  saveCapture,
  shellQuote,
} from "../src/cli-first-run.js";
import { doctorChecks, formatChecks, type DoctorServices } from "../src/cli-doctor.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const ok = (value: unknown, content?: unknown[]): ToolOutcome => ({
  text: JSON.stringify(value),
  isError: false,
  structuredContent: value,
  ...(content ? { content } : {}),
});

it("parses zero new and refuses what does not fit together", () => {
  expect(parseNew(["My Game"])).toEqual({ name: "My Game" });
  expect(parseNew(["My Game", "--software-rendering", "--width", "320"])).toMatchObject({
    softwareRendering: true,
    width: 320,
  });
  expect(() => parseNew([])).toThrow('zero new "<name>"');
  expect(() => parseNew(["a", "b"])).toThrow("Unexpected argument: b");
  expect(() => parseNew(["a", "--width"])).toThrow("--width requires a value");
  expect(() => parseNew(["a", "--window", "--software-rendering"])).toThrow("headless");
});

it("reads the Luau zero run names: inline, a file, or stdin", () => {
  dir = mkdtempSync(join(tmpdir(), "zero-run-"));
  const file = join(dir, "main.luau");
  writeFileSync(file, "return 7");
  expect(runSource(["return 1"])).toEqual({ code: "return 1", json: false });
  expect(runSource([file, "--json"])).toEqual({ code: "return 7", json: true });
  expect(runSource(["-f", file]).code).toBe("return 7");
  expect(runSource(["-"], () => "return 9").code).toBe("return 9");
  expect(() => runSource([])).toThrow("Usage: zero run");
  expect(() => runSource(["return 1", "return 2"])).toThrow("one piece of Luau");
  expect(() => runSource(["-f"])).toThrow("-f requires a value");
});

it("prints the returned value to stdout and the logs to stderr", async () => {
  const out: string[] = [],
    err: string[] = [];
  const client = { callTool: async () => ok({ result: { x: 1 }, logs: ["[info] hi"] }) };
  expect(await runLuau(client, "return {x=1}", false, (s) => out.push(s), (s) => err.push(s))).toBe(0);
  expect(JSON.parse(out.join(""))).toEqual({ x: 1 });
  expect(err.join("")).toBe("[info] hi\n");
  const text = { callTool: async () => ok({ result: "hello" }) };
  out.length = 0;
  await runLuau(text, "return 'hello'", false, (s) => out.push(s), () => {});
  expect(out.join("")).toBe("hello\n");
  const failing = { callTool: async (): Promise<ToolOutcome> => ({ text: "line 1: boom", isError: true }) };
  await expect(runLuau(failing, "error('boom')", false, () => {}, () => {})).rejects.toThrow("boom");
});

it("saves the captured image, and refuses a file name for another format", () => {
  dir = mkdtempSync(join(tmpdir(), "zero-capture-"));
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const answer = ok({}, [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
  const saved = saveCapture(answer, join(dir, "shot.png"));
  expect(readFileSync(saved.path)).toEqual(png);
  expect(saved).toMatchObject({ mimeType: "image/png", bytes: 4 });
  expect(() => saveCapture(answer, join(dir!, "shot.jpg"))).toThrow("name the file with .png");
  expect(() => saveCapture(ok({ text: "no image" }), join(dir!, "x.png"))).toThrow("answered no image");
  expect(() => saveCapture({ text: "No engine is connected", isError: true }, undefined)).toThrow(
    "No engine is connected",
  );
});

it("publishes: commits what changed, pushes, takes the world out of draft and names its address", async () => {
  const calls: string[] = [],
    shell: string[] = [];
  const client = {
    callTool: async (name: string, args: Record<string, unknown>) => {
      calls.push(`${name} ${JSON.stringify(args)}`);
      if (name === "session.list")
        return ok({ pinned: "s1", sessions: [{ session_id: "s1", world_guid: "w-guid" }] });
      return ok({ guid: "w-guid", undrafted: true, visibility: "public", note: "The world is now public." });
    },
  };
  const run = async (command: string) => {
    shell.push(command);
    return {
      stdout: command.includes("status") ? "Changes to be committed:\n  new file: main.luau\n" : "ok\n",
      stderr: "",
      exitCode: 0,
    };
  };
  const result = await publishWorld(client, { message: "it's done", keepDraft: false }, run, () => {});
  expect(shell).toEqual(["zm add . && zm status", "zm commit -m 'it'\\''s done'", "zm push"]);
  expect(calls[1]).toBe('world.undraft {"world":"w-guid"}');
  expect(result).toMatchObject({ world: "w-guid", visibility: "public" });
  expect(String(result.url)).toMatch(/\/worlds\/w-guid$/);
  // Nothing new: no commit; a kept draft: no undraft.
  shell.length = 0;
  calls.length = 0;
  const clean = async (command: string) => {
    shell.push(command);
    return { stdout: "On branch main\n\nnothing to commit, working tree clean\n", stderr: "", exitCode: 0 };
  };
  await publishWorld(client, { message: "m", keepDraft: true }, clean, () => {});
  expect(shell).toEqual(["zm add . && zm status", "zm push"]);
  expect(calls.map((c) => c.split(" ")[0])).toEqual(["session.list"]);
  const failing = async () => ({ stdout: "", stderr: "rejected: behind", exitCode: 1 });
  await expect(publishWorld(client, { message: "m", keepDraft: true }, failing, () => {})).rejects.toThrow(
    "zm add failed: rejected: behind",
  );
  const unpinned = { callTool: async () => ok({ sessions: [] }) };
  await expect(publishWorld(unpinned, { message: "m", keepDraft: true }, clean, () => {})).rejects.toThrow(
    'zero new "<name>"',
  );
});

it("quotes for the engine's shell", () => {
  expect(shellQuote("a b")).toBe("'a b'");
  expect(shellQuote("it's")).toBe("'it'\\''s'");
});

it("reads the guide index, a guide by path, and falls back to a search", async () => {
  const asked: Array<Record<string, unknown>> = [];
  const client = {
    callTool: async (_name: string, args: Record<string, unknown>): Promise<ToolOutcome> => {
      asked.push(args);
      if (args.path === "missing") return { text: "no guide at missing", isError: true };
      if (args.path) return ok({ content: "# Guide body" });
      if (args.query) return ok({ results: [{ path: "a/b", title: "Found" }] });
      return ok({ guides: [{ path: "getting-started", title: "Getting started" }] });
    },
  };
  expect(await readGuide(client, undefined)).toContain("getting-started  Getting started");
  expect(await readGuide(client, "scenes")).toBe("# Guide body");
  expect(await readGuide(client, "missing")).toBe("a/b  Found");
  expect(await readGuide(client, "two words")).toBe("a/b  Found");
  expect(asked.slice(-1)[0]).toEqual({ query: "two words" });
});

const services = (over: Partial<DoctorServices> = {}): DoctorServices => ({
  nodeVersion: "v24.1.0",
  platform: "linux",
  arch: "x64",
  env: {},
  cLibrary: { glibc: "2.39" },
  osRelease: 'PRETTY_NAME="Ubuntu 24.04.3 LTS"\nID=ubuntu\n',
  feed: async () => ({ ok: true, status: 200, latest: "0.0.9" }),
  agent: async () => ({ username: "tester" }),
  installed: async () => ({ binary: "/e/native", version: "0.0.9" }),
  help: async () => ({ ok: true }),
  renderer: async () => ({ adapter: "GPU", kind: "gpu" }),
  ...over,
});

it("doctor passes a ready machine and names the fix for each failure", async () => {
  expect((await doctorChecks(services())).every((c) => c.status === "ok")).toBe(true);
  const old = await doctorChecks(services({ nodeVersion: "v18.19.0" }));
  expect(old[0]).toMatchObject({ name: "node", status: "fail" });
  const arm = await doctorChecks(services({ arch: "arm64" }));
  expect(arm.find((c) => c.name === "platform")?.status).toBe("fail");
  expect(arm.some((c) => c.name === "engine")).toBe(false);
  const tls = await doctorChecks(
    services({
      feed: async () => {
        throw Object.assign(new Error("fetch failed"), { cause: { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" } });
      },
    }),
  );
  expect(tls.find((c) => c.name === "service")?.fix).toContain("SSL_CERT_FILE");
  // An allowlist proxy that refuses the service is named, with its answer and the host to allow (#99).
  const refused = await doctorChecks(
    services({
      env: { HTTPS_PROXY: "http://proxy:3128" },
      feed: async () => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("Request was cancelled."), {
            cause: Object.assign(new Error("Proxy response (403) !== 200 when HTTP Tunneling"), {
              code: "UND_ERR_ABORTED",
            }),
          }),
        });
      },
    }),
  );
  const service = refused.find((c) => c.name === "service")!;
  expect(service.status).toBe("fail");
  expect(service.detail).toMatch(/the proxy proxy:3128 refused \S+ \(HTTP 403\)/);
  expect(service.fix).toMatch(/allow \S+/);
  // A C library older than the engine's is named before any engine step (#97).
  const jammy = await doctorChecks(
    services({ cLibrary: { glibc: "2.35" }, osRelease: 'PRETTY_NAME="Ubuntu 22.04.5 LTS"\nID=ubuntu\n' }),
  );
  const clib = jammy.find((c) => c.name === "c library")!;
  expect(clib.status).toBe("fail");
  expect(clib.detail).toContain("needs glibc 2.39 or newer; this system (Ubuntu 22.04.5 LTS) has glibc 2.35");
  expect(clib.fix).toContain("Ubuntu 24.04, Debian 13");
  expect(jammy.find((c) => c.name === "service")?.status).toBe("ok");
  expect(jammy.some((c) => c.name === "engine" || c.name === "libraries")).toBe(false);
  expect((await doctorChecks(services())).find((c) => c.name === "c library")?.status).toBe("ok");
  const loggedOut = await doctorChecks(services({ agent: async () => ({ error: "not signed in" }) }));
  expect(loggedOut.find((c) => c.name === "login")?.fix).toContain("zero login");
  const library = await doctorChecks(
    services({
      help: async () => ({
        ok: false,
        output: "native: error while loading shared libraries: libdbus-1.so.3: cannot open shared object file",
      }),
    }),
  );
  const missing = library.find((c) => c.name === "libraries")!;
  expect(missing.status).toBe("fail");
  expect(missing.detail).toContain("libdbus-1.so.3");
  expect(library.some((c) => c.name === "renderer")).toBe(false);
  const cpuOnly = await doctorChecks(
    services({
      renderer: async (_b, cpu) => (cpu ? { adapter: "llvmpipe", kind: "cpu" } : { error: "no adapter" }),
    }),
  );
  expect(cpuOnly.find((c) => c.name === "renderer")).toMatchObject({ status: "ok" });
  expect(cpuOnly.find((c) => c.name === "renderer")?.detail).toContain("llvmpipe");
  const none = await doctorChecks(services({ renderer: async () => ({ error: "no adapter" }) }));
  expect(none.find((c) => c.name === "renderer")?.fix).toContain("--software-rendering");
  expect(formatChecks(none)).toMatch(/FAIL\s+renderer/);
});

it("zero new sets up a CPU renderer for a refused renderer check or a missing library, nothing else", async () => {
  const { rendererUnavailable } = await import("../src/cli-first-run.js");
  expect(rendererUnavailable(new Error("Headless renderer check failed: no adapter"))).toBe(true);
  expect(rendererUnavailable(new Error("The engine cannot start: this system has no libdbus-1.so.3, a shared library"))).toBe(true);
  expect(rendererUnavailable(new Error("World not found: x"))).toBe(false);
  expect(rendererUnavailable(new Error("Engine readiness timed out."))).toBe(false);
});

it("takes Luau that starts with a comment, and widths from 1", () => {
  expect(runSource(["-- check\nreturn 1"]).code).toBe("-- check\nreturn 1");
  expect(() => runSource(["--jsn"])).toThrow("Unexpected argument: --jsn");
  expect(() => parseNew(["a", "--width", "0"])).toThrow("from 1");
  expect(parseNew(["a", "--idle-minutes", "0"]).idleMinutes).toBe(0);
});

it("publishes a guest's world: pushes, shares it by link and names the play and claim links", async () => {
  const { createServer } = await import("node:http");
  const { saveState } = await import("../src/cli-state.js");
  dir = mkdtempSync(join(tmpdir(), "zm-guest-publish-"));
  process.env.ZEROMIND_CONFIG_DIR = dir;
  let shares = 0;
  const server = createServer((req, res) => {
    res.writeHead(req.url === "/v1/worlds/w-g/share" && shares++ === 0 ? 200 : 403, {
      "content-type": "application/json",
    });
    res.end(
      JSON.stringify(
        shares === 1
          ? {
              play_url: "https://zm/play/w-g",
              claim_url: "https://zm/claim/gcl_1",
              expires_at: "2027-01-14T00:00:00Z",
              visibility: "unlisted",
            }
          : { error: { message: "a guest's worlds stay private", details: { limit: "visibility" } } },
      ),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.ZEROMIND_ISSUER = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    saveState("guest.json", {
      issuer: process.env.ZEROMIND_ISSUER,
      user_id: "g",
      session_token: "ses_g",
      expires_at: "2027-01-14T00:00:00Z",
    });
    const shell: string[] = [];
    const run = async (command: string) => {
      shell.push(command);
      return { stdout: "ok\n", stderr: "", exitCode: 0 };
    };
    const lines: string[] = [];
    const shared = await publishGuestWorld("w-g", { message: "v1", keepDraft: false }, run, (l) => lines.push(l));
    expect(shell).toEqual(["zm add . && zm status", "zm commit -m 'v1'", "zm push"]);
    expect(shared).toMatchObject({
      world: "w-g",
      play_url: "https://zm/play/w-g",
      claim_url: "https://zm/claim/gcl_1",
      visibility: "unlisted",
    });
    expect(lines.join("\n")).toMatch(/Give the person both links/);
    // Refused: the world is pushed, and the answer says why it is not shared.
    const refused = await publishGuestWorld("w-g", { message: "v2", keepDraft: false }, run, () => {});
    expect(refused).toMatchObject({ world: "w-g", pushed: true, shared: false });
    expect(String(refused.note)).toMatch(/stay private/);
  } finally {
    server.close();
    delete process.env.ZEROMIND_CONFIG_DIR;
    delete process.env.ZEROMIND_ISSUER;
  }
});

it("waits through every way the engine says its live connection is coming back", async () => {
  const { reconnecting } = await import("../src/cli-first-run.js");
  expect(reconnecting("world.add_all: not connected to the live backend yet")).toBe(true);
  expect(
    reconnecting(
      "world: stage_open failed: stage_open: SDK error: stage_open: live connection dropped: None (SDK pump stopped: SDK pump exited cleanly) before the callback could fire",
    ),
  ).toBe(true);
  expect(reconnecting("rejected: behind")).toBe(false);
});
