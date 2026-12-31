// The short commands that take a newcomer from an installed CLI to a game:
// `zero new`, `zero run`, `zero capture`, `zero publish`, `zero guide`. Each is
// one hosted call (or a few) on the conversation's engine, with the default
// context, so none needs `--context`.

import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { McpHttpClient, type ToolOutcome } from "./mcp-client.js";
import { cliBearer } from "./cli-agent.js";
import { conversationId } from "./cli-state.js";
import { remoteUrl } from "./server-spec.js";
import { executeAndWait, type EngineCaller } from "./engine-execution.js";
import { luauString } from "./shell-stream.js";
import { issuer } from "./zeromind-client.js";
import {
  LocalEngineClient,
  chooseLocalEngine,
  engineFlag,
  localEngineNamed,
  reopenCommand,
  runningLocalEngines,
  stoppedLocalEngines,
  type LocalEngine,
} from "./local-engine.js";

/** The commands this module runs. */
export const FIRST_RUN_COMMANDS = ["new", "run", "capture", "publish", "guide"] as const;
export type FirstRunCommand = (typeof FIRST_RUN_COMMANDS)[number];

export const FIRST_RUN_HELP = `zero new "<name>"                         create a world, install the engine if needed, and open it headless
                                         not signed in, the world is made as a guest: no account, and
                                         zero publish answers a play link and a link to claim it
  --offline                              start an engine on this computer with no world in ZeroMind (also
                                         what happens when ZeroMind cannot be reached); nothing is published
  --software-rendering                   render on the CPU (chosen, and set up on Linux, when no GPU renderer works)
  --window                               open a window instead of a headless engine
  --width <pixels> --height <pixels>     headless framebuffer size
  --idle-minutes <minutes>               stop the engine after this long with no call (default 60, 0 never)
  --dir <folder>                         keep the game in this folder (default: a folder named after the game
                                         here); zero open <folder> brings it back after its engine stops
zero --engine "<name>" <command>          reach the engine of the game "<name>" when several run on this computer
                                         (ZERO_ENGINE=<name> does the same for every command of a shell)
zero run '<luau>'                         run Luau in the engine and print what it returns
zero run <file.luau> | -f <file> | -      run a file, or the Luau on stdin
  --json                                 print the whole answer, logs included, as JSON
zero capture [-o <file.png>]              save the engine's viewport as an image and print its path
zero capture --describe [--json]          say what is on screen as text: the camera, what it shows and where, the UI's text
zero capture --sheet <n> [--seconds <s>] [-o <file.png>]
                                         one PNG of n frames (2 to 16) of the game as it runs over s seconds (default 4),
                                         for a chat that shows pictures and not video
zero publish [-m "<message>"]             commit and push the world, take it out of draft, print its address
                                         (as a guest: print the play link and the claim link to give the person)
  --cover <image>                        the picture a shared link shows (png, jpg or webp); with none, a world
                                         that has no cover takes a picture of the game as the engine shows it
  --clip <clip.mp4>                      a clip (zero record) for the play page to show a browser that cannot run the game
  --keep-draft                           push but leave the world a draft only you can open
zero guide [<topic>]                      list the engine's guides, or print the one a path or a search names
`;

/** An engine, however this context reaches it. */
type Client = EngineCaller;

/** ZeroMind's `/mcp`, which has the world and session tools beside the engine's. */
type HostedClient = Pick<McpHttpClient, "callTool"> & Partial<Pick<McpHttpClient, "engineSession">>;

