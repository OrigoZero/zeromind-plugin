// The sign-in of a computer, from outside: the built CLI as its own process,
// a stand-in ZeroMind that approves what it is told to, and a home folder of
// its own for every case.
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startMockServer, type MockServerHandle } from "../tools/mock-zeromind/index.js";

const CLI = join(process.cwd(), "dist", "index.js");
const posix = process.platform !== "win32";

let mock: MockServerHandle;
let home: string;
let config: string;
beforeEach(async () => {
  mock = await startMockServer();
  mock.state.pollInterval = 1;
  home = mkdtempSync(join(tmpdir(), "zero-sign-in-"));
  config = join(home, "config");
});
afterEach(async () => {
  await mock.stop().catch(() => undefined);
  if (existsSync(config)) chmodSync(config, 0o700);
  rmSync(home, { recursive: true, force: true });
});

type Run = { code: number | null; out: string };
const start = (args: string[], env: Record<string, string> = {}) => {
  const child = spawn(process.execPath, [CLI, ...args], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData/Roaming"),
      ZEROMIND_CONFIG_DIR: config,
      ZEROMIND_ISSUER: mock.url,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (c) => (out += String(c)));
  child.stderr.on("data", (c) => (out += String(c)));
  const ended = new Promise<Run>((done) => child.on("close", (code) => done({ code, out })));
  return {
    child,
    ended,
    /** Wait until the command printed `text`. */
    said: async (text: string) => {
      while (!out.includes(text)) {
        if (child.exitCode !== null) throw new Error(`ended without "${text}": ${out}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
  };
};
const zero = (...args: string[]) => start(args).ended;

const read = (name: string) => JSON.parse(readFileSync(join(config, name), "utf8"));
const write = (path: string, value: unknown, mode = 0o600) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode });
};
/** An install ZeroMind knows, approved as `username` when one is given. */
const install = async (username?: string) => {
  const answer = await fetch(`${mock.url}/v1/installs/register`, {
    method: "POST",
    body: JSON.stringify({ install_name: "x", public_key: "pk" }),
  });
  const made = (await answer.json()) as { install_id: string; install_secret: string };
  if (username) mock.forceApprove(made.install_id, `usr_${username}`, false, { username });
  return made;
};
/** Approve the code a person would be looking at now. */
const approve = (username: string) => {
  const row = [...mock.state.installs.values()].find((r) => r.pending_code)!;
  mock.forceApprove(row.install_id, `usr_${username}`, true, { username });
};

/** The two files 0.9.15 left: `zero login`'s own, and the link shared with the engine. */
const loginFile = (made: object, username: string) =>
  write(join(config, "cli-agent.json"), {
    ...made,
    issuer: mock.url,
    install_name: "zero-cli",
    install_private_key: "k",
    user_id: `usr_${username}`,
    username,
  });
const linkFile = (made: { install_secret: string }, username: string, more: object = {}) =>
  write(join(config, "session.json"), {
    ...made,
    install_private_key: "k",
    install_name: "zero-engine",
    session_token: made.install_secret,
    user_id: `usr_${username}`,
    ...more,
  });

/** Who the CLI acts as: its upload reaches the service with the credential it holds. */
const actsAs = async (): Promise<string> => {
  const result = await zero("upload", join(process.cwd(), "LICENSE"), "--world", "none");
  // The stand-in knows no such world, and says so only to an agent it took.
  if (/no world of yours/.test(result.out)) return "signed in";
  return result.out;
};

it.each(["zero login", "zeromind link"])(
  "a person signed in by 0.9.15's %s stays signed in, with the same files",
  async (way) => {
    const made = await install("ada");
    const [name, put] = way === "zero login" ? ["cli-agent.json", loginFile] : ["session.json", linkFile];
    (put as typeof loginFile)(made, "ada");
    const before = readFileSync(join(config, name as string), "utf8");
    expect(await actsAs()).toBe("signed in");
    expect(await actsAs()).toBe("signed in");
    expect(readFileSync(join(config, name as string), "utf8")).toBe(before);
    const login = await zero("login", "--no-browser");
    expect(login).toEqual({ code: 0, out: "Signed in as agent @ada.\n" });
    expect(await actsAs()).toBe("signed in");
    expect(mock.state.linkCodeRequests).toBe(0);
    expect(mock.state.installs.size).toBe(1);
  },
);

it("keeps acting as zero login's agent where the computer is linked as another too", async () => {
  linkFile(await install("engine-bot"), "engine-bot");
  loginFile(await install("ada"), "ada");
  expect((await zero("login")).out).toBe("Signed in as agent @ada.\n");
  const out = await zero("logout");
  expect(out.code).toBe(0);
  expect(out.out).toContain("CLI authorization revoked.");
  expect(out.out).toContain("still linked");
  expect(existsSync(join(config, "cli-agent.json"))).toBe(false);
  expect((await zero("login")).out).toBe("Signed in as agent @engine-bot.\n");
});

it("two commands signing in at one moment ask for one approval and both end signed in", async () => {
  const runs = [start(["login", "--no-browser"]), start(["link"])];
  const first = await Promise.race(
    runs.map(async (run, i) => run.said("user_code=").then(() => i)),
  );
  await runs[1 - first].said("Waiting for another sign-in");
  approve("ada");
  const ended = await Promise.all(runs.map((run) => run.ended));
  expect(ended.map((r) => r.code)).toEqual([0, 0]);
  expect(ended[0].out).toContain("Signed in as agent @ada.");
  expect(ended[1].out).toMatch(/(Already l|L)inked: this machine acts as @ada\./);
  expect(mock.state.linkCodeRequests).toBe(1);
  expect(mock.state.installs.size).toBe(1);
  expect(await actsAs()).toBe("signed in");
}, 20_000);

it.skipIf(!posix)("a sign-in that was killed leaves no lock, and its install is approved by the next", async () => {
  const killed = start(["login", "--no-browser"]);
  await killed.said("user_code=");
  killed.child.kill("SIGKILL");
  await killed.ended;
  // What 0.9.15 left when it died holding its lock.
  mkdirSync(join(config, "cli-credentials.lock"));
  const next = start(["login", "--no-browser"]);
  await next.said("user_code=");
  approve("ada");
  expect((await next.ended).code).toBe(0);
  expect(mock.state.installs.size).toBe(1);
}, 20_000);

it.each(["login", "link"])(
  "%s asks again when the install was revoked or ZeroMind forgot it",
  async (command) => {
    const made = await install("ada");
    linkFile(made, "ada");
    // Revoked by its person: the install is there, and approved no more.
    mock.state.installs.get(made.install_id)!.linked = false;
    const again = start([command, "--username", "ada"]);
    await again.said("user_code=");
    approve("ada");
    expect((await again.ended).code).toBe(0);
    expect(read("session.json")).toMatchObject({ install_id: made.install_id, install_user_id: "usr_ada" });
    // Gone altogether: nothing can approve it, so a new one takes its place.
    mock.state.installs.clear();
    write(join(config, "session.json"), { ...read("session.json"), issuer: mock.url });
    const anew = start([command]);
    await anew.said("user_code=");
    approve("grace");
    expect((await anew.ended).code).toBe(0);
    const held = read("session.json");
    expect(held.install_id).not.toBe(made.install_id);
    expect(held.session_token).toBe(held.install_secret);
    expect(held.install_user_id).toBe("usr_grace");
    expect(await actsAs()).toBe("signed in");
  },
  20_000,
);

it("replaces zero login's own file when its agent was revoked", async () => {
  const made = await install("ada");
  loginFile(made, "ada");
  mock.state.installs.delete(made.install_id);
  expect(await actsAs()).toMatch(/401.*zeromind login/);
  const again = start(["login", "--no-browser"]);
  await again.said("user_code=");
  approve("ada");
  expect((await again.ended).code).toBe(0);
  expect(existsSync(join(config, "cli-agent.json"))).toBe(false);
  expect(await actsAs()).toBe("signed in");
}, 20_000);

it("with no network, keeps the sign-in and says what did not answer", async () => {
  const made = await install("ada");
  linkFile(made, "ada");
  const before = readFileSync(join(config, "session.json"), "utf8");
  await mock.stop();
  const link = await zero("link");
  expect(link).toEqual({ code: 0, out: "Already linked: this machine acts as your bot.\n" });
  for (const command of ["unlink", "logout"]) {
    const out = await zero(command);
    expect(out.code).toBe(1);
    expect(out.out).toMatch(/kept as it was: Could not reach 127\.0\.0\.1:\d+.*ECONNREFUSED/);
  }
  expect(readFileSync(join(config, "session.json"), "utf8")).toBe(before);
  rmSync(join(config, "session.json"));
  const login = await zero("login");
  expect(login.code).toBe(1);
  expect(login.out).toMatch(/Could not reach 127\.0\.0\.1:\d+/);
  expect(existsSync(join(config, "session.json"))).toBe(false);
}, 20_000);

it("revokes and replaces a sign-in only at the service it belongs to", async () => {
  linkFile(await install("ada"), "ada", { issuer: "https://zeromind.example" });
  const before = readFileSync(join(config, "session.json"), "utf8");
  for (const command of ["link", "login", "unlink", "logout"]) {
    const out = await zero(command);
    expect(out.code).toBe(1);
    expect(out.out).toContain("signed in to https://zeromind.example");
  }
  expect(readFileSync(join(config, "session.json"), "utf8")).toBe(before);
}, 20_000);

it("does not take another service's word that the sign-in is gone", async () => {
  linkFile({ install_id: "inst_prod", install_secret: "ins_sec_prod" } as never, "ada");
  const before = readFileSync(join(config, "session.json"), "utf8");
  const out = await zero("link");
  expect(out.code).toBe(1);
  expect(out.out).toContain("may belong to another service");
  expect(readFileSync(join(config, "session.json"), "utf8")).toBe(before);
});

it.skipIf(!posix || process.getuid?.() === 0)(
  "in a folder it cannot write, stays signed in, and says so before a person is asked to approve",
  async () => {
    linkFile(await install("ada"), "ada");
    expect(await actsAs()).toBe("signed in");
    chmodSync(config, 0o500);
    expect(await actsAs()).toBe("signed in");
    expect((await zero("link")).out).toBe("Already linked: this machine acts as @ada.\n");
    chmodSync(config, 0o700);
    rmSync(config, { recursive: true });
    mkdirSync(config, { mode: 0o500 });
    const out = await zero("login");
    expect(out.code).toBe(1);
    expect(out.out).toMatch(/Cannot write in .*config \(EACCES\).*ZEROMIND_CONFIG_DIR/);
    expect((await zero("sessions")).out).toMatch(/Cannot write in .*config \(EACCES\)/);
    expect(mock.state.installs.size).toBe(1);
  },
  20_000,
);

it.skipIf(!posix)("keeps every file that holds a secret to its owner, and prints none", async () => {
  // A settings file readable by others, as 0.9.15's link made it, and a harness's.
  const old = await install();
  write(join(home, ".claude/settings.json"), { model: "m", env: { ZEROMIND_INSTALL_SECRET: old.install_secret } }, 0o644);
  write(join(home, ".cursor/mcp.json"), {
    mcpServers: { zeromind: { url: `${mock.url}/mcp`, headers: { Authorization: `Bearer ${old.install_secret}` } } },
  }, 0o644);
  const run = start(["login", "--no-browser"]);
  await run.said("user_code=");
  approve("ada");
  const { out } = await run.ended;
  const files = [
    ...readdirSync(config).map((f) => join(config, f)),
    join(home, ".claude/settings.json"),
    join(home, ".cursor/mcp.json"),
  ];
  expect(files).toContain(join(config, "session.json"));
  for (const file of files) expect([file, statSync(file).mode & 0o077]).toEqual([file, 0]);
  expect(statSync(config).mode & 0o077).toBe(0);
  expect(out).not.toMatch(/ins_sec_|PRIVATE KEY/);
}, 20_000);

it("commands that run first at one moment agree on this installation's identity", async () => {
  const module = JSON.stringify(new URL("../dist/cli-state.js", import.meta.url).href);
  const script = `import(${module}).then(async (m) => console.log(await m.conversationId("https://x/mcp", "c")))`;
  const ids = await Promise.all(
    Array.from({ length: 6 }, () => {
      const child = spawn(process.execPath, ["-e", script], {
        env: { ...process.env, ZEROMIND_CONFIG_DIR: config },
        stdio: ["ignore", "pipe", "inherit"],
      });
      let out = "";
      child.stdout.on("data", (c) => (out += String(c)));
      return new Promise<string>((done) => child.on("close", () => done(out.trim())));
    }),
  );
  expect(ids[0]).toMatch(/^zero-cli:[0-9a-f]{64}$/);
  expect(new Set(ids).size).toBe(1);
  expect(readdirSync(config)).toEqual(["cli-identity.json"]);
});

// The copies `zeromind install` pasted (#69).
it("linking again puts the new secret into the configs that hold the old one, and leaves another agent's", async () => {
  const bob = await install("bob");
  const entry = (secret: string, url = `${mock.url}/mcp`) => ({
    // A comment and an unrelated server stay as they are.
    mcpServers: { other: { url: "https://example.com" }, zeromind: { url, headers: { Authorization: `Bearer ${secret}` } } },
  });
  const gone = await install();
  write(join(home, ".cursor/mcp.json"), JSON.stringify(entry(gone.install_secret), null, 4));
  write(join(home, ".codex/config.toml"), `# mine\n[mcp_servers.zeromind]\nurl = "${mock.url}/mcp"\nhttp_headers = { "Authorization" = "Bearer ${gone.install_secret}" }\n`);
  write(join(home, ".gemini/settings.json"), entry(bob.install_secret));
  const elsewhere = entry("ins_sec_elsewhere", "https://origozero.ai/mcp");
  write(join(home, ".codeium/windsurf/mcp_config.json"), elsewhere);
  // The engine linked the computer; the CLI finds it linked.
  const now = await install("ada");
  linkFile(now, "ada");
  const { out } = await zero("link");
  expect(out).toContain("Already linked: this machine acts as @ada.");
  expect(out).toMatch(/cursor: updated .*mcp\.json/);
  expect(out).toMatch(/codex: updated .*config\.toml/);
  expect(readFileSync(join(home, ".cursor/mcp.json"), "utf8")).toBe(JSON.stringify(entry(now.install_secret), null, 4));
  expect(readFileSync(join(home, ".codex/config.toml"), "utf8")).toMatch(new RegExp(`^# mine[^]*Bearer ${now.install_secret}"`));
  expect(JSON.parse(readFileSync(join(home, ".gemini/settings.json"), "utf8"))).toEqual(entry(bob.install_secret));
  expect(JSON.parse(readFileSync(join(home, ".codeium/windsurf/mcp_config.json"), "utf8"))).toEqual(elsewhere);
  // Nothing in Claude Code reads the variable, so its settings get no copy.
  expect(existsSync(join(home, ".claude/settings.json"))).toBe(false);
});

it("hands Claude Code the secret where one of its entries reads the variable", async () => {
  const now = await install("ada");
  linkFile(now, "ada");
  const plugin = join(home, "plugin");
  write(join(plugin, ".mcp.json"), '{"zeromind":{"headers":{"Authorization":"Bearer ${ZEROMIND_INSTALL_SECRET}"}}}');
  write(join(home, ".claude/plugins/installed_plugins.json"), {
    version: 2,
    plugins: { "zeromind@zeromind": [{ scope: "user", installPath: plugin }] },
  });
  expect((await zero("link")).out).toContain("Claude Code: updated");
  const settings = JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8"));
  expect(settings).toEqual({ env: { ZEROMIND_INSTALL_SECRET: now.install_secret } });
});

it("the Claude Code plugin reads the sign-in itself at each connection", async () => {
  const helper = () =>
    JSON.parse(
      spawnSync(process.execPath, [join(process.cwd(), "hooks/sign-in-headers.mjs")], {
        env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ZEROMIND_CONFIG_DIR: config },
        encoding: "utf8",
      }).stdout,
    );
  const entry = JSON.parse(readFileSync(".mcp.json", "utf8")).zeromind;
  expect(entry.headers).toEqual({ "X-ZM-Harness": "claude-code" });
  expect(entry.headersHelper).toBe('node "${CLAUDE_PLUGIN_ROOT}/hooks/sign-in-headers.mjs"');
  // Not signed in: no header, so Claude Code signs in through the browser.
  expect(helper()).toEqual({});
  // The copy in Claude Code's settings stands in where the sign-in is not found.
  write(join(home, ".claude/settings.json"), { env: { ZEROMIND_INSTALL_SECRET: "ins_sec_copy" } });
  expect(helper()).toEqual({ Authorization: "Bearer ins_sec_copy" });
  const one = await install("ada");
  linkFile(one, "ada");
  expect(helper()).toEqual({ Authorization: `Bearer ${one.install_secret}` });
  const two = await install("ada");
  linkFile(two, "ada", { session_token: "ses_person", install_user_id: "usr_ada" });
  expect(helper()).toEqual({
    Authorization: `Bearer ${two.install_secret}`,
  });
  rmSync(join(home, ".claude"), { recursive: true });
  // Registered beside a person's session and approved by nobody yet.
  linkFile(two, "person", { session_token: "ses_person", install_name: "zero-cli" });
  expect(helper()).toEqual({});
});

it("the Claude Code plugin tells a person who only exports the secret the one step, and nobody else", async () => {
  const note = (env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [join(process.cwd(), "hooks/exported-secret.mjs")], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ZEROMIND_CONFIG_DIR: config, ...env },
      encoding: "utf8",
    }).stdout;
  const exported = { ZEROMIND_INSTALL_SECRET: "ins_sec_exported" };
  const hooks = JSON.parse(readFileSync("hooks/hooks.json", "utf8")).hooks;
  expect(hooks.SessionStart[0].hooks[0].command).toBe('node "${CLAUDE_PLUGIN_ROOT}/hooks/exported-secret.mjs"');
  expect(note()).toBe("");
  const { systemMessage } = JSON.parse(note(exported));
  expect(systemMessage).toContain(
    "claude mcp add --scope user --transport http zeromind https://origozero.ai/mcp --header 'Authorization: Bearer ${ZEROMIND_INSTALL_SECRET}'",
  );
  expect(systemMessage).not.toContain("ins_sec_exported");
  // The step is done.
  write(join(home, ".claude.json"), '{"mcpServers":{"zeromind":{"headers":{"Authorization":"Bearer ${ZEROMIND_INSTALL_SECRET}"}}}}');
  expect(note(exported)).toBe("");
  rmSync(join(home, ".claude.json"));
  // Linked, or copied into Claude Code's settings: the plugin finds it.
  linkFile(await install("ada"), "ada");
  expect(note(exported)).toBe("");
  rmSync(join(config, "session.json"));
  write(join(home, ".claude/settings.json"), { env: exported });
  expect(note(exported)).toBe("");
});
