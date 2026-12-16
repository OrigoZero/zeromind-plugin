import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BIN = join(process.cwd(), "dist", "index.js");

describe("zeromind CLI", () => {
  it("prints help and status without a server", () => {
    const help = execFileSync("node", [BIN], { encoding: "utf8" });
    expect(help).toContain("zeromind link");
    // Help starts nothing: `zero mcp`, the one command that serves over
    // stdio, is named for an MCP host to start.
    expect(help).toMatch(/zero mcp\s+serve the engine's tools to an MCP host over stdio/);
    expect(help).toContain("claude mcp add zero -- zero mcp");

    // A config folder of its own: `status` keeps this installation's identity there.
    const config = mkdtempSync(join(tmpdir(), "zeromind-smoke-"));
    try {
      const env = { ...process.env, ZEROMIND_CONFIG_DIR: config };
      const status = execFileSync("node", [BIN, "status"], { encoding: "utf8", env });
      expect(status).toContain("not linked");
    } finally {
      rmSync(config, { recursive: true, force: true });
    }
  });

  it("names every command it dispatches", () => {
    const help = execFileSync("node", [BIN], { encoding: "utf8" });
    for (const command of ["link", "status", "unlink", "install", "upload", "open"]) {
      expect(help).toContain(`zeromind ${command}`);
    }
  });
});
