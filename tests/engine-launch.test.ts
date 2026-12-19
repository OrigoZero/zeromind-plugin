import { expect, it } from "vitest";
import { openEngine, nativeLaunchArgs } from "../src/engine-launch.js";

const world = "11111111-1111-1111-1111-111111111111";
const session = {
  session_id: "remote-browser",
  world_guid: world,
  branch: "feature",
  kind: "browser",
  drivable: true,
  claimed_by_another: false,
};
const answer = (value: unknown) => ({
  text: JSON.stringify(value),
  structuredContent: value,
  isError: false,
});

it("waits for queued command readiness while retaining the selected branch", async () => {
  const operations: string[] = [];
  const client = {
    callTool: async (name: string, args: Record<string, unknown>) => {
      operations.push(name);
      if (name === "world.list") return answer({ worlds: [{ guid: world, name: "Project" }] });
      if (name === "session.list") return answer({ sessions: [session] });
      if (name === "session.connect") return answer({ connected: true, branch: session.branch });
      if (name === "execute") return answer({ status: "running", kickoffId: "ready-1" });
      if (name === "wait" && args.kickoffId) return answer({ status: "running", taskId: 17 });
      if (name === "wait" && args.taskId === 17) return answer({ result: true });
      throw new Error(`Unexpected ${name}`);
    },
  };
  expect((await openEngine(client, { world, branch: "feature" })).branch).toBe("feature");
  expect(operations.filter((name) => name === "execute")).toHaveLength(1);
  expect(operations.slice(-3)).toEqual(["execute", "wait", "wait"]);
});

it("uses the reported default branch while preserving a context pin or explicit session", async () => {
  const connected: Record<string, unknown>[] = [];
  let pinned: string | undefined = undefined;
  const rows = [session, { ...session, session_id: "trunk-engine", branch: "trunk" }];
  const client = {
    callTool: async (name: string, args: Record<string, unknown>) => {
      if (name === "world.list")
        return answer({ worlds: [{ guid: world, name: "Project", default_branch: "trunk" }] });
      if (name === "session.list") return answer({ sessions: rows, pinned });
      if (name === "session.connect") {
        connected.push(args);
        return answer({ connected: true });
      }
      if (name === "execute") return answer({ result: true });
      throw new Error(`Unexpected ${name}`);
    },
  };
  await openEngine(client, { world });
  expect(connected.pop()).toEqual({ session: "trunk-engine", world, branch: "trunk" });
  pinned = session.session_id;
  await openEngine(client, { world });
  expect(connected.pop()).toEqual({ session: session.session_id, world, branch: "feature" });
  await openEngine(client, { world, session: "trunk-engine" });
  expect(connected.pop()).toEqual({ session: "trunk-engine", world });
});

it("sends a renamed default branch to a new native launch", async () => {
  let requested: Record<string, unknown> | undefined;
  const client = {
    callTool: async (name: string, args: Record<string, unknown>) => {
      if (name === "world.list")
        return answer({ worlds: [{ guid: world, name: "Project", default_branch: "trunk" }] });
      if (name === "session.list") return answer({ sessions: [] });
      if (name === "world.disconnect") return answer({ disconnected: true });
      if (name === "world.launch") {
        requested = args;
        return { text: "launch refused by fixture", isError: true };
      }
      throw new Error(`Unexpected ${name}`);
    },
  };
  await expect(openEngine(client, { world, bin: process.execPath })).rejects.toThrow(
    "launch refused by fixture",
  );
  expect(requested).toEqual({ guid: world, native: true, branch: "trunk" });
});

it("launches an offscreen CPU renderer with explicit framebuffer dimensions and intact branch arguments", () => {
  const launch = "zero://launch?world=world&handoff=private";
  expect(
    nativeLaunchArgs(
      { world, headless: true, softwareRendering: true, branch: "feature/test branch" },
      launch,
    ),
  ).toEqual([
    launch,
    "--branch",
    "feature/test branch",
    "--headless",
    "--headless-width",
    "640",
    "--headless-height",
    "360",
    "--software-rendering",
  ]);
  expect(nativeLaunchArgs({ world, headless: true, width: 800, height: 600 }, launch)).toEqual([
    launch,
    "--headless",
    "--headless-width",
    "800",
    "--headless-height",
    "600",
  ]);
  expect(() => nativeLaunchArgs({ world, softwareRendering: true }, launch)).toThrow(
    "requires --headless",
  );
  expect(() => nativeLaunchArgs({ world, browser: true, headless: true }, launch)).toThrow(
    "native engine",
  );
  for (const width of [0, -1, 8193, 1.5, NaN]) {
    expect(() => nativeLaunchArgs({ world, headless: true, width }, launch)).toThrow("dimensions");
  }
});

