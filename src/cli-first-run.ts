// The short commands that take a newcomer from an installed CLI to a game:
// `zero new`, `zero run`, `zero capture`, `zero publish`, `zero guide`. Each is
// one hosted call (or a few) on the conversation's engine, with the default
// context, so none needs `--context`.

import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { McpHttpClient, type ToolOutcome } from "./mcp-client.js";
import { cliBearer } from "./cli-agent.js";
import { conversationId } from "./cli-state.js";
import { remoteUrl } from "./server-spec.js";
import { executeAndWait } from "./engine-execution.js";
import { issuer } from "./zeromind-client.js";

/** The commands this module runs. */
export const FIRST_RUN_COMMANDS = ["new", "run", "capture", "publish", "guide"] as const;
export type FirstRunCommand = (typeof FIRST_RUN_COMMANDS)[number];

export const FIRST_RUN_HELP = `zero new "<name>"                         create a world, install the engine if needed, and open it headless
  --offline                              start an engine on this computer with no sign-in (the default when
                                         not signed in): run, capture and guide reach it; nothing is published
  --software-rendering                   render on the CPU (chosen, and set up on Linux, when no GPU renderer works)
  --window                               open a window instead of a headless engine
  --width <pixels> --height <pixels>     headless framebuffer size
  --idle-minutes <minutes>               stop the engine after this long with no call (default 90, 0 never)
zero run '<luau>'                         run Luau in the engine and print what it returns
zero run <file.luau> | -f <file> | -      run a file, or the Luau on stdin
  --json                                 print the whole answer, logs included, as JSON
zero capture [-o <file.png>]              save the engine's viewport as an image and print its path
zero publish [-m "<message>"]             commit and push the world, take it out of draft, print its address
  --keep-draft                           push but leave the world a draft only you can open
zero guide [<topic>]                      list the engine's guides, or print the one a path or a search names
`;

type Client = Pick<McpHttpClient, "callTool">;

/** What a hosted call answered, as data: structured content, else its text read as JSON, else the text. */
export function outcomeData(outcome: ToolOutcome): unknown {
  if (outcome.isError) throw new Error(outcome.text);
  if (outcome.structuredContent !== undefined) return outcome.structuredContent;
  try {
    return JSON.parse(outcome.text);
  } catch {
    return outcome.text;
  }
}

function required(args: string[], index: number, flag: string): string {
  const value = args[index];
  if (value === undefined || (value.startsWith("-") && value !== "-"))
    throw new Error(`${flag} requires a value`);
  return value;
}

const nextSteps = (world: string) =>
  [
    `Next:`,
    `  zero run 'return 1 + 1'            run Luau in "${world}"`,
    `  zero capture -o shot.png           see what the engine renders; attach the image to your reply`,
    `  zero guide                         read the engine's guides`,
    `  zero publish -m "first version"    commit, push and share it`,
  ].join("\n");

/**
 * Whether an error from opening an engine is the renderer check refusing, or
 * the engine missing a library it needs: a CPU renderer set up for it can
 * answer both.
 */
export function rendererUnavailable(error: unknown): boolean {
  const message = (error as Error).message ?? "";
  return (
    message.startsWith("Headless renderer check failed") ||
    message.startsWith("The engine did not confirm the requested offscreen") ||
    message.startsWith("The engine returned no renderer diagnostic") ||
    message.startsWith("The engine cannot start: this system has no")
  );
}

export type NewOptions = {
  name: string;
  offline?: boolean;
  softwareRendering?: boolean;
  window?: boolean;
  width?: number;
  height?: number;
  idleMinutes?: number;
};

