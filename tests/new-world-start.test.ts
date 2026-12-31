// `zero new` signed in: the world is made to start empty by its own statement,
// so whichever engine opens it first seeds it so.
import { expect, it, vi } from "vitest";

const opened = vi.fn(async (..._args: unknown[]) => ({ session: "s-1" }));
vi.mock("../src/engine-launch.js", () => ({ openEngine: opened }));

it("makes a world that states the empty start before any engine opens it", async () => {
  const { newWorld } = await import("../src/cli-first-run.js");
  const calls: { name: string; args: unknown }[] = [];
  const client = {
    callTool: async (name: string, args: unknown) => {
      calls.push({ name, args });
      if (name !== "world.create") throw new Error(`stop at ${name}`);
      expect(opened).not.toHaveBeenCalled();
      const made = { guid: "5e1f0c2a-4577-4a00-8000-000000000001", name: "My Game" };
      return { content: [{ type: "text", text: JSON.stringify(made) }], structuredContent: made };
    },
  };
  await newWorld(
    client as unknown as Parameters<typeof newWorld>[0],
    { name: "My Game", window: true } as Parameters<typeof newWorld>[1],
    "conversation",
    () => {},
  ).catch(() => undefined);
  expect(calls[0]).toEqual({ name: "world.create", args: { name: "My Game", start: "empty" } });
  expect(opened).toHaveBeenCalledTimes(1);
});
