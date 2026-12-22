// `zero open <folder>` and `zero open "<game>"` for a game `zero new` made on
// this computer: its engine starts again on the same world, the folder's
// files when the game is kept on this computer, or its world in ZeroMind when
// it is live there as this computer's guest.

import { existsSync } from "node:fs";
import { assertOutsideDrive } from "./drive-world.js";
import { resolve } from "node:path";
import { folderGame, gameInFolder, gameNamed, namesFolder, type LocalGame } from "./local-games.js";

/** The flags `zero open` takes for a game on this computer. */
const LOCAL_FLAGS = new Set([
  "--software-rendering",
  "--width",
  "--height",
  "--idle-minutes",
  "--headless",
  "--edit",
]);

/**
 * The game on this computer `zero open`'s arguments name: a folder, or the
 * name of a game kept here. Answers nothing for a world in ZeroMind.
 */
export function localOpenTarget(args: string[]): string | undefined {
  const target = positional(args);
  if (target === undefined) return undefined;
  return namesFolder(target) || gameNamed(target) ? target : undefined;
}

function positional(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--world") return args[i + 1];
    if (["--branch", "--session", "--bin", "--width", "--height", "--idle-minutes"].includes(a)) {
      i++;
      continue;
    }
    if (!a.startsWith("-")) return a;
  }
  return undefined;
}

export type LocalOpenOptions = {
  softwareRendering?: boolean;
  width?: number;
  height?: number;
  idleMinutes?: number;
};

/** The options `zero open` takes for a game on this computer; any other is refused, naming why. */
export function parseLocalOpen(args: string[], target: string): LocalOpenOptions {
  const options: LocalOpenOptions = {};
  let seen = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--world") {
      i++;
      seen = true;
      continue;
    }
    if (!a.startsWith("-")) {
      if (a === target && !seen) {
        seen = true;
        continue;
      }
      throw new Error(`Unexpected argument: ${a}\nUsage: zero open <folder> | "<game>"`);
    }
    if (!LOCAL_FLAGS.has(a))
      throw new Error(
        `${a} applies to a world in ZeroMind; "${target}" is a game on this computer, whose engine starts here. Usage: zero open <folder> | "<game>" [--software-rendering] [--width <pixels> --height <pixels>] [--idle-minutes <minutes>]`,
      );
    if (a === "--software-rendering") options.softwareRendering = true;
    else if (a === "--width" || a === "--height" || a === "--idle-minutes") {
      const value = args[++i];
      const n = Number(value);
      const least = a === "--idle-minutes" ? 0 : 1;
      if (value === undefined || !Number.isInteger(n) || n < least)
        throw new Error(`${a} takes a whole number${least ? " from 1" : ""}`);
      if (a === "--width") options.width = n;
      else if (a === "--height") options.height = n;
      else options.idleMinutes = n;
    }
  }
  return options;
}

/** The game `target` names: the game kept in that folder, a folder that holds a world's files, or a game by name. */
export function resolveLocalGame(target: string): LocalGame {
  if (namesFolder(target)) {
    const dir = resolve(target.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
    if (!existsSync(dir))
      throw new Error(
        `There is no folder ${dir}. zero new "<name>" --dir ${target} makes a game there.`,
      );
    return gameInFolder(dir) ?? folderGame(dir);
  }
  const game = gameNamed(target);
  if (!game) throw new Error(`No game named "${target}" was made on this computer.`);
  return game;
}

/** Start the engine of the game `target` names again, as `zero open` does. */
export async function openLocalGame(
  target: string,
  args: string[],
  log: (line: string) => void,
): Promise<{ result: Record<string, unknown>; next?: string }> {
  const options = parseLocalOpen(args, target);
  const game = resolveLocalGame(target);
  // A World Drive holds worlds; its folders are never a game's.
  if (game.dir) assertOutsideDrive(game.dir, undefined, "reopen");
  const { localEngineNamed, engineFlag } = await import("./local-engine.js");
  const running = localEngineNamed(game.name);
  if (running)
    return {
      result: {
        world: {
          name: game.name,
          ...(game.world ? { guid: game.world } : { local: true }),
          ...(game.dir ? { dir: game.dir } : {}),
        },
        engine: { name: running.name, running: true, log: running.log },
        note: `The engine of "${game.name}" already runs; zero ${engineFlag(game.name)} <command> reaches it.`,
      },
    };
  const { newLocalEngine, localNextSteps, rememberEngineTools } =
    await import("./cli-first-run.js");
  let live: Parameters<typeof newLocalEngine>[2];
  if (game.world) {
    const { storedGuest } = await import("./guest.js");
    const guest = storedGuest();
    if (!guest || (game.guestUser && guest.user_id !== game.guestUser))
      throw new Error(
        `The game "${game.name}" is live in the world ${game.world}, made by a guest this CLI no longer holds, so its engine cannot go live in it from here.${game.dir ? ` zero new "${game.name} copy" --dir ${game.dir} --offline starts an engine on the game's folder instead.` : ""}`,
      );
    live = {
      world: { guid: game.world, name: game.name },
      userToken: guest.session_token,
      expiresAt: guest.expires_at,
      guestUser: guest.user_id,
    };
    log(
      `Opening "${game.name}" again: its world ${game.world} is in ZeroMind as this computer's guest.`,
    );
  } else log(`Opening "${game.name}" again from ${game.dir}.`);
  const result = await newLocalEngine(
    {
      name: game.name,
      ...(game.dir ? { dir: game.dir } : {}),
      ...(game.world ? {} : { offline: true }),
      ...options,
    },
    log,
    live,
  );
  await rememberEngineTools(game.name, log);
  return {
    result: { ...result, reopened: true },
    next: localNextSteps(game.name, Boolean(live), game.dir),
  };
}