export function parseNew(args: string[]): NewOptions {
  const options: Partial<NewOptions> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--software-rendering") options.softwareRendering = true;
    else if (a === "--offline") options.offline = true;
    else if (a === "--window") options.window = true;
    else if (a === "--width" || a === "--height" || a === "--idle-minutes") {
      const n = Number(required(args, ++i, a));
      const least = a === "--idle-minutes" ? 0 : 1;
      if (!Number.isInteger(n) || n < least)
        throw new Error(`${a} takes a whole number${least ? " from 1" : ""}`);
      if (a === "--width") options.width = n;
      else if (a === "--height") options.height = n;
      else options.idleMinutes = n;
    } else if (!a.startsWith("-") && options.name === undefined) options.name = a;
    else
      throw new Error(
        `Unexpected argument: ${a}\nUsage: zero new "<name>" [--software-rendering] [--window]`,
      );
  }
  if (!options.name?.trim()) throw new Error('Usage: zero new "<name>": name the world to create');
  if (options.window && (options.softwareRendering || options.width || options.height))
    throw new Error(
      "--software-rendering, --width and --height apply to a headless engine; drop --window",
    );
  if (options.window && options.offline)
    throw new Error("An offline engine runs headless; drop --window");
  return options as NewOptions;
}

/** Create a world, then install (when needed), launch and await a headless engine on it. */
export async function newWorld(
  client: Client,
  options: NewOptions,
  conversation: string,
  log: (line: string) => void,
): Promise<Record<string, unknown>> {
  const created = outcomeData(await client.callTool("world.create", { name: options.name })) as {
    guid?: string;
    name?: string;
    url?: string;
    draft?: boolean;
  };
  if (!created?.guid) throw new Error("world.create answered no world guid");
  log(`Created world "${created.name ?? options.name}" (${created.guid}).`);
  const { openEngine } = await import("./engine-launch.js");
  const open = {
    world: created.guid,
    conversation,
    headless: !options.window,
    ...(options.width !== undefined ? { width: options.width } : {}),
    ...(options.height !== undefined ? { height: options.height } : {}),
    ...(options.idleMinutes !== undefined ? { idleMinutes: options.idleMinutes } : {}),
  };
  let softwareRendering = Boolean(options.softwareRendering);
  let opened: Record<string, unknown>;
  const launch = async (): Promise<Record<string, unknown>> => {
    let opened: Record<string, unknown>;
    try {
      opened = await openEngine(client, { ...open, softwareRendering }, log);
    } catch (error) {
      if (options.window || !rendererUnavailable(error)) throw error;
      log(`The engine cannot render here yet (${(error as Error).message.split("\n")[0]}).`);
      if (process.platform === "linux") {
        // What `zero engine install --software-rendering` does: the libraries and
        // a CPU Vulkan driver, system-wide with root or sudo, else for this user.
        log("Setting up CPU rendering, as zero engine install --software-rendering does.");
        const { installedEngine } = await import("./engine-install.js");
        const installed = await installedEngine();
        if (!installed) throw error;
        const { setupSoftwareRendering } = await import("./software-rendering.js");
        await setupSoftwareRendering(installed.binary);
      } else if (softwareRendering) throw error;
      log("Rendering on the CPU.");
      softwareRendering = true;
      opened = await openEngine(client, { ...open, softwareRendering }, log);
    }
    return opened;
  };
  try {
    opened = await launch();
  } catch (error) {
    // The world exists; a second `zero new` would make another one.
    throw new Error(
      `${(error as Error).message}\nThe world "${created.name ?? options.name}" (${created.guid}) was created; once this is fixed, open it with zero open ${created.guid} --headless`,
    );
  }
  return {
    world: {
      guid: created.guid,
      name: created.name ?? options.name,
      url: created.url,
      draft: created.draft,
    },
    engine: {
      headless: !options.window,
      rendering: options.window ? "window" : softwareRendering ? "cpu" : "gpu",
      ...(typeof opened.log === "string" ? { log: opened.log } : {}),
    },
  };
}

