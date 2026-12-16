// The local engine's tool list, kept from the last engine this CLI started,
// so `zero mcp` lists the engine's tools before it starts one.

import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./config.js";
import { writeAtomicOwnerOnly } from "./replacement-lock.js";

/** The file the engine's tool list is kept in. */
export const engineToolsPath = () => join(dataDir(), "engine-tools.json");

/** Keep `tools`, the list a local engine answered. */
export function saveEngineTools(tools: unknown[]): void {
  if (!tools.length) return;
  mkdirSync(dataDir(), { recursive: true });
  writeAtomicOwnerOnly(
    engineToolsPath(),
    JSON.stringify({ savedAt: new Date().toISOString(), tools }),
  );
}

/** The tool list kept from the last local engine, or none. */
export function savedEngineTools(): unknown[] {
  try {
    const saved = JSON.parse(readFileSync(engineToolsPath(), "utf8")) as { tools?: unknown };
    return Array.isArray(saved.tools) ? saved.tools : [];
  } catch {
    return [];
  }
}
