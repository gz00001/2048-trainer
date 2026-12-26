/**
 * Checks a kept game (see play.ts) from its first tile to its last, or up to where it was kept:
 *   node official/proof.ts DIR
 * It began with two new tiles, every key moved something, every board is the one before it after that key plus exactly
 * one new 2 or 4, and the end is what the game itself saved: the same tiles and the same score. The rules are written
 * down once more here on purpose, in the plainest way, instead of asking the player's own copy of the game.
 */
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

/** 16 digits in base 32, one for each cell from the bottom right to the top left: 0 is empty, 1 a 2, 2 a 4, f a 32768,
 *  g a 65536 and h a 131072. */
export const tiles = (text: string) => Array.from(text, (digit) => (digit === "0" ? 0 : 2 ** parseInt(digit, 32))).reverse();

/** The four cells of a row or column, from the side that the tiles move to. */
export const LANE: Record<string, (lane: number, i: number) => number> = {
  u: (lane, i) => lane + 4 * i,
  d: (lane, i) => lane + 4 * (3 - i),
  l: (lane, i) => 4 * lane + i,
  r: (lane, i) => 4 * lane + 3 - i,
};

export function press(board: number[], key: string): { after: number[]; points: number } {
  const after = Array<number>(16).fill(0);
  let points = 0;
  for (let lane = 0; lane < 4; lane++) {
    const at = [0, 1, 2, 3].map((i) => LANE[key](lane, i)), left = at.map((cell) => board[cell]).filter(Boolean);
    for (let i = 0; left.length; i++) {
      let tile = left.shift()!;
      if (left[0] === tile) points += tile += left.shift()!;
      after[at[i]] = tile;
    }
  }
  return { after, points };
}

export interface Proof {
  moves: number;
  score: number;
  largest: number;
  /** which part of the new tiles were a 4; the game makes one in ten */
  fours: number;
}

/** Throws if something isn't right. */
export function check(dir: string): Proof {
  const lines = readFileSync(join(dir, "moves.txt"), "utf8").trim().split("\n");
  const saved = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  const end = Array<number>(16).fill(0);
  for (const tile of saved.grid.cells.flat()) if (tile) end[4 * tile.position.y + tile.position.x] = tile.value;

  const wrong = lines.findIndex((line) => !/^[0-9a-v]{16} [urdl]$/.test(line));
  if (wrong >= 0) throw new Error(`move ${wrong + 1} is not a board and a key`);
  const boards = [...lines.map((line) => tiles(line.slice(0, 16))), end];
  const first = boards[0].filter(Boolean);
  if (first.length !== 2 || first.some((tile) => tile > 4)) throw new Error(`it began with ${first.join(", ")}`);

  let score = 0, fours = 0;
  lines.forEach((line, i) => {
    const { after, points } = press(boards[i], line[17]), next = boards[i + 1];
    if (after.every((tile, cell) => tile === boards[i][cell])) throw new Error(`move ${i + 1} moves nothing`);
    const changed = next.flatMap((tile, cell) => (tile === after[cell] ? [] : [cell]));
    if (changed.length !== 1 || after[changed[0]] || ![2, 4].includes(next[changed[0]])) throw new Error(`move ${i + 1} doesn't lead to the next board`);
    if (next[changed[0]] === 4) fours++;
    score += points;
  });
  if (score !== saved.score) throw new Error(`the moves are worth ${score} points, but the game says ${saved.score}`);
  return { moves: lines.length, score, largest: Math.max(...end), fours: fours / lines.length };
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) { // also through a link
  const { moves, score, largest, fours } = check(process.argv[2]);
  console.log(`right: ${moves} moves from an empty board to a ${largest}, ${score} points as the game says, ${(100 * fours).toFixed(1)}% of the new tiles were a 4`);
}
