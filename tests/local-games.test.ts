// The games kept on this computer and the ids their engines go by: one record
// per game, a folder for a game whose working directory takes none, and an
// id per name that tells games in any script apart.
import { afterEach, beforeEach, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineId } from "../src/local-engine.js";
import { gameFolder, gameInFolder, gameNamed, readGames, rememberGame } from "../src/local-games.js";

let dir: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zero-local-games-"));
  process.env.ZERO_DATA_DIR = join(dir, "data");
});

afterEach(() => {
  process.env = { ...saved };
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

it("gives names that differ in case, accents or punctuation one id, and names in other scripts ids of their own", () => {
  expect(engineId("Space Racer!")).toBe("space-racer");
  expect(engineId("space  racer")).toBe("space-racer");
  expect(engineId("Ääni")).toBe(engineId("aani"));
  expect(engineId("Ääni")).toBe("aani");
  const japanese = [engineId("ゲーム"), engineId("レース"), engineId("Racer ゲーム"), engineId("Racer レース")];
  expect(new Set(japanese).size).toBe(4);
  expect(japanese[0]).toMatch(/^game-[0-9a-f]{8}$/);
  expect(japanese[2]).toMatch(/^racer-[0-9a-f]{8}$/);
  // The same name is the same id every time.
  expect(engineId("ゲーム")).toBe(japanese[0]);
  expect(engineId("Игра")).not.toBe(engineId("Гонка"));
});

it("keeps each game in a file of its own, and a folder another game takes over is that game's", () => {
  rememberGame({ id: "space-racer", name: "Space Racer", dir: join(dir, "a"), createdAt: "t" });
  rememberGame({ id: "cave-diver", name: "Cave Diver", dir: join(dir, "b"), createdAt: "t" });
  expect(readdirSync(join(dir, "data", "games")).sort()).toEqual(["cave-diver.json", "space-racer.json"]);
  expect(readGames().map((g) => g.name)).toEqual(["Cave Diver", "Space Racer"]);
  expect(gameNamed("space racer")?.dir).toBe(join(dir, "a"));
  // A new game in Space Racer's folder replaces it there.
  rememberGame({ id: "tetris", name: "Tetris", dir: join(dir, "a"), createdAt: "t" });
  expect(readGames().map((g) => g.name)).toEqual(["Cave Diver", "Tetris"]);
  expect(gameInFolder(join(dir, "a"))?.name).toBe("Tetris");
});

it("makes a game's folder in the working directory, or in the data root where the working directory takes none", () => {
  const work = join(dir, "work");
  mkdirSync(work);
  expect(gameFolder("My Game", undefined, work)).toBe(join(work, "my-game"));
  expect(gameFolder("My Game", "elsewhere", work)).toBe(join(work, "elsewhere"));
  // The file system's root (where an MCP host may start the CLI) and a folder that cannot be written take no game.
  expect(gameFolder("My Game", undefined, "/")).toBe(join(dir, "data", "game-folders", "my-game"));
  if (process.getuid?.() !== 0) {
    chmodSync(work, 0o500);
    expect(gameFolder("My Game", undefined, work)).toBe(join(dir, "data", "game-folders", "my-game"));
    chmodSync(work, 0o700);
  }
});
