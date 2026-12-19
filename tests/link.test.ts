import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { startMockServer, type MockServerHandle } from "../tools/mock-zeromind/index.js";
import { updateCache, withTmpConfigDir } from "./helpers/tmp-config.js";
import { ensureRegistered, unlink } from "../src/sign-in.js";
import { loadCache } from "../src/config.js";

describe("link", () => {
  let server: MockServerHandle;
  let tmp: ReturnType<typeof withTmpConfigDir>;
  beforeAll(async () => {
    server = await startMockServer({ port: 0 });
  });
  afterAll(async () => {
    await server.stop();
  });
  beforeEach(() => {
    tmp = withTmpConfigDir();
    process.env.ZEROMIND_CONFIG_DIR = tmp.dir;
    process.env.ZEROMIND_ISSUER = server.url;
  });
  afterEach(() => {
    delete process.env.ZEROMIND_CONFIG_DIR;
    delete process.env.ZEROMIND_ISSUER;
    tmp.cleanup();
  });

  it("unlink severs the link and leaves a cache holding only the install empty", async () => {
    const cache = await ensureRegistered();
    server.forceApprove(cache.install_id!, "usr_test");
    expect(await unlink(cache)).toBe("revoked");
    // Nothing was in this cache but the install and its own mirror, so the
    // file goes with it.
    expect(loadCache()).toBeUndefined();
    expect(server.state.installs.get(cache.install_id!)?.linked).toBe(false);
  });

  it("unlink clears the install fields and keeps the engine's session", async () => {
    const cache = await ensureRegistered();
    server.forceApprove(cache.install_id!, "usr_test");
    // The engine signed in on this machine: its session and issuer live in
    // the same file and are not this command's to throw away.
    // 0.9.15 recorded the link's agent as `user_id` even so.
    await updateCache({
      session_token: "ses_operator",
      user_id: "usr_test",
      issuer: server.url,
      install_name: "zero-engine",
    });

    expect(await unlink({ ...cache, install_secret: cache.install_secret })).toBe("revoked");

    const after = loadCache();
    expect(after).toEqual({ session_token: "ses_operator", issuer: server.url });
  });

  it("a revoke ZeroMind answers 401 still clears the machine", async () => {
    const cache = await ensureRegistered();
    server.forceApprove(cache.install_id!, "usr_test");
    await updateCache({ session_token: "ses_operator" });
    server.state.unlinkStatus = 401;
    try {
      // 401 means ZeroMind holds no such install — the machine must not be
      // left holding a credential nothing accepts.
      expect(await unlink({ ...cache, install_secret: cache.install_secret })).toBe(
        "already-revoked",
      );
    } finally {
      server.state.unlinkStatus = undefined;
    }
    expect(loadCache()).toEqual({ session_token: "ses_operator" });
  });

  it("a revoke that fails for any other reason leaves the cache untouched", async () => {
    const cache = await ensureRegistered();
    server.forceApprove(cache.install_id!, "usr_test");
    const before = loadCache();
    server.state.unlinkStatus = 503;
    try {
      await expect(unlink({ ...cache, install_secret: cache.install_secret })).rejects.toThrow(
        /ZeroMind answered 503, so this computer's sign-in is kept as it was\. Run the command again/,
      );
    } finally {
      server.state.unlinkStatus = undefined;
    }
    expect(loadCache()).toEqual(before);
  });

  it("a revoke that cannot be sent at all leaves the cache untouched", async () => {
    const cache = await ensureRegistered();
    const before = loadCache();
    process.env.ZEROMIND_ISSUER = "http://127.0.0.1:9";
    await expect(unlink({ ...cache, install_secret: cache.install_secret })).rejects.toThrow(
      /Could not revoke this computer's sign-in, which is kept as it was: Could not reach 127\.0\.0\.1:9/,
    );
    expect(loadCache()).toEqual(before);
  });
});
