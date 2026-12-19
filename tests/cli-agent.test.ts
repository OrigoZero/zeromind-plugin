import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startMockServer, type MockServerHandle } from "../tools/mock-zeromind/index.js";
import { cliBearer, loginAgent, logoutAgent, verifyAgent } from "../src/cli-agent.js";

let server: MockServerHandle | undefined, dir: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (server) {
    await server.stop();
    server = undefined;
  }
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

it("approves an agent beside a person's own session, keeps that session, and reuses the agent on repeated login", async () => {
  server = await startMockServer({ port: 0 });
  dir = mkdtempSync(join(tmpdir(), "zero-cli-agent-"));
  vi.stubEnv("ZEROMIND_CONFIG_DIR", dir);
  vi.stubEnv("ZEROMIND_ISSUER", server.url);
  const session = join(dir, "session.json");
  const parent = { session_token: "ses_parent", issuer: server.url, user_id: "usr_person", username: "person" };
  writeFileSync(session, JSON.stringify(parent));
  writeFileSync(
    join(dir, "cli-oauth.json"),
    JSON.stringify({
      access_token: "parent-oauth",
      issuer: server.url,
      expires_at: Date.now() + 3600000,
    }),
  );
  await expect(cliBearer()).rejects.toThrow("Run zero login");
  // A sign-in nobody approved yet is no sign-in.
  await expect(
    loginAgent({
      out: () => {},
      open: async () => {},
      wait: async () => {
        throw new Error("stopped");
      },
    }),
  ).rejects.toThrow("stopped");
  await expect(cliBearer()).rejects.toThrow("Run zero login");
  const output: string[] = [];
  await loginAgent({
    username: "cli-builder",
    out: (text) => output.push(text),
    open: async (address) => {
      expect(new URL(address).searchParams.get("user_code")).toBeTruthy();
      const install = [...server!.state.installs.values()].find((row) => row.pending_code);
      expect(install?.pending_suggested_username).toBe("cli-builder");
      server!.forceApprove(install!.install_id, "agent-builder", true, { username: "cli-builder" });
    },
    wait: async () => {},
  });
  const secret = await cliBearer();
  expect((await verifyAgent(secret)).id).toBe("agent-builder");
  await loginAgent({
    username: "an-earlier-suggestion",
    out: (text) => output.push(text),
    open: async () => {
      throw new Error("Approval must be reused");
    },
  });
  expect(server.state.linkCodeRequests).toBe(2);
  expect(server.state.installs.size).toBe(1);
  const held = JSON.parse(readFileSync(session, "utf8"));
  expect(held).toMatchObject({ ...parent, install_user_id: "agent-builder", install_name: "zero-cli" });
  // There is one file, and it is the one the engine reads.
  expect(existsSync(join(dir, "cli-agent.json"))).toBe(false);
  // The agent this CLI approved was verified at approval; a command does not ask the service again.
  const reads = server.state.profileReads;
  expect(await cliBearer()).toBe(secret);
  expect(server.state.profileReads).toBe(reads);
  await logoutAgent((text) => output.push(text));
  expect(JSON.parse(readFileSync(session, "utf8"))).toEqual(parent);
  expect(server.state.installs.get(held.install_id)?.linked).toBe(false);
  expect(output.join("\n")).not.toContain(secret);
});