/** A client for one engine, closed when the command is done with it. */
export type EngineClient = Client & { close(): Promise<void> };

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
    `  zero play                          run the game; then zero input key Space, zero record -o clip.mp4`,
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
  /** The folder the game is kept in. */
  dir?: string;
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
    else if (a === "--dir") options.dir = required(args, ++i, a);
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
        `Unexpected argument: ${a}\nUsage: zero new "<name>" [--dir <folder>] [--software-rendering] [--window]`,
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
  client: HostedClient,
  options: NewOptions,
  conversation: string,
  log: (line: string) => void,
): Promise<Record<string, unknown>> {
  // An agent builds its game from nothing. The world states that itself, so it
  // starts empty in whichever engine opens it first, a windowed one included.
  const created = outcomeData(
    await client.callTool("world.create", { name: options.name, start: "empty" }),
  ) as {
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
  // The context drives the engine it just opened from here on.
  const { pinContext, pinFromAnswer } = await import("./cli-pin.js");
  const pinned = pinFromAnswer(opened);
  if (pinned) pinContext(conversation, pinned);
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

/** An engine started on a world in ZeroMind that it could not load. */
export class WorldLoadFailed extends Error {}

/** A world in ZeroMind a local engine goes live in, as this computer's guest. */
export type GuestLive = {
  world: { guid: string; name: string };
  userToken: string;
  expiresAt: string;
  /** The guest that owns the world. */
  guestUser?: string;
};

/**
 * Install (when needed) and start an engine on this computer that needs no
 * sign-in, for the game `options.name`, keeping the game in `options.dir`.
 */
export async function newLocalEngine(
  options: NewOptions,
  log: (line: string) => void,
  live?: GuestLive,
): Promise<Record<string, unknown>> {
  const {
    launchableEngine,
    checkHeadlessRenderer,
    engineEnvironment,
    engineAcceptsArgument,
    DEFAULT_HEADLESS_IDLE_MINUTES,
    LAUNCHER_SECRET_ENV,
    LogFollower,
    lastWorldLoadReport,
    describeStoppedLoad,
  } = await import("./engine-launch.js");
  const { startLocalEngine, assertNoLocalEngine, stopLocalEngine, ENGINE_ENV } = await import(
    "./local-engine.js"
  );
  const { readRuntimeRecord, rememberRuntime } = await import("./runtime-repair.js");
  assertNoLocalEngine(options.name);
  const binary = await launchableEngine(undefined, log);
  // A computer where the engine renders on the CPU is remembered as one, so
  // a later start asks no GPU first.
  let softwareRendering = Boolean(options.softwareRendering) || readRuntimeRecord().rendering === "cpu";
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
  if (!options.softwareRendering) rememberRuntime({ rendering: softwareRendering ? "cpu" : "gpu" });
  const idleMinutes =
    (options.idleMinutes ?? DEFAULT_HEADLESS_IDLE_MINUTES) > 0 &&
    (await engineAcceptsArgument(binary, "--exit-after-idle-minutes"))
      ? (options.idleMinutes ?? DEFAULT_HEADLESS_IDLE_MINUTES)
      : undefined;
  let dir = options.dir;
  if (dir && !(await engineAcceptsArgument(binary, "--world-dir"))) {
    log(`This engine keeps no world in a folder; zero engine install updates it. The game is not kept in ${dir}.`);
    dir = undefined;
  }
  if (dir) await mkdir(dir, { recursive: true });
  log(
    `Starting ${live ? `an engine live in "${live.world.name}"` : `a local engine for "${options.name}"`}${softwareRendering ? " (CPU rendering)" : ""}${dir ? `, keeping the game in ${dir}` : ""}.`,
  );
  let engine: Awaited<ReturnType<typeof startLocalEngine>>;
  // The engine reports how its world load ends on lines signed with this.
  const launcherSecret = randomBytes(24).toString("hex");
  const environment = { ...engineEnvironment(), [ENGINE_ENV]: undefined };
  try {
    engine = await startLocalEngine(
      {
        name: options.name,
        binary,
        softwareRendering,
        width: options.width ?? (softwareRendering ? 640 : 1280),
        height: options.height ?? (softwareRendering ? 360 : 720),
        idleMinutes,
        ...(dir ? { dir } : {}),
        // An agent builds its game from nothing: the world, or the offline
        // session, starts empty, which also loads fastest on a CPU renderer.
        ...((await engineAcceptsArgument(binary, "--world-start")) ? { worldStart: "empty" } : {}),
        ...(live ? { world: live.world.guid, userToken: live.userToken } : {}),
      },
      live ? { ...environment, [LAUNCHER_SECRET_ENV]: launcherSecret } : environment,
      log,
    );
    if (live) {
      // The engine serves before its world is in: wait for the load to end,
      // so the next command finds the world's scene.
      const follower = new LogFollower(engine.log);
      const deadline = Date.now() + 600_000;
      let nextNote = Date.now() + 20_000;
      for (;;) {
        const report = lastWorldLoadReport(await follower.newLines(), launcherSecret, live.world.guid);
        if (report?.outcome === "loaded") break;
        if (report?.outcome === "stopped") {
          await stopLocalEngine(engine);
          throw new WorldLoadFailed(describeStoppedLoad(report, engine.log));
        }
        if (!localEngineNamed(options.name))
          throw new WorldLoadFailed(`The engine stopped while loading the world. Its log: ${engine.log}`);
        if (Date.now() > deadline) {
          await stopLocalEngine(engine);
          throw new WorldLoadFailed(`The engine did not load the world within 600 s and was stopped. Its log: ${engine.log}`);
        }
        if (Date.now() > nextNote) {
          log("Still loading the world...");
          nextNote = Date.now() + 30_000;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      log("World loaded.");
    }
  } catch (error) {
    if (!live || error instanceof WorldLoadFailed) throw error;
    throw new Error(
      `${(error as Error).message}\nThe world "${live.world.name}" (${live.world.guid}) was made in ZeroMind as this computer's guest; zero new "${options.name}" --offline starts an engine with no world instead.`,
    );
  }
  const { rememberGame, gameNamed } = await import("./local-games.js");
  const now = new Date().toISOString();
  rememberGame({
    id: engine.id,
    name: options.name,
    ...(dir ? { dir } : {}),
    ...(live ? { world: live.world.guid, ...(live.guestUser ? { guestUser: live.guestUser } : {}) } : {}),
    createdAt: gameNamed(options.name)?.createdAt ?? now,
    openedAt: now,
  });
  const drawn = await drawFirstFrame(engine, log);
  const firstFrames = drawn ? "" : " Its first frames can take a minute on a CPU renderer.";
  const kept = {
    name: engine.name,
    headless: true,
    rendering: softwareRendering ? "cpu" : "gpu",
    ...(idleMinutes ? { stops_after_idle_minutes: idleMinutes } : {}),
    log: engine.log,
  };
  const back = `${idleMinutes ? `It stops after ${idleMinutes} minutes with no call; ` : ""}${reopenCommand({ name: options.name, dir })} brings the game back.`;
  if (live)
    return {
      world: {
        guid: live.world.guid,
        name: live.world.name,
        guest: true,
        expires_at: live.expiresAt,
        ...(dir ? { dir } : {}),
      },
      engine: kept,
      note: `Made with no account, as this computer's guest, until ${live.expiresAt.slice(0, 10)}.${firstFrames} zero publish answers a link anyone can play, on a phone too, and a link that claims the world into a ZeroMind account. ${back}`,
    };
  return {
    world: { name: options.name, local: true, ...(dir ? { dir } : {}) },
    engine: { ...kept, offline: true },
    note: `This engine runs on this computer with no sign-in${dir ? `, and keeps the game's files in ${dir}` : ""}.${firstFrames} Publishing needs zero login. ${back}`,
  };
}

/**
 * Draw the new engine's first frame, so the shaders that frame needs are
 * compiled (on a CPU renderer, the slow part of a first frame) before
 * `zero new` returns and the agent's first capture is quick. A capture asked
 * before the world's scene is in is refused at once, so it is asked again
 * until one is drawn. Answers whether a frame was drawn; a frame that is not
 * drawn within `waitMs` is left to the first capture.
 */
export async function drawFirstFrame(
  engine: LocalEngine,
  log: (line: string) => void,
  waitMs = 300_000,
): Promise<boolean> {
  const client = new LocalEngineClient(engine);
  log("Drawing the first frame, so the first capture is quick.");
  const deadline = Date.now() + waitMs;
  let last = "";
  for (;;) {
    const asked = Date.now();
    try {
      // What `zero capture` asks with no options, so its views and passes are the ones built.
      const answer = await client.callTool("capture", {});
      if (!answer.isError) return true;
      last = answer.text.split("\n")[0];
    } catch (error) {
      last = (error as Error).message.split("\n")[0];
    }
    if (Date.now() >= deadline) {
      log(`The first frame was not drawn within ${Math.round(waitMs / 1000)} s (${last}); the first capture draws it.`);
      return false;
    }
    if (Date.now() - asked < 1_000) await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

/** What a capture's line asks of an agent: the person it works for sees the game only through the pictures it sends. */
export const SHOW_PICTURE =
  "Look at it, then show it to the person you work for: attach the image to your reply, so it shows in the chat.";

/** The next steps after a local engine starts, each naming the engine when several run. */
export function localNextSteps(world: string, guest = false, dir?: string): string {
  const several = runningLocalEngines().length > 1;
  const zero = several ? `zero ${engineFlag(world)}` : "zero";
  const pad = (command: string) => command.padEnd(several ? 34 + engineFlag(world).length + 1 : 34);
  return [
    `Next (${guest ? "engine live in" : "local engine"} "${world}"${several ? "; several engines run here, so each command names this one" : ""}):`,
    `  ${pad(`${zero} guide`)} read the engine's guides (start with: zero guide readme)`,
    `  ${pad(`${zero} run 'return 1 + 1'`)} run Luau in it`,
    `  ${pad(`${zero} capture -o shot.png`)} see what it renders; attach the image to your reply`,
    `  ${pad(`${zero} play`)} run the game; then zero input key Space, zero record -o clip.mp4`,
    ...(guest
      ? [`  ${pad(`${zero} publish -m "first version"`)} save it and get the play link and the claim link for the person`]
      : []),
    `  ${pad(`${zero} close`)} stop it`,
    `  ${pad(reopenCommand({ name: world, dir }))} bring the game back after its engine stops`,
  ].join("\n");
}

/**
 * Make the world in ZeroMind as this computer's guest. Answers nothing when
 * ZeroMind cannot be reached or makes no world for a guest here, having said
 * why: the engine then starts with no world.
 */
async function guestWorld(name: string, log: (line: string) => void): Promise<GuestLive | undefined> {
  const { guestSession, createGuestWorld, ZeroMindUnavailable, GuestRefused } = await import("./guest.js");
  try {
    let { guest, minted } = await guestSession(log);
    if (minted) log(`Started a guest identity in ZeroMind (no account), until ${guest.expires_at.slice(0, 10)}.`);
    let world: { guid: string; name: string };
    try {
      world = await createGuestWorld(guest, name);
    } catch (error) {
      // The guest holds all the worlds it may: a new guest makes this one,
      // and the old one's worlds stay with it, claimable as before.
      if (minted || !(error instanceof GuestRefused) || error.limit !== "worlds") throw error;
      log(`This computer's guest holds all the worlds a guest may (${error.message}); starting a new guest for this one.`);
      ({ guest, minted } = await guestSession(log, true));
      world = await createGuestWorld(guest, name);
    }
    log(`Created world "${world.name}" (${world.guid}) as this computer's guest.`);
    return { world, userToken: guest.session_token, expiresAt: guest.expires_at, guestUser: guest.user_id };
  } catch (error) {
    if (!(error instanceof ZeroMindUnavailable) && !(error instanceof GuestRefused)) throw error;
    log(
      `No world in ZeroMind: ${(error as Error).message}. Starting an engine on this computer with no world instead; nothing can be published from it (zero login signs in).`,
    );
    return undefined;
  }
}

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

/**
 * The world of the engine this conversation is connected to: the one the
 * context is pinned to here, else the one the service remembers for it. The
 * service forgets a conversation that has been quiet.
 */
export async function connectedWorld(client: HostedClient): Promise<string> {
  const listed = outcomeData(await client.callTool("session.list", {})) as {
    sessions?: Session[];
    pinned?: string | { session_id?: string; world_guid?: string } | null;
  };
  const pinned =
    client.engineSession ??
    (typeof listed.pinned === "string" ? listed.pinned : listed.pinned?.session_id);
  const session = (listed.sessions ?? []).find((s) => s.session_id === pinned);
  if (client.engineSession && !session)
    throw new Error(
      `The engine this context is pinned to (${client.engineSession}) runs no more. zero open <world> --headless starts one and pins it.`,
    );
  const world =
    session?.world_guid ??
    (typeof listed.pinned === "object" ? listed.pinned?.world_guid : undefined);
  if (!world)
    throw new Error(
      'This context is connected to no engine. Run zero new "<name>", or zero open <world> --headless, first.',
    );
  return world;
}

type RunShell = (command: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

/** Commit everything in the engine's world and push it. */
/** A `zm` failure that says the engine's live connection is still coming back: worth waiting for. */
export const reconnecting = (text: string) =>
  /not connected to the live backend|live connection (dropped|lost)|SDK pump (stopped|exited)/.test(text);

/**
 * Run a `zm` command, waiting through a live connection the engine is
 * re-establishing (it reconnects on its own after a drop) for up to `waitMs`.
 */
async function zmCommand(
  runShell: RunShell,
  command: string,
  log: (line: string) => void,
  waitMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const deadline = Date.now() + waitMs;
  let said = false;
  for (;;) {
    const result = await runShell(command);
    if (result.exitCode === 0 || !reconnecting(result.stderr + result.stdout) || Date.now() > deadline)
      return result;
    if (!said) log("The engine's live connection to ZeroMind is coming back; waiting for it.");
    said = true;
    await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, waitMs)));
  }
}

/** A `zm commit` refused because nothing was staged: what the world holds is already committed. */
const emptyStage = (text: string) => /cannot commit an empty stage|cannot seal an empty stage/.test(text);

/** The scenes `zm status` lists as holding live edits no save has written into them, one line each. */
function unsavedSceneEdits(status: string): string[] {
  const lines = status.split("\n");
  const at = lines.findIndex((line) => line.startsWith("Scene edits not saved into their scenes"));
  if (at < 0) return [];
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((line) => !line.startsWith("  "));
  return end < 0 ? rest : rest.slice(0, end);
}

async function commitAndPush(
  message: string,
  runShell: RunShell,
  log: (line: string) => void,
  reconnectWaitMs = 300_000,
): Promise<void> {
  const status = await zmCommand(runShell, "zm add . && zm status", log, reconnectWaitMs);
  if (status.exitCode !== 0)
    throw new Error(`zm add failed: ${(status.stderr || status.stdout).trim()}`);
  // `zm status` ends a clean report with git's own line.
  if (!/nothing to commit/.test(status.stdout)) {
    const commit = await zmCommand(runShell, `zm commit -m ${shellQuote(message)}`, log, reconnectWaitMs);
    if (commit.exitCode === 0) log(commit.stdout.trim().split("\n")[0] ?? "Committed.");
    else if (emptyStage(commit.stderr + commit.stdout)) {
      log("Nothing new to commit; pushing what is committed.");
      const unsaved = unsavedSceneEdits(status.stdout);
      if (unsaved.length)
        log(
          `Left out, because no save has written them into their scene:\n${unsaved.join("\n")}\n` +
            "To publish them, save the open scene in edit mode (layers.active:save(), with zero run) and publish again; " +
            "to drop them, run zm restore <scene> in the engine's shell.",
        );
    } else throw new Error(`zm commit failed: ${(commit.stderr || commit.stdout).trim()}`);
  } else log("Nothing new to commit; pushing what is committed.");
  const push = await zmCommand(runShell, "zm push", log, reconnectWaitMs);
  if (push.exitCode !== 0)
    throw new Error(`zm push failed: ${(push.stderr || push.stdout).trim()}`);
  log(push.stdout.trim().split("\n").slice(-1)[0] || "Pushed.");
}

/** What `zero publish` is asked for. */
export type PublishOptions = {
  message: string;
  keepDraft: boolean;
  /** An image on this computer the shared link shows as the world's cover. */
  cover?: string;
  /** A clip on this computer the play page shows a browser that cannot run the game. */
  clip?: string;
};

/** Where `zero publish` puts the files it hands the engine: capture scratch, which is never pushed. */
const PUBLISH_SCRATCH = "/source/tmp/publish";

/** A file on this computer written into the engine's files at `dest`. */
async function sendFile(client: Client, path: string, dest: string): Promise<void> {
  const wrote = await client.callTool("write_file", {
    path: dest,
    content_b64: readFileSync(path).toString("base64"),
  });
  if (wrote.isError) throw new Error(`could not hand ${path} to the engine: ${wrote.text}`);
}

/** The world record an engine's world tool answered, under its `result` when it wraps one. */
function worldRecord(outcome: ToolOutcome): Record<string, unknown> {
  const data = outcomeData(outcome) as Record<string, unknown> | undefined;
  const row = (data?.result ?? data) as Record<string, unknown> | undefined;
  return row && typeof row === "object" ? row : {};
}

/**
 * Give the world what a shared link shows: the cover its card carries (the
 * picture named, else, on a world with none, the game as the engine shows
 * it) and the clip its play page shows a browser that cannot run the game.
 * Answers what it set, and why for what it could not.
 */
export async function showOnPage(
  client: Client,
  world: string,
  options: Pick<PublishOptions, "cover" | "clip">,
): Promise<Record<string, unknown>> {
  const shown: Record<string, unknown> = {};
  let coverPath: string | undefined;
  try {
    if (options.cover) {
      const extension = extname(options.cover).toLowerCase().replace(".jpeg", ".jpg");
      coverPath = `${PUBLISH_SCRATCH}/cover${extension}`;
      await sendFile(client, options.cover, coverPath);
      shown.cover = String(
        worldRecord(
          await client.callTool("set_world_cover", { world_guid: world, source: "vfs_path", vfs_path: coverPath }),
        ).thumbnail_sha256 ?? "set",
      );
    } else {
      const record = (await useTool(client, "zeromind", "worldInfo", [world])) as Record<string, unknown> | undefined;
      if (record?.thumbnail_sha256) shown.cover = "kept";
      else
        shown.cover = String(
          worldRecord(await client.callTool("set_world_cover", { world_guid: world, source: "viewport" }))
            .thumbnail_sha256 ?? "set",
        );
    }
  } catch (error) {
    shown.coverError = (error as Error).message;
  }
  if (options.clip) {
    try {
      const clipPath = `${PUBLISH_SCRATCH}/clip.mp4`;
      await sendFile(client, options.clip, clipPath);
      if (!coverPath) {
        coverPath = `${PUBLISH_SCRATCH}/poster.jpg`;
        const poster = await client.callTool("capture", { format: "jpeg", save_path: coverPath });
        if (poster.isError) throw new Error(`could not take the clip's poster: ${poster.text}`);
      }
      const record = (await useTool(client, "zeromind", "setMedia", [clipPath, coverPath, true, world])) as
        | { added?: { sha256?: unknown } }
        | undefined;
      shown.clip = typeof record?.added?.sha256 === "string" ? record.added.sha256 : "set";
    } catch (error) {
      shown.clipError = (error as Error).message;
    }
  }
  return shown;
}

/** Commit everything, push, take the world out of draft (unless kept) and answer its address. */
export async function publishWorld(
  client: HostedClient,
  options: PublishOptions,
  runShell: RunShell,
  log: (line: string) => void,
): Promise<Record<string, unknown>> {
  const world = await connectedWorld(client);
  await commitAndPush(options.message, runShell, log);
  let visibility: Record<string, unknown> = {};
  let shown: Record<string, unknown> = {};
  if (!options.keepDraft) {
    visibility = outcomeData(await client.callTool("world.undraft", { world })) as Record<
      string,
      unknown
    >;
    shown = await showOnPage(client, world, options);
  }
  return {
    world,
    url: `${issuer()}/worlds/${world}`,
    ...(options.keepDraft ? { draft: "kept" } : {}),
    ...(typeof visibility.visibility === "string" ? { visibility: visibility.visibility } : {}),
    ...shown,
    ...(typeof visibility.note === "string" ? { note: visibility.note } : {}),
  };
}

/** What the person is told to do with a guest's links. */
export const GIVE_LINKS =
  "Give the person both links: the play link plays the game in a browser, on a phone too, with no account; the claim link keeps the world in their own ZeroMind account (they sign in or sign up there).";

/**
 * Publish a guest's world: commit and push it, then share it by link. Answers
 * the play link and the claim link, or, where ZeroMind refuses to share it,
 * the pushed world and why.
 */
export async function publishGuestWorld(
  client: Client,
  world: string,
  options: PublishOptions,
  runShell: RunShell,
  log: (line: string) => void,
): Promise<Record<string, unknown>> {
  const { storedGuest, shareGuestWorld, GuestRefused } = await import("./guest.js");
  const guest = storedGuest();
  if (!guest)
    throw new Error(
      "This engine's world belongs to a guest this CLI no longer holds, so it cannot be shared from here.",
    );
  await commitAndPush(options.message, runShell, log);
  if (options.keepDraft) return { world, draft: "kept" };
  // The cover and the clip go on first, so the link is whole when it is given.
  const shown = await showOnPage(client, world, options);
  try {
    const shared = await shareGuestWorld(guest, world);
    log(GIVE_LINKS);
    return {
      world,
      play_url: shared.play_url,
      ...shown,
      ...(shared.claim_url ? { claim_url: shared.claim_url } : {}),
      ...(shared.expires_at ? { expires_at: shared.expires_at } : {}),
      visibility: shared.visibility ?? "unlisted",
      note: `Anyone with the play link can play it until ${shared.expires_at?.slice(0, 10) ?? "the guest ends"}; it is listed nowhere. Claimed, it becomes an ordinary world of that account.`,
    };
  } catch (error) {
    if (!(error instanceof GuestRefused)) throw error;
    return {
      world,
      pushed: true,
      shared: false,
      ...shown,
      note: `Pushed, and private to this computer's guest: ${error.message}. zero login signs in to an account that can publish.`,
    };
  }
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

/** A client for the engine running on this computer, saying which one it reaches. */
function localClient(local: LocalEngine, log: (line: string) => void): EngineClient {
  // While a local engine runs, these commands reach it; say so, since a
  // signed-in person may also have an engine in ZeroMind.
  const close = runningLocalEngines().length > 1 ? `zero close ${engineFlag(local.name)}` : "zero close";
  log(`(local engine "${local.name}"; ${close} stops it)`);
  return new LocalEngineClient(local);
}

/** A client for this context's engine in ZeroMind, as the signed-in agent. */
async function hostedClient(context: string | undefined): Promise<EngineClient> {
  const endpoint = remoteUrl();
  const conversation = await conversationId(endpoint, context);
  let bearer: string;
  try {
    bearer = await cliBearer();
  } catch (error) {
    if (!notSignedIn(error)) throw error;
    const stopped = stoppedLocalEngines();
    throw new Error(
      `No engine runs here${stopped.length ? `: ${stopped.map((e) => `the engine "${e.name}" stopped (${e.stopped}); ${reopenCommand(e)} brings it back`).join("; ")}. Or` : ":"} zero new "My Game" starts one on this computer with no sign-in, or zero login works in ZeroMind worlds.`,
    );
  }
  // The engine the context is pinned to, which every engine call names.
  const { contextPin } = await import("./cli-pin.js");
  const pin = contextPin(conversation)?.session;
  return new McpHttpClient(endpoint, bearer, "zero-cli", conversation, pin);
}

/**
 * The engine the commands after `zero new` reach: the local engine `--engine`
 * (or `ZERO_ENGINE`) names, else the only one that runs on this computer, else
 * this context's engine in ZeroMind. With several local engines running and
 * none named, it refuses and names them.
 */
export async function engineClient(
  context: string | undefined,
  log: (line: string) => void,
): Promise<{ client: EngineClient; local?: LocalEngine }> {
  const local = chooseLocalEngine();
  return local
    ? { client: localClient(local, log), local }
    : { client: await hostedClient(context) };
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
    const started = await startGame(parsed.new, context, log);
    out(JSON.stringify(started.result, null, 2) + "\n");
    log(
      started.local
        ? localNextSteps(started.name, started.guest, started.dir)
        : nextSteps(parsed.new.name),
    );
    return;
  }
  const local = chooseLocalEngine();
  if (local && parsed.publish) assertPublishable(local);
  const client = local ? localClient(local, log) : await hostedClient(context);
  try {
    if (parsed.run) {
      process.exitCode = await runLuau(client, parsed.run.code, parsed.run.json, out, err);
    } else if (parsed.capture?.describe) {
      const described = await describeScreen(client);
      out(parsed.capture.json ? JSON.stringify(described, null, 2) + "\n" : described.text + "\n");
    } else if (parsed.capture) {
      const saved = saveCapture(
        await client.callTool("capture", parsed.capture.input),
        parsed.capture.output,
      );
      out(saved.path + "\n");
      log(
        `Saved ${saved.mimeType}, ${saved.bytes} bytes${parsed.capture.sheet ? `: ${parsed.capture.sheet} frames of the game, in time order, left to right and top to bottom` : ""}. ${SHOW_PICTURE}`,
      );
    } else if (parsed.publish) {
      out(JSON.stringify(await publishOn(client, local, parsed.publish, log), null, 2) + "\n");
    } else if (parsed.guide !== undefined) {
      out((await readGuide(client, parsed.guide.topic)) + "\n");
    }
  } finally {
    await client.close();
  }
}

/** What {@link startGame} started. */
export type StartedGame = {
  /** What `zero new` prints. */
  result: Record<string, unknown>;
  /** The world's name. */
  name: string;
  /** Whether the engine runs on this computer, reached with no sign-in. */
  local: boolean;
  /** Whether its world is in ZeroMind as this computer's guest. */
  guest: boolean;
  /** The folder the game is kept in. */
  dir?: string;
};

/**
 * Start a game as `zero new` does. With `offline`, or with no sign-in where
 * ZeroMind cannot make a guest's world, an engine on this computer with no
 * world; with no sign-in, an engine on this computer live in a world made as
 * this computer's guest; signed in, a world in the account and a headless
 * engine on it.
 */
export async function startGame(
  options: NewOptions,
  context: string | undefined,
  log: (line: string) => void,
): Promise<StartedGame> {
  // A folder named for the game is never in a World Drive, signed in or not.
  if (options.dir !== undefined) {
    const { assertOutsideDrive } = await import("./drive-world.js");
    assertOutsideDrive(resolve(options.dir));
  }
  let local = Boolean(options.offline);
  let live: GuestLive | undefined;
  if (!local) {
    try {
      await cliBearer();
    } catch (error) {
      if (!notSignedIn(error)) throw error;
      log("Not signed in: making the world as a guest, with no account (zero login signs in).");
      local = true;
    }
  }
  if (local) {
    // Nothing to install or launch may run before this is known: a second
    // engine for a game is refused before a world is made for it, and a
    // folder that cannot hold the game before anything is made.
    const { assertNoLocalEngine } = await import("./local-engine.js");
    assertNoLocalEngine(options.name);
    const { gameFolder } = await import("./local-games.js");
    const dir = gameFolder(options.name, options.dir);
    if (!options.offline) live = await guestWorld(options.name, log);
    let result: Record<string, unknown>;
    try {
      result = await newLocalEngine({ ...options, dir }, log, live);
    } catch (error) {
      if (!live || !(error instanceof WorldLoadFailed)) throw error;
      log(
        `${error.message}\nStarting an engine on this computer with no world instead; nothing can be published from it. The world "${live.world.name}" (${live.world.guid}) stays in ZeroMind as this computer's guest.`,
      );
      live = undefined;
      result = await newLocalEngine({ ...options, dir }, log);
    }
    await rememberEngineTools(options.name, log);
    return { result, name: live?.world.name ?? options.name, local: true, guest: Boolean(live), dir };
  }
  const client = await hostedClient(context);
  try {
    const conversation = await conversationId(remoteUrl(), context);
    const result = await newWorld(client, options, conversation, log);
    return { result, name: options.name, local: false, guest: false };
  } finally {
    await client.close();
  }
}

/**
 * Keep the tool list of the local engine that runs, so `zero mcp` can list
 * the engine's tools before it starts one. A list that cannot be read is
 * left to the next start.
 */
export async function rememberEngineTools(name: string, log: (line: string) => void): Promise<void> {
  const engine = localEngineNamed(name);
  if (!engine) return;
  try {
    const { saveEngineTools } = await import("./engine-tools.js");
    saveEngineTools(await new LocalEngineClient(engine).listTools());
  } catch (error) {
    log(`Could not read the engine's tool list (${(error as Error).message.split("\n")[0]}).`);
  }
}

/** Refuse to publish from a local engine whose world is on this computer only. */
export function assertPublishable(local: LocalEngine): void {
  if (!local.world)
    throw new Error(
      `The local engine "${local.name}" runs with its world on this computer only, so there is nothing to publish from it. zero close ${engineFlag(local.name)} stops it; then, signed in (zero login --no-browser), zero new "<name>" makes a world in ZeroMind that zero publish shares.`,
    );
}

/** Publish the world of the engine `client` reaches, as `zero publish` does. */
export async function publishOn(
  client: Client,
  local: LocalEngine | undefined,
  options: PublishOptions,
  log: (line: string) => void,
): Promise<Record<string, unknown>> {
  const { shellResult, shellCode } = await import("./cli-remote.js");
  const shell = async (command: string) => {
    const answer = await executeAndWait(client, shellCode(command));
    const result = shellResult(outcomeData(answer));
    if (!result) throw new Error(`The engine returned no shell result: ${answer.text}`);
    return result;
  };
  return local?.world
    ? await publishGuestWorld(client, local.world, options, shell, log)
    : await publishWorld(client, options, shell, log);
}

export type CaptureOptions = {
  output?: string;
  /** With `--sheet`, how many frames the one picture holds. */
  sheet?: number;
  input: Record<string, unknown>;
  /** Answer what is on screen as text instead of saving an image. */
  describe?: boolean;
  /** With `describe`, print the whole description as JSON. */
  json?: boolean;
};

/** The frames a contact sheet holds: from 2 to this many. */
export const MOST_SHEET_FRAMES = 16;

/** The size of one frame of a contact sheet, in pixels (16:9). */
export const SHEET_CELL = { width: 480, height: 270 } as const;

/**
 * The grid `frames` frames are laid out in: exactly `frames` cells, the
 * columns no fewer than the rows and as close to them as the count allows.
 */
export function sheetGrid(frames: number): { columns: number; rows: number } {
  let rows = Math.floor(Math.sqrt(frames));
  while (frames % rows !== 0) rows--;
  return { columns: frames / rows, rows };
}

/** The `capture` arguments for a contact sheet of `frames` frames over `seconds`. */
export function sheetInput(frames: number, seconds: number): Record<string, unknown> {
  const { columns, rows } = sheetGrid(frames);
  return {
    mode: "collage",
    duration: seconds,
    grid: `${columns}x${rows}`,
    width: columns * SHEET_CELL.width,
    height: rows * SHEET_CELL.height,
    format: "png",
  };
}

export function parseCapture(args: string[]): CaptureOptions {
  let output: string | undefined;
  let input: Record<string, unknown> = {};
  let describe = false;
  let json = false;
  let sheet: number | undefined;
  let seconds: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "-o" || flag === "--output") output = required(args, ++i, flag);
    else if (flag === "--sheet") {
      const n = Number(required(args, ++i, flag));
      if (!Number.isInteger(n) || n < 2 || n > MOST_SHEET_FRAMES)
        throw new Error(`--sheet takes how many frames the picture holds, from 2 to ${MOST_SHEET_FRAMES}`);
      sheet = n;
    } else if (flag === "--seconds") {
      const n = Number(required(args, ++i, flag));
      if (!Number.isFinite(n) || n <= 0 || n > 60)
        throw new Error("--seconds takes the seconds a sheet spans, above 0 and at most 60");
      seconds = n;
    } else if (flag === "--describe") describe = true;
    else if (flag === "--json") json = true;
    else if (args[i] === "--input") {
      const parsed: unknown = JSON.parse(required(args, ++i, "--input"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("--input must be a JSON object");
      input = parsed as Record<string, unknown>;
    } else
      throw new Error(
        `Unexpected argument: ${args[i]}\nUsage: zero capture [-o <file.png>] | zero capture --sheet <n> [--seconds <s>] [-o <file.png>] | zero capture --describe [--json]`,
      );
  }
  if (seconds !== undefined && sheet === undefined)
    throw new Error("--seconds goes with --sheet: the seconds the sheet's frames span");
  if (sheet !== undefined) {
    if (describe) throw new Error("--sheet saves a picture and --describe answers text; take one, then the other");
    if (output && !/\.png$/i.test(output)) throw new Error("--sheet writes a PNG: name the file with .png");
    return { output, sheet, input: { ...input, ...sheetInput(sheet, seconds ?? 4) } };
  }
  if (describe && output)
    throw new Error("--describe answers in text and saves no image; drop -o, or take the image with a second zero capture");
  if (json && !describe) throw new Error("--json goes with --describe");
  if (describe) return { input, describe, json };
  // The file's name chooses the image's format, unless the input names one.
  if (output && input.format === undefined) {
    if (/\.png$/i.test(output)) input = { ...input, format: "png" };
    else if (/\.jpe?g$/i.test(output)) input = { ...input, format: "jpeg" };
  }
  return { output, input };
}

/** A JSON value as a Luau expression; null and undefined are nil. */
export function luauValue(value: unknown): string {
  if (value === null || value === undefined) return "nil";
  if (typeof value === "string") return luauString(value);
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) return `{ ${value.map(luauValue).join(", ")} }`;
  return `{ ${Object.entries(value)
    .filter(([, field]) => field !== undefined)
    .map(([key, field]) => `[ ${luauString(key)} ] = ${luauValue(field)}`)
    .join(", ")} }`;
}

/**
 * The value a registry tool returned: the `value` of its `{ ok, tool, value }`
 * envelope, out of the `result` an `execute` answers it in, else the answer
 * itself.
 */
export function toolValue(outcome: ToolOutcome): unknown {
  let value = outcomeData(outcome);
  for (let depth = 0; depth < 4; depth++) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const row = value as Record<string, unknown>;
    if (row.error !== undefined && row.error !== null)
      throw new Error(typeof row.error === "string" ? row.error : JSON.stringify(row.error));
    if (row.ok === false && row.error === undefined)
      throw new Error(`${String(row.tool ?? "The tool")} failed: ${JSON.stringify(row).slice(0, 500)}`);
    if (typeof row.tool === "string" && "value" in row) value = row.value;
    else if ("result" in row) value = row.result;
    else return value;
  }
  return value;
}

/**
 * Run `toolbox.tool` from the engine's registry with positional `args` and
 * answer its value, less the fields `without` names. It runs through
 * `execute`, which every engine is reached by, and is followed to its end
 * however long it takes. A tool that answers nil and a reason has failed for
 * that reason.
 */
export async function useTool(
  client: Client,
  toolbox: string,
  tool: string,
  args: unknown[] = [],
  without: string[] = [],
): Promise<unknown> {
  const name = luauValue(`${toolbox}.${tool}`);
  const code = [
    `local answer = table.pack(pcall(tools.use, ${[toolbox, tool, ...args].map(luauValue).join(", ")}))`,
    `if not answer[1] then return { ok = false, tool = ${name}, error = tostring(answer[2]) } end`,
    `if answer[2] == nil and answer[3] ~= nil then return { ok = false, tool = ${name}, error = tostring(answer[3]) } end`,
    ...without.map((field) => `answer[2][ ${luauString(field)} ] = nil`),
    `return { ok = true, tool = ${name}, value = answer[2] }`,
  ].join("\n");
  return toolValue(await executeAndWait(client, code));
}

/** What is on screen, as the engine's `viewport.describe` says it. */
export async function describeScreen(client: Client): Promise<{ text: string } & Record<string, unknown>> {
  let value: unknown;
  try {
    value = await useTool(client, "viewport", "describe");
  } catch (error) {
    if (/has no tool 'describe'/.test((error as Error).message))
      throw new Error(
        "This engine cannot describe its screen yet (its viewport toolbox has no describe). zero engine install updates it; zero capture -o shot.png takes a picture meanwhile.",
      );
    throw error;
  }
  if (!value || typeof value !== "object" || typeof (value as { text?: unknown }).text !== "string")
    throw new Error(`The engine answered no description: ${JSON.stringify(value).slice(0, 500)}`);
  return value as { text: string } & Record<string, unknown>;
}

export function parsePublish(args: string[]): PublishOptions {
  let message = "Publish from the zero CLI";
  let keepDraft = false;
  let cover: string | undefined;
  let clip: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "-m" || flag === "--message") message = required(args, ++i, flag);
    else if (args[i] === "--keep-draft") keepDraft = true;
    else if (flag === "--cover") cover = resolve(required(args, ++i, flag));
    else if (flag === "--clip") clip = resolve(required(args, ++i, flag));
    else
      throw new Error(
        `Unexpected argument: ${args[i]}\nUsage: zero publish [-m "<message>"] [--cover <image>] [--clip <clip.mp4>] [--keep-draft]`,
      );
  }
  if (!message.trim()) throw new Error("-m needs a message");
  if (cover && !/\.(png|jpe?g|webp)$/i.test(cover))
    throw new Error("--cover takes a picture: a .png, .jpg or .webp (zero capture -o shot.png takes one)");
  if (clip && !/\.mp4$/i.test(clip))
    throw new Error("--clip takes an MP4 (zero record -o clip.mp4 films one)");
  for (const [flag, path] of [["--cover", cover], ["--clip", clip]] as const)
    if (path && !existsSync(path)) throw new Error(`${flag}: there is no file ${path}`);
  if (keepDraft && (cover || clip))
    throw new Error("--cover and --clip go on the published page; --keep-draft publishes none");
  return { message, keepDraft, ...(cover ? { cover } : {}), ...(clip ? { clip } : {}) };
}

function parseGuide(args: string[]): { topic?: string } {
  if (args.some((a) => a.startsWith("-")))
    throw new Error('Usage: zero guide [<path> | "<search words>"]');
  const topic = args.join(" ").trim();
  return topic ? { topic } : {};
}