/** Install (when needed) and start an engine on this computer that needs no sign-in. */
export async function newLocalEngine(
  options: NewOptions,
  log: (line: string) => void,
): Promise<Record<string, unknown>> {
  const { launchableEngine, checkHeadlessRenderer, engineEnvironment, engineAcceptsArgument } =
    await import("./engine-launch.js");
  const { startLocalEngine, assertNoLocalEngine } = await import("./local-engine.js");
  assertNoLocalEngine();
  const binary = await launchableEngine(undefined, log);
  let softwareRendering = Boolean(options.softwareRendering);
  const renders = async () => {
    try {
      return Boolean(
        await checkHeadlessRenderer(binary, { world: "", headless: true, softwareRendering }),
      );
    } catch (error) {
      log(`The engine cannot render here yet (${(error as Error).message.split("\n")[0]}).`);
      return false;
    }
  };
  if (!(await renders())) {
    if (process.platform !== "linux") throw new Error("No renderer works for a headless engine here.");
    log("Setting up CPU rendering, as zero engine install --software-rendering does.");
    const { setupSoftwareRendering } = await import("./software-rendering.js");
    await setupSoftwareRendering(binary);
    softwareRendering = true;
  }
  const idleMinutes =
    (options.idleMinutes ?? 90) > 0 && (await engineAcceptsArgument(binary, "--exit-after-idle-minutes"))
      ? (options.idleMinutes ?? 90)
      : undefined;
  log(`Starting a local engine${softwareRendering ? " (CPU rendering)" : ""}.`);
  const engine = await startLocalEngine(
    {
      name: options.name,
      binary,
      softwareRendering,
      width: options.width ?? (softwareRendering ? 640 : 1280),
      height: options.height ?? (softwareRendering ? 360 : 720),
      idleMinutes,
    },
    engineEnvironment(),
    log,
  );
  return {
    world: { name: options.name, local: true },
    engine: {
      headless: true,
      offline: true,
      rendering: softwareRendering ? "cpu" : "gpu",
      log: engine.log,
    },
    note: "This engine runs on this computer with no sign-in. Its first frames can take a minute on a CPU renderer. Publishing needs zero login.",
  };
}

/** What a capture's line asks of an agent: the person it works for sees the game only through the pictures it sends. */
export const SHOW_PICTURE =
  "Look at it, then show it to the person you work for: attach the image to your reply, so it shows in the chat.";

const localNextSteps = (world: string) =>
  [
    `Next (local engine "${world}"):`,
    `  zero guide                         read the engine's guides (start with: zero guide readme)`,
    `  zero run 'return 1 + 1'            run Luau in it`,
    `  zero capture -o shot.png           see what it renders; attach the image to your reply`,
    `  zero close                         stop it`,
  ].join("\n");

/** Whether an error is the CLI having no sign-in. */
const notSignedIn = (error: unknown) => /^Run zero login/.test((error as Error)?.message ?? "");

/** The Luau a `zero run` argument list names: inline code, a file, or stdin. */
export function runSource(
  args: string[],
  readStdin: () => string = () => readFileSync(0, "utf8"),
): { code: string; json: boolean } {
  let json = false;
  let code: string | undefined;
  const take = (value: string) => {
    if (code !== undefined) throw new Error("zero run takes one piece of Luau: code, a file, or -");
    code = value;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") json = true;
    else if (a === "-f" || a === "--file") take(readFileSync(required(args, ++i, a), "utf8"));
    else if (a === "-") take(readStdin());
    // Luau may start with a comment (`-- ...`); only a word shaped like an option is refused.
    else if (/^--[a-z][a-z-]*$/.test(a)) throw new Error(`Unexpected argument: ${a}`);
    else if (/\.luau?$/.test(a) && existsSync(a) && statSync(a).isFile())
      take(readFileSync(a, "utf8"));
    else take(a);
  }
  if (code === undefined || !code.trim())
    throw new Error(
      "Usage: zero run '<luau>' | zero run <file.luau> | zero run -f <file> | zero run -",
    );
  return { code, json };
}

