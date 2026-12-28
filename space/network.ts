/**
 * The network, as in native/engine.h, for a web page: what is a board worth?
 *
 * 8 patterns of 6 cells and 5 of 4 cells, each looked up in all 8 rotations and reflections of the board: 104 weights
 * add up to a board's value. There is a set of tables for boards up to a 2048, one for a 4096 and one for an 8192.
 * pack.ts writes the files that this reads.
 *
 * A board is 16 numbers from the top left on: 0 is empty, 1 is a 2, 11 is a 2048.
 */

/** the largest tile a set starts with, and how many different tiles it tells apart */
export const SETS = [
  { from: 0, base: 12 },
  { from: 12, base: 13 },
  { from: 13, base: 14 },
];
/** What network.json says about a part of the packed network: the sets one by one, and then the roads (road.ts). */
export type Part = {
  /** how many files it comes in */
  pieces: number;
  bytes: number;
  /** the tile that a road leads to: 15 is a 32768 */
  goal?: number;
};
/** the weights are whole numbers of this */
export const STEP = 8;
/**
 * Larger tiles than an 8192 are halved before the network sees them (player.ts), and then boards look the same that aren't.
 * Which tiles from a 128 up are really there adds this many different amounts to a board's value.
 */
export const TALL_FROM = 7, TALL = 512;

export const LARGE = [
  [0, 1, 2, 3, 4, 5],
  [4, 5, 6, 7, 8, 9],
  [0, 1, 2, 4, 5, 6],
  [4, 5, 6, 8, 9, 10],
  [0, 1, 2, 5, 6, 9],
  [0, 1, 4, 5, 6, 7],
  [0, 1, 5, 6, 7, 10],
  [1, 2, 3, 5, 6, 9],
];
export const SMALL = [
  [0, 1, 2, 3],
  [4, 5, 6, 7],
  [0, 1, 4, 5],
  [1, 2, 5, 6],
  [5, 6, 9, 10],
];
/** how many weights add up to a board's value */
export const LOOKUPS = 8 * (LARGE.length + SMALL.length);
export const SMALL_AT = SMALL.length << 16; // how many weights the small patterns of a set have
export const setSize = (s: number): number => SETS[s]!.base ** 6 * LARGE.length;

/** cell k of the board as it looks in one of its 8 rotations and reflections */
export function turned(k: number, turn: number): number {
  let row = k >> 2, column = k & 3;
  if (turn & 1) row = 3 - row;
  if (turn & 2) column = 3 - column;
  return turn & 4 ? 4 * column + row : 4 * row + column;
}
const spread = (patterns: number[][]) => Uint8Array.from(patterns.flatMap((cells) => [0, 1, 2, 3, 4, 5, 6, 7].flatMap((turn) => cells.map((k) => turned(k, turn)))));
export const LARGE_CELLS = spread(LARGE), SMALL_CELLS = spread(SMALL);

const NEVER = -32768; // nobody has learned this weight yet

/** Fills in the learned weights from what pack.ts wrote, from byte `from` on. The others stay as they are. */
export function unpack(data: ArrayBuffer, from: number, all: Int16Array): void {
  const view = new DataView(data), nruns = view.getUint32(from, true), n = view.getUint32(from + 4, true);
  const runs = new Uint8Array(data, from + 8, nruns), codes = new Int8Array(data, from + 8 + nruns, n);
  let at = 0, next = 0, wide = from + 8 + nruns + n, learned = false;
  for (let i = 0; i < nruns; learned = !learned) {
    let length = 0, scale = 1, byte;
    do {
      byte = runs[i++]!;
      length += (byte & 127) * scale;
      scale *= 128;
    } while (byte & 128);
    if (learned)
      for (const end = at + length; at < end; at++) {
        const code = codes[next++]!;
        if (code !== -128) all[at] = code;
        else {
          all[at] = view.getInt16(wide, true);
          wide += 2;
        }
      }
    else at += length;
  }
  if (at !== all.length || next !== n || wide !== data.byteLength) throw new Error("the network's file is damaged");
}

export class Network {
  private large: Int16Array[] = [];
  private small: Int16Array[] = [];
  private tall = new Float32Array(TALL);

  /** how many sets there are so far */
  get sets(): number {
    return this.large.length;
  }

  /** The next set, as pack.ts packed it, unzipped. What large tiles add comes with the last one. */
  add(data: ArrayBuffer): void {
    const s = this.sets, size = setSize(s), last = s === SETS.length - 1;
    const all = new Int16Array(size + SMALL_AT).fill(s ? NEVER : 0);
    if (last) this.tall = new Float32Array(data.slice(0, 4 * TALL));
    unpack(data, last ? 4 * TALL : 0, all);
    this.large.push(all.subarray(0, size));
    this.small.push(all.subarray(size));
  }

  /**
   * What a board is worth. Its largest tile is an 8192 at most, and the set for it is there. `which` says which tiles from
   * a 128 up were there before they were halved, a bit for each, and is 0 if none were.
   */
  value(b: Uint8Array, which = 0): number {
    let top = 0;
    for (let k = 0; k < 16; k++) if (b[k]! > top) top = b[k]!;
    const s = top < 12 ? 0 : top < 13 ? 1 : 2, base = SETS[s]!.base, tab = base ** 6;
    const large = this.large[s]!, small = this.small[s]!;
    let sum = 0;
    for (let p = 0, c = 0; p < LARGE.length; p++)
      for (let turn = 0; turn < 8; turn++, c += 6) {
        const i = p * tab + ((((b[LARGE_CELLS[c]!]! * base + b[LARGE_CELLS[c + 1]!]!) * base + b[LARGE_CELLS[c + 2]!]!) * base + b[LARGE_CELLS[c + 3]!]!) * base + b[LARGE_CELLS[c + 4]!]!) * base + b[LARGE_CELLS[c + 5]!]!;
        const w = large[i]!;
        sum += w === NEVER ? this.inheritedLarge(s, p, c, b) : w;
      }
    for (let p = 0, c = 0; p < SMALL.length; p++)
      for (let turn = 0; turn < 8; turn++, c += 4) {
        const w = small[(p << 16) | b[SMALL_CELLS[c]!]! | (b[SMALL_CELLS[c + 1]!]! << 4) | (b[SMALL_CELLS[c + 2]!]! << 8) | (b[SMALL_CELLS[c + 3]!]! << 12)]!;
        sum += w === NEVER ? this.inheritedSmall(s, p, c, b) : w;
      }
    return sum * STEP + this.tall[which]!;
  }

  /** A weight nobody has learned yet counts as the same one in the set before, whose largest tile stands for larger ones. */
  private inheritedLarge(s: number, p: number, c: number, b: Uint8Array): number {
    while (s--) {
      const base = SETS[s]!.base;
      let i = 0;
      for (let k = 0; k < 6; k++) i = i * base + Math.min(b[LARGE_CELLS[c + k]!]!, base - 1);
      const w = this.large[s]![p * base ** 6 + i]!;
      if (w !== NEVER) return w;
    }
    return 0;
  }
  private inheritedSmall(s: number, p: number, c: number, b: Uint8Array): number {
    while (s--) {
      const base = SETS[s]!.base;
      let i = p << 16;
      for (let k = 0; k < 4; k++) i |= Math.min(b[SMALL_CELLS[c + k]!]!, base - 1) << (4 * k);
      const w = this.small[s]![i]!;
      if (w !== NEVER) return w;
    }
    return 0;
  }
}
