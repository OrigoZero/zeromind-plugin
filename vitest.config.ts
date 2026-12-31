import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The commands the tests run ask nobody whether a newer CLI is out; the
    // cases about that turn it on.
    env: { ZERO_NO_UPDATE_CHECK: "1" },
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: "forks",
    poolOptions: { forks: { singleFork: false } },
  },
});