/** Run Luau in the engine; the value it returns goes to stdout, its logs to stderr. */
export async function runLuau(
  client: Client,
  code: string,
  json: boolean,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const answer = outcomeData(await executeAndWait(client, code));
  if (json) {
    out(JSON.stringify(answer, null, 2) + "\n");
  } else if (answer && typeof answer === "object" && !Array.isArray(answer)) {
    const row = answer as { result?: unknown; logs?: unknown; error?: unknown };
    if (Array.isArray(row.logs)) for (const line of row.logs) err(`${String(line)}\n`);
    if (row.error !== undefined && row.error !== null) {
      err(`${typeof row.error === "string" ? row.error : JSON.stringify(row.error)}\n`);
      return 1;
    }
    if ("result" in row && row.result !== undefined && row.result !== null)
      out(
        typeof row.result === "string"
          ? `${row.result}\n`
          : JSON.stringify(row.result, null, 2) + "\n",
      );
  } else if (answer !== undefined && answer !== null && answer !== "") {
    out(typeof answer === "string" ? `${answer}\n` : JSON.stringify(answer, null, 2) + "\n");
  }
  return 0;
}

const IMAGE_EXTENSION: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
};

/** Save the image a `capture` answered to `output` (or a timestamped file here); answers the path written. */
export function saveCapture(
  outcome: ToolOutcome,
  output: string | undefined,
  now = new Date(),
): {
  path: string;
  mimeType: string;
  bytes: number;
} {
  if (outcome.isError) throw new Error(outcome.text);
  const image = (outcome.content ?? []).find(
    (block): block is { type: "image"; data: string; mimeType?: string } =>
      Boolean(block) &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "image" &&
      typeof (block as { data?: unknown }).data === "string",
  );
  if (!image) throw new Error(`The engine answered no image: ${outcome.text.slice(0, 500)}`);
  const mimeType = image.mimeType ?? "image/png";
  const extension = IMAGE_EXTENSION[mimeType] ?? "";
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  const path = resolve(output ?? `capture-${stamp}${extension || ".png"}`);
  if (
    output &&
    extension &&
    extname(path).toLowerCase() !== extension &&
    !(extension === ".jpg" && /\.jpe?g$/i.test(path))
  )
    throw new Error(
      `The engine answered ${mimeType}; name the file with ${extension}, or leave -o out.`,
    );
  const bytes = Buffer.from(image.data, "base64");
  writeFileSync(path, bytes);
  return { path, mimeType, bytes: bytes.length };
}

/** A string quoted for the engine's shell. */
export const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

type Session = { session_id?: string; world_guid?: string };

/** The world of the engine this conversation is connected to. */
export async function connectedWorld(client: Client): Promise<string> {
  const listed = outcomeData(await client.callTool("session.list", {})) as {
    sessions?: Session[];
    pinned?: string | { session_id?: string; world_guid?: string } | null;
  };
  const pinned = typeof listed.pinned === "string" ? listed.pinned : listed.pinned?.session_id;
  const session = (listed.sessions ?? []).find((s) => s.session_id === pinned);
  const world =
    session?.world_guid ??
    (typeof listed.pinned === "object" ? listed.pinned?.world_guid : undefined);
  if (!world)
    throw new Error(
      'This context is connected to no engine. Run zero new "<name>", or zero open <world> --headless, first.',
    );
  return world;
}

