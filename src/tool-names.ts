// The tools this CLI calls by name. ZeroMind's `/mcp` serves a list of its own
// and forwards only the engine tools on it, so a tool an engine has is not one
// every context reaches: these names are the ones each side lists. A call site
// takes one of these types, so a name outside the lists does not compile, and
// `tools/check-hosted-tools.mjs` compares `HOSTED_TOOLS` with the list
// ZeroMind publishes, in every check, every night and every release.

/**
 * What a command that runs in a game's engine may call: on ZeroMind's list and
 * on an engine's own, so it works however the context reaches its engine. The
 * engine's toolboxes (`inputSim`, `viewport`, `logs`, ...) are reached through
 * `execute` (`useTool` in `cli-first-run.ts`).
 */
export const ENGINE_TOOLS = [
  "execute",
  "wait",
  "capture",
  "play",
  "edit",
  "guides",
  "write_file",
  "set_world_cover",
] as const;

/** What a signed-in command may call on ZeroMind's `/mcp`. */
export const HOSTED_TOOLS = [
  ...ENGINE_TOOLS,
  "world.create",
  "world.list",
  "world.open",
  "world.connect",
  "world.disconnect",
  "world.launch",
  "world.undraft",
  "session.list",
  "session.connect",
  "zeromind.profile",
] as const;

export type EngineTool = (typeof ENGINE_TOOLS)[number];
export type HostedTool = (typeof HOSTED_TOOLS)[number];
