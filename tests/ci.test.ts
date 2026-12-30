import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("this public repository's checks", () => {
  // GitHub would run a workflow here on its own runners, or on a runner of ours
  // a stranger's pull request could reach. tools/ci.sh runs the checks instead.
  it("holds no GitHub Actions workflow", () => {
    expect(existsSync(join(repoRoot, ".github", "workflows"))).toBe(false);
  });

  // The engine's tools and the ones ZeroMind serves are two lists, and only a
  // look at the served one shows that a name has gone from it.
  it("compares the tools the CLI calls with ZeroMind's own list in every check and release", () => {
    const check = /^CHECK='(.*)'$/m.exec(readFileSync(join(repoRoot, "tools/ci.sh"), "utf8"))?.[1];
    expect(check).toContain("check:hosted-tools");
    const { scripts } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    expect(scripts["check:hosted-tools"]).toBe("node tools/check-hosted-tools.mjs");
  });
});