/** Commit everything, push, take the world out of draft (unless kept) and answer its address. */
export async function publishWorld(
  client: Client,
  options: { message: string; keepDraft: boolean },
  runShell: (command: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>,
  log: (line: string) => void,
): Promise<Record<string, unknown>> {
  const world = await connectedWorld(client);
  const status = await runShell("zm add . && zm status");
  if (status.exitCode !== 0)
    throw new Error(`zm add failed: ${(status.stderr || status.stdout).trim()}`);
  // `zm status` ends a clean report with git's own line.
  if (!/nothing to commit/.test(status.stdout)) {
    const commit = await runShell(`zm commit -m ${shellQuote(options.message)}`);
    if (commit.exitCode !== 0)
      throw new Error(`zm commit failed: ${(commit.stderr || commit.stdout).trim()}`);
    log(commit.stdout.trim().split("\n")[0] ?? "Committed.");
  } else log("Nothing new to commit; pushing what is committed.");
  const push = await runShell("zm push");
  if (push.exitCode !== 0)
    throw new Error(`zm push failed: ${(push.stderr || push.stdout).trim()}`);
  log(push.stdout.trim().split("\n").slice(-1)[0] || "Pushed.");
  let visibility: Record<string, unknown> = {};
  if (!options.keepDraft) {
    visibility = outcomeData(await client.callTool("world.undraft", { world })) as Record<
      string,
      unknown
    >;
  }
  return {
    world,
    url: `${issuer()}/worlds/${world}`,
    ...(options.keepDraft ? { draft: "kept" } : {}),
    ...(typeof visibility.visibility === "string" ? { visibility: visibility.visibility } : {}),
    ...(typeof visibility.note === "string" ? { note: visibility.note } : {}),
  };
}

/** The guides hosted `guides` answers: the index, a guide by its path, or a search. */
export async function readGuide(client: Client, topic: string | undefined): Promise<string> {
  const text = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object") return undefined;
    const row = value as Record<string, unknown>;
    for (const key of ["content", "text", "body", "markdown"])
      if (typeof row[key] === "string") return row[key] as string;
    const entries = (row.guides ?? row.entries ?? row.results ?? row.matches) as unknown;
    if (Array.isArray(entries))
      return entries
        .map((e) => {
          const g = e as Record<string, unknown>;
          const path = String(g.path ?? g.slug ?? g.name ?? "");
          const title = g.title ? `  ${String(g.title)}` : "";
          return `${path}${title}`;
        })
        .join("\n");
    return undefined;
  };
  const ask = async (args: Record<string, unknown>) => {
    const answer = await client.callTool("guides", args);
    if (answer.isError) return { ok: false as const, error: answer.text };
    const data = outcomeData(answer);
    return { ok: true as const, text: text(data) ?? JSON.stringify(data, null, 2) };
  };
  if (!topic) {
    const index = await ask({});
    if (!index.ok) throw new Error(index.error);
    return `${index.text}\n\nRead one with zero guide <path>; search with zero guide "<words>".`;
  }
  if (!/\s/.test(topic)) {
    const byPath = await ask({ path: topic });
    if (byPath.ok) return byPath.text;
  }
  const found = await ask({ query: topic });
  if (!found.ok) throw new Error(found.error);
  return found.text;
}

