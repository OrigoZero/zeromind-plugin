import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, linkSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { cacheDir } from "./config.js";
import { writeAtomicOwnerOnly } from "./replacement-lock.js";

export const statePath = (name: string): string => join(cacheDir(), name);

export function readState<T>(name: string): T | undefined {
  try {
    return JSON.parse(readFileSync(statePath(name), "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

export const saveState = (name: string, value: unknown): void =>
  writeAtomicOwnerOnly(statePath(name), JSON.stringify(value) + "\n");

/**
 * The context a command uses when none is named: the signed-in agent's own
 * name, so one agent on a machine never needs `--context`. Several agents on
 * one machine each name their own.
 */
export function defaultContext(): string {
  try {
    return readState<{ username?: string }>("cli-agent.json")?.username || "default";
  } catch {
    return "default";
  }
}

/** A named context is scoped to this installation and the MCP endpoint. */
export async function conversationId(endpoint: string, context?: string): Promise<string> {
  const name =
    context ?? process.env.ZERO_CONTEXT ?? process.env.CODEX_THREAD_ID ?? defaultContext();
  const derive = (identity: string) =>
    `zero-cli:${createHash("sha256")
      .update(JSON.stringify([identity, endpoint, name]))
      .digest("hex")}`;
  const held = installationId();
  if (held) return derive(held);
  // The identity file is written once, whole, by whichever process is first;
  // the others take the one it wrote.
  const path = statePath(IDENTITY_FILE);
  const mine = `${IDENTITY_FILE}.${randomUUID()}`;
  saveState(mine, { id: randomUUID() });
  try {
    linkSync(statePath(mine), path);
  } catch {
    // Another process was first, or this file system has no hard links.
    if (!installationId()) copyFileSync(statePath(mine), path);
  } finally {
    unlinkSync(statePath(mine));
  }
  const id = installationId();
  if (!id) throw new Error(`${path} holds no identity; remove it and run the command again`);
  return derive(id);
}

const IDENTITY_FILE = "cli-identity.json";

/** This installation's identity, once a process wrote one. */
function installationId(): string | undefined {
  try {
    const { id } = JSON.parse(readFileSync(statePath(IDENTITY_FILE), "utf8")) as { id?: unknown };
    return typeof id === "string" && id ? id : undefined;
  } catch {
    return undefined;
  }
}