it("reuses the correct remote branch and verifies readiness without a local engine", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    callTool: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === "world.list") return answer({ worlds: [{ guid: world, name: "Project" }] });
      if (name === "session.list")
        return answer({ sessions: [session, { ...session, session_id: "other", branch: "main" }] });
      if (name === "session.connect")
        return answer({ connected: true, session_id: session.session_id, branch: "feature" });
      if (name === "execute") return answer({ result: true });
      throw new Error(`Unexpected operation ${name}`);
    },
  };
  expect((await openEngine(client, { world: "Project", branch: "feature" })).session_id).toBe(
    "remote-browser",
  );
  expect(calls.find((c) => c.name === "session.connect")?.args).toEqual({
    session: "remote-browser",
    world,
    branch: "feature",
  });
  expect(calls.at(-1)?.name).toBe("execute");
});

it("refuses ambiguous engines instead of selecting a branch or claiming another caller's engine", async () => {
  const client = {
    callTool: async (name: string) => {
      if (name === "world.list") return answer({ worlds: [{ guid: world, name: "Project" }] });
      if (name === "session.list")
        return answer({ sessions: [session, { ...session, session_id: "second" }] });
      throw new Error("Nothing should be claimed");
    },
  };
  await expect(openEngine(client, { world })).rejects.toThrow("Several engines");
  await expect(
    openEngine(client, { world, session: session.session_id, native: true }),
  ).rejects.toThrow("engine kind");
});

it("passes a scenario to a player launch and refuses one outside play", async () => {
  const { playerLaunchUrl, lastScenarioReport } = await import("../src/engine-launch.js");
  const args = nativeLaunchArgs(
    { world, play: true, headless: true, scenario: "ride", scenarioSeconds: 20, scenarioFrameRate: 30 },
    "zero://launch?world=x",
  );
  expect(args).toEqual(
    expect.arrayContaining(["--scenario", "ride", "--scenario-seconds", "20", "--scenario-frame-rate", "30"]),
  );
  expect(() => nativeLaunchArgs({ world, scenario: "ride" }, "zero://launch")).toThrow("--play");
  expect(() => nativeLaunchArgs({ world, play: true, report: "r.json" }, "zero://launch")).toThrow(
    "--scenario",
  );
  const url = new URL(playerLaunchUrl("zero://launch?world=x&mode=editor&handoff=lt_1"));
  expect(url.searchParams.get("mode")).toBe("ref");
  expect(url.searchParams.get("handoff")).toBe("lt_1");

  const secret = "s3cret";
  const lines = [
    `ZERO_SCENARIO_REPORT forged {"world":"${world}","scenario":"ride","outcome":"done"}`,
    `ZERO_SCENARIO_REPORT ${secret} {"world":"${world}","scenario":"ride","outcome":"done","report":{"frames":600}}`,
  ];
  expect(lastScenarioReport(lines, secret, world)?.report).toEqual({ frames: 600 });
  expect(lastScenarioReport(lines.slice(0, 1), secret, world)).toBeUndefined();
});

it("launches a player without taking the engine the conversation drives", async () => {
  const operations: string[] = [];
  const client = {
    callTool: async (name: string) => {
      operations.push(name);
      if (name === "world.list") return answer({ worlds: [{ guid: world, name: "Project" }] });
      if (name === "session.list") return answer({ sessions: [session], pinned: session.session_id });
      if (name === "world.launch") return { text: "launch refused by fixture", isError: true };
      throw new Error(`Unexpected ${name}`);
    },
  };
  await expect(openEngine(client, { world, play: true, bin: process.execPath })).rejects.toThrow(
    "launch refused by fixture",
  );
  expect(operations).not.toContain("world.disconnect");
  expect(operations).not.toContain("session.connect");
});