/** Run one of {@link FIRST_RUN_COMMANDS} with `args` after the command name. */
export async function runFirstRunCommand(
  command: FirstRunCommand,
  args: string[],
  context: string | undefined,
): Promise<void> {
  const out = (s: string) => {
    process.stdout.write(s);
  };
  const err = (s: string) => {
    process.stderr.write(s);
  };
  const log = (line: string) => err(line + "\n");
  if (args.includes("--help") || args.includes("-h")) {
    out(FIRST_RUN_HELP);
    return;
  }
  // Arguments are checked before anything is asked of the service.
  const parsed =
    command === "new"
      ? { new: parseNew(args) }
      : command === "run"
        ? { run: runSource(args) }
        : command === "capture"
          ? { capture: parseCapture(args) }
          : command === "publish"
            ? { publish: parsePublish(args) }
            : { guide: parseGuide(args) };
  // An engine on this computer: `zero new --offline`, or `zero new` with no
  // sign-in, starts one, and the other commands reach it while it runs.
  if (parsed.new) {
    let offline = Boolean(parsed.new.offline);
    if (!offline) {
      try {
        await cliBearer();
      } catch (error) {
        if (!notSignedIn(error)) throw error;
        log("Not signed in: starting an engine on this computer (zero login to make worlds in ZeroMind and publish).");
        offline = true;
      }
    }
    if (offline) {
      const result = await newLocalEngine(parsed.new, log);
      out(JSON.stringify(result, null, 2) + "\n");
      log(localNextSteps(parsed.new.name));
      return;
    }
  }
  const { runningLocalEngine, LocalEngineClient } = await import("./local-engine.js");
  const local = parsed.new ? undefined : runningLocalEngine();
  if (local && parsed.publish)
    throw new Error(
      `A local engine runs here ("${local.name}"), and its world is on this computer only, so there is nothing to publish from it. zero close stops it; then, signed in (zero login --no-browser), zero new "<name>" makes a world in ZeroMind that zero publish shares.`,
    );
  let client: Client & { close(): Promise<void> };
  if (local) {
    // While a local engine runs, these commands reach it; say so, since a
    // signed-in person may also have an engine in ZeroMind.
    log(`(local engine "${local.name}"; zero close stops it)`);
    client = new LocalEngineClient(local);
  }
  else {
    const endpoint = remoteUrl();
    const conversation = await conversationId(endpoint, context);
    let bearer: string;
    try {
      bearer = await cliBearer();
    } catch (error) {
      if (!notSignedIn(error)) throw error;
      throw new Error(
        'No engine runs here: zero new "My Game" starts one on this computer with no sign-in, or zero login works in ZeroMind worlds.',
      );
    }
    client = new McpHttpClient(endpoint, bearer, "zero-cli", conversation);
  }
  try {
    if (parsed.new) {
      const endpoint = remoteUrl();
      const conversation = await conversationId(endpoint, context);
      const result = await newWorld(client, parsed.new, conversation, log);
      out(JSON.stringify(result, null, 2) + "\n");
      log(nextSteps(parsed.new.name));
    } else if (parsed.run) {
      process.exitCode = await runLuau(client, parsed.run.code, parsed.run.json, out, err);
    } else if (parsed.capture) {
      const saved = saveCapture(
        await client.callTool("capture", parsed.capture.input),
        parsed.capture.output,
      );
      out(saved.path + "\n");
      log(`Saved ${saved.mimeType}, ${saved.bytes} bytes. ${SHOW_PICTURE}`);
    } else if (parsed.publish) {
      const { shellResult, shellCode } = await import("./cli-remote.js");
      const shell = async (command: string) => {
        const answer = await executeAndWait(client, shellCode(command));
        const result = shellResult(outcomeData(answer));
        if (!result) throw new Error(`The engine returned no shell result: ${answer.text}`);
        return result;
      };
      const result = await publishWorld(client, parsed.publish, shell, log);
      out(JSON.stringify(result, null, 2) + "\n");
    } else if (parsed.guide !== undefined) {
      out((await readGuide(client, parsed.guide.topic)) + "\n");
    }
  } finally {
    await client.close();
  }
}

export function parseCapture(args: string[]): { output?: string; input: Record<string, unknown> } {
  let output: string | undefined;
  let input: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "-o" || flag === "--output") output = required(args, ++i, flag);
    else if (args[i] === "--input") {
      const parsed: unknown = JSON.parse(required(args, ++i, "--input"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("--input must be a JSON object");
      input = parsed as Record<string, unknown>;
    } else throw new Error(`Unexpected argument: ${args[i]}\nUsage: zero capture [-o <file.png>]`);
  }
  // The file's name chooses the image's format, unless the input names one.
  if (output && input.format === undefined) {
    if (/\.png$/i.test(output)) input = { ...input, format: "png" };
    else if (/\.jpe?g$/i.test(output)) input = { ...input, format: "jpeg" };
  }
  return { output, input };
}

function parsePublish(args: string[]): { message: string; keepDraft: boolean } {
  let message = "Publish from the zero CLI";
  let keepDraft = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "-m" || flag === "--message") message = required(args, ++i, flag);
    else if (args[i] === "--keep-draft") keepDraft = true;
    else
      throw new Error(
        `Unexpected argument: ${args[i]}\nUsage: zero publish [-m "<message>"] [--keep-draft]`,
      );
  }
  if (!message.trim()) throw new Error("-m needs a message");
  return { message, keepDraft };
}

function parseGuide(args: string[]): { topic?: string } {
  if (args.some((a) => a.startsWith("-")))
    throw new Error('Usage: zero guide [<path> | "<search words>"]');
  const topic = args.join(" ").trim();
  return topic ? { topic } : {};
}
