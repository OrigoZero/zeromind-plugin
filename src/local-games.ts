// The games `zero new` started on this computer with no sign-in, kept so a
// game outlives its engine: an engine stops after an idle period, at
// `zero close`, or with the session, and `zero open <folder>` (or the game's
// name) starts it again on the same world. A game's folder holds its world's
// source as files when its engine runs with no world in ZeroMind; a game whose
// world is in ZeroMind as this computer's guest is found again by that world.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { dataDir } from "./config.js";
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

export const gamesPath = () => join(dataDir(), "games.json");

/** The games kept on this computer. */
export function readGames(): LocalGame[] {
  try {
    const value = JSON.parse(readFileSync(gamesPath(), "utf8")) as unknown;
    return Array.isArray(value) ? (value as LocalGame[]) : [];
  } catch {
    return [];
  }
}

function writeGames(games: LocalGame[]): void {
  mkdirSync(dataDir(), { recursive: true });
  const pending = `${gamesPath()}.${process.pid}`;
  writeFileSync(pending, JSON.stringify(games, null, 2) + "\n", { mode: 0o600 });
  renameSync(pending, gamesPath());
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
  const others = readGames().filter(
    (g) => g.id !== game.id && !(dir && g.dir && real(g.dir) === dir),
  );
  writeGames([...others, { ...game, ...(dir ? { dir } : {}) }]);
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
 * The folder a new game named `name` keeps its world in: `dir` when one is
 * named, else a folder of the game's id in the working directory. A folder
 * that already holds files is taken when it was named, or when it is this
 * game's; the folder a name chose by itself is not filled over another's
 * files.
 */
export function gameFolder(name: string, dir: string | undefined, cwd = process.cwd()): string {
  const path = resolve(cwd, dir ?? engineId(name));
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
