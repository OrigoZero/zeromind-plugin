import { existsSync } from "node:fs";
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
});
