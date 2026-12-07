// The engine a `zero --context` context drives, kept on this machine.
//
// `open` and `connect` pin an engine to the context; every later command of
// the context names that engine to the service (`X-ZM-Engine-Session`), so it
// reaches that engine or fails naming it, whatever other engines start on
// this machine or the service remembers. `disconnect` and `close` release it.
import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { readState, saveState, statePath } from "./cli-state.js";

/** The engine a context is pinned to. */
export type ContextPin = {
  /** The engine's bridge session id, as `zero sessions` lists it. */
  session: string;
  /** The world the engine was on when it was pinned. */
  world?: string;
  branch?: string;
  /** When it was pinned (ISO 8601). */
  pinnedAt: string;
};

/** The state file of one conversation's pin. */
const pinFile = (conversation: string): string =>
  `pin-${createHash("sha256").update(conversation).digest("hex").slice(0, 32)}.json`;

/** The engine `conversation` is pinned to, if any. */
export function contextPin(conversation: string): ContextPin | undefined {
  const pin = readState<Partial<ContextPin>>(pinFile(conversation));
  if (!pin || typeof pin.session !== "string" || pin.session === "") return undefined;
  return {
    session: pin.session,
    ...(typeof pin.world === "string" ? { world: pin.world } : {}),
    ...(typeof pin.branch === "string" ? { branch: pin.branch } : {}),
    pinnedAt: typeof pin.pinnedAt === "string" ? pin.pinnedAt : "",
  };
}

/** Pin `conversation` to the engine `pin` names. */
export function pinContext(conversation: string, pin: Omit<ContextPin, "pinnedAt">): ContextPin {
  const kept: ContextPin = { ...pin, pinnedAt: new Date().toISOString() };
  saveState(pinFile(conversation), kept);
  return kept;
}

/** Release the engine `conversation` is pinned to. */
export function unpinContext(conversation: string): void {
  try {
    unlinkSync(statePath(pinFile(conversation)));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/**
 * The pin a hosted answer states: the `session_id` and `world_guid` (and
 * `branch`) of a `session.connect` / `world.connect` that connected, as
 * `open` and `connect` return them. `undefined` for an answer that connected
 * nothing.
 */
export function pinFromAnswer(answer: unknown): Omit<ContextPin, "pinnedAt"> | undefined {
  if (!answer || typeof answer !== "object") return undefined;
  const row = answer as Record<string, unknown>;
  if (row.connected === false) return undefined;
  const session = row.session_id;
  if (typeof session !== "string" || session === "") return undefined;
  return {
    session,
    ...(typeof row.world_guid === "string" ? { world: row.world_guid } : {}),
    ...(typeof row.branch === "string" ? { branch: row.branch } : {}),
  };
}

/**
 * The error a command of a pinned context ends with when the service could not
 * reach the pinned engine: the service's own words, and which engine and world
 * the context is pinned to and how to pin it again. `undefined` when the
 * failure is about something else.
 */
export function lostPinMessage(
  context: string | undefined,
  pin: ContextPin,
  failure: string,
): string | undefined {
  if (!failure.includes(pin.session)) return undefined;
  const named = context ? `--context ${context}` : "this context";
  const flag = context ? `--context ${context} ` : "";
  const world = pin.world ? ` on world ${pin.world}` : "";
  return (
    `${named} is pinned to engine ${pin.session}${world}, which the service could not reach: ${failure}\n` +
    `The context keeps that engine until it is pinned again: zero ${flag}open ${pin.world ?? "<world>"} ` +
    `starts or connects one, zero ${flag}connect --session <id> pins a running one (zero ${flag}sessions lists them), ` +
    `and zero ${flag}disconnect releases the pin.`
  );
}
