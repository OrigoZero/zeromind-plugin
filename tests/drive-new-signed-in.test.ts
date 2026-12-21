// `zero new --dir <folder in a World Drive>` while signed in. A signed-in `zero new`
// makes a world in the account and keeps no local folder, so the folder named by
// --dir is refused before the sign-in decides the route.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/cli-agent", () => ({
  // A signed-in CLI: the bearer resolves, so `zero new` takes the hosted route.
  cliBearer: async () => "secret",
}));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-drive-new-"));
  mkdirSync(join(dir, "Zero", "zero"), { recursive: true });
  writeFileSync(
    join(dir, "Zero", ".zeromind-drive.json"),
    JSON.stringify({ kind: "zeromind-drive", issuer: "https://origozero.ai" }),
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it("refuses a --dir inside the drive when signed in, before any world is made", async () => {
  const { startGame } = await import("../src/cli-first-run");
  const logged: string[] = [];
  const target = join(dir, "Zero", "zero", "mygame");
  await expect(
    startGame({ name: "My Game", dir: target }, undefined, (line) => logged.push(line)),
  ).rejects.toThrow(/inside a World Drive/);
  expect(existsSync(target)).toBe(false);
  expect(logged.join("\n")).not.toMatch(/Created world|Not signed in/);
});
