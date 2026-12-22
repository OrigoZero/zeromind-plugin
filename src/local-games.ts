// The games `zero new` started on this computer with no sign-in, kept so a
// game outlives its engine: an engine stops after an idle period, at
// `zero close`, or with the session, and `zero open <folder>` (or the game's
// name) starts it again on the same world. A game's folder holds its world's
// source as files when its engine runs with no world in ZeroMind; a game whose
// world is in ZeroMind as this computer's guest is found again by that world.
// Each game is kept in a file of its own (`games/<id>.json` in the data root),
// so games started side by side from several shells never write one file.

import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { dataDir } from "./config.js";
import { assertOutsideDrive } from "./drive-world.js";
import { engineId } from "./local-engine.js";

/** A game kept on this computer. */
export type LocalGame = {
  /** Its engine's id ({@link engineId} of its name). */
  id: string;
  name: string;
  /** The folder its world is kept in, as an absolute path. */
  dir?: string;
  /** The ZeroMind world it is live in, made as this computer's guest. */
  world?: string;
  /** The guest that made the world. */
  guestUser?: string;
  createdAt: string;
  openedAt?: string;
};

/** The folder that keeps one file per game. */
export const gamesRoot = () => join(dataDir(), "games");

/** The file game `id` is kept in. */
export const gamePath = (id: string) => join(gamesRoot(), `${id}.json`);

/** The games kept on this computer, by id. */
export function readGames(): LocalGame[] {
  let names: string[];
  try {
    names = readdirSync(gamesRoot()).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const games: LocalGame[] = [];
  for (const name of names) {
    try {
      const value = JSON.parse(readFileSync(join(gamesRoot(), name), "utf8")) as Partial<LocalGame> | null;
      if (value && typeof value.id === "string" && typeof value.name === "string")
        games.push(value as LocalGame);
    } catch {
      // A file that is not a game's record is no game.
    }
  }
  return games;
}

function writeGame(game: LocalGame): void {
  mkdirSync(gamesRoot(), { recursive: true });
  const pending = `${gamePath(game.id)}.${process.pid}`;
  writeFileSync(pending, JSON.stringify(game, null, 2) + "\n", { mode: 0o600 });
  renameSync(pending, gamePath(game.id));
}

/** `path` with every link on the way resolved, or as given where it does not exist. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Keep `game`, in place of the game of the same id or folder. */
export function rememberGame(game: LocalGame): void {
  const dir = game.dir ? real(game.dir) : undefined;
  for (const other of readGames())
    if (other.id !== game.id && dir && other.dir && real(other.dir) === dir)
      rmSync(gamePath(other.id), { force: true });
  writeGame({ ...game, ...(dir ? { dir } : {}) });
}

/** The game kept in folder `dir`. */
export function gameInFolder(dir: string): LocalGame | undefined {
  const wanted = real(dir);
  return readGames().find((g) => g.dir && real(g.dir) === wanted);
}

/** The game named `name` (by its name or its id). */
export function gameNamed(name: string): LocalGame | undefined {
  const id = engineId(name);
  return readGames().find((g) => g.id === id);
}

/** Whether `target` names a folder: a path that exists as one, or one written as a path. */
export function namesFolder(target: string): boolean {
  if (/^(\.{1,2}|~)?\//.test(target) || target === "." || target === "..") return true;
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether a game's folder is made in `cwd` when none is named: a folder that
 * can be written, and not the file system's root (where an MCP host may start
 * the CLI).
 */
function holdsGames(cwd: string): boolean {
  if (resolve(cwd) === resolve("/")) return false;
  try {
    accessSync(cwd, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The folder a new game named `name` keeps its world in: `dir` when one is
 * named, else a folder of the game's id in the working directory, or in the
 * data root (`game-folders/`) where the working directory takes no folder. A
 * folder that already holds files is taken when it was named, or when it is
 * this game's; the folder a name chose by itself is not filled over another's
 * files.
 */
export function gameFolder(name: string, dir: string | undefined, cwd = process.cwd()): string {
  const path =
    dir !== undefined
      ? resolve(cwd, dir)
      : holdsGames(cwd)
        ? resolve(cwd, engineId(name))
        : join(dataDir(), "game-folders", engineId(name));
  // A World Drive holds worlds; a game never starts in one.
  assertOutsideDrive(path);
  if (existsSync(path)) {
    if (!statSync(path).isDirectory())
      throw new Error(`${path} is a file; a game keeps its world in a folder (--dir <folder>).`);
    const kept = gameInFolder(path);
    if (!dir && !kept && readdirSync(path).length)
      throw new Error(
        `${path} already holds files, and they are not a game this CLI made; name the game's folder with --dir <folder> (a folder that holds a world's files opens that world).`,
      );
  }
  return path;
}

/** The game folder `dir` names, for a folder no kept game names: a game named after the folder. */
export function folderGame(dir: string): LocalGame {
  const path = real(dir);
  return {
    id: engineId(basename(path)),
    name: basename(path),
    dir: path,
    createdAt: new Date().toISOString(),
  };
}
