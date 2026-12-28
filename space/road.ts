/**
 * The part of the network for the road to one big tile, a 16384, 32768 or 65536, as in native/chain.h, for a web page. It says
 * how likely it is to get there.
 *
 * On the road to a 32768 the board holds a 16384, then an 8192 too, then a 4096 and so on: a chain, each half the one
 * before. None of them can merge until a second one of the smallest is made, and then everything falls together. So how
 * many there are says what is still missing. On the board they are written as codes: 13 is the smallest of the chain,
 * which the next one has to be built beside, 14 the one before it, and 15 any other. With two of them it is 14 and 15.
 *
 * Each length of the chain has tables of its own, for the same patterns as network.ts. Their weights add up to a number
 * x, and the chance is scale / (1 + e^-x). pack.ts writes the file that this reads.
 */
import type { Table } from "./endgame.ts";
import { LARGE, LARGE_CELLS, SMALL, SMALL_CELLS, turned, unpack } from "./network.ts";

/** the tile that the chain never goes below: the last few are played as they are */
export const SMALLEST = 5;
/** roads began with a chain of this length before some of them got the shorter ones too */
export const EARLY = 4;
/** the weights are whole numbers of this */
export const FINE = 1 / 256;

const DONE = -1;
// a road's goal is the tile it leads to: 15 is a 32768 and 16 a 65536
export const longest = (goal: number): number => goal - 1 - SMALLEST;
const wanted = (goal: number, length: number): number => goal - 1 - length;
const lastCode = (length: number): number => (length < 3 ? 16 - length : 13);
const small = (goal: number, length: number): number => wanted(goal, length) + (length === longest(goal) ? 1 : 0); // nothing, and the tiles before the one wanted
const base = (goal: number, length: number): number => small(goal, length) + Math.min(length, 3);
/** how many weights there are for one length of the chain */
export const stageSize = (goal: number, length: number): number => base(goal, length) ** 6 * LARGE.length + base(goal, length) ** 4 * SMALL.length;

/** The lengths of the chain in the order in which they are in the trainer's file, for a road that begins with `first` tiles: the early ones come last, the longest first. */
export function inFile(goal: number, first: number): number[] {
  const lengths: number[] = [];
  for (let w = EARLY; w <= longest(goal); w++) lengths.push(w);
  for (let w = EARLY - 1; w >= first; w--) lengths.push(w);
  return lengths;
}

/**
 * How long a board's chain is on the road to this goal. 0 if one of its tiles is there twice: those two are about to
 * merge, and the rest of the network can do that.
 */
export function chainOf(b: Uint8Array, goal: number): number {
  const there = new Uint8Array(18);
  for (let k = 0; k < 16; k++) there[b[k]!]!++;
  let length = 0;
  for (; length < longest(goal) && there[goal - 1 - length]; length++) if (there[goal - 1 - length]! > 1) return 0;
  return length;
}

/**
 * The goal of the road that leads to the next tile a board needs, or 0 if there is none. `from` says how long the chain has
 * to be on the road to a goal, or nothing if that road isn't there. `seen` becomes the board as that road gets to see it.
 *
 * With 32768 4096 2048 1024 the next thing to make is an 8192, and the road to a 32768 does just that from 16384 4096
 * 2048 1024 on. So if the road for the largest tile can't help, a shorter one sees the tiles above the first gap halved.
 */
export function roadOf(b: Uint8Array, from: (goal: number) => number | undefined, seen: Uint8Array): number {
  const there = new Uint8Array(18);
  let top = 0;
  seen.set(b);
  for (let k = 0; k < 16; k++) there[b[k]!]!++, (top = Math.max(top, b[k]!));
  for (; top; top--) {
    if (chainOf(seen, top + 1) >= (from(top + 1) ?? Infinity)) return top + 1;
    let gap = top;
    while (gap && there[gap] === 1) gap--;
    if (!gap || there[gap]) return 0; // nothing to halve, or two that are about to merge
    there.fill(1, gap, top);
    there[top] = 0;
    for (let k = 0; k < 16; k++) if (seen[k]! > gap) seen[k]!--;
  }
  return 0;
}

/** the cells of every row and column, in the order in which their tiles arrive, for each move: up, right, down, left */
const LANES = new Uint8Array(64);
for (let lane = 0; lane < 4; lane++)
  for (let i = 0; i < 4; i++) {
    LANES[4 * lane + i] = lane + 4 * i;
    LANES[16 + 4 * lane + i] = 4 * lane + 3 - i;
    LANES[32 + 4 * lane + i] = lane + 4 * (3 - i);
    LANES[48 + 4 * lane + i] = 4 * lane + i;
  }

/**
 * Moves a board with a chain one way. Its large tiles can't merge, except two of the smallest. In the longest chain two 32
 * make its last tile. False if nothing moves.
 */
function slide(from: Uint8Array, direction: number, to: Uint8Array, last: number, isLongest: boolean): boolean {
  let moved = false;
  for (let lane = 16 * direction, end = lane + 16; lane < end; lane += 4) {
    let n = 0, waiting = 0;
    for (let i = 0; i < 4; i++) {
      const tile = from[LANES[lane + i]!]!;
      if (!tile) continue;
      if (tile === waiting && tile <= last) {
        to[LANES[lane + n++]!] = isLongest && tile === SMALLEST ? last : Math.min(tile + 1, 15);
        waiting = 0;
        moved = true;
      } else {
        if (waiting) to[LANES[lane + n++]!] = waiting;
        waiting = tile;
      }
      if (n + (waiting ? 1 : 0) <= i) moved = true;
    }
    if (waiting) to[LANES[lane + n++]!] = waiting;
    while (n < 4) to[LANES[lane + n++]!] = 0;
  }
  return moved;
}
function count(b: Uint8Array, v: number): number {
  let n = 0;
  for (let k = 0; k < 16; k++) if (b[k] === v) n++;
  return n;
}
/** is one tile v beside a tile w? */
function sideBySide(b: Uint8Array, v: number, w: number): boolean {
  for (let k = 0; k < 16; k++) {
    const other = b[k] === v ? w : b[k] === w ? v : 0;
    if (other && (((k & 3) < 3 && b[k + 1] === other) || (k < 12 && b[k + 4] === other))) return true;
  }
  return false;
}
const boards = (n: number) => Array.from({ length: n }, () => new Uint8Array(16));

export class Road {
  readonly goal: number;
  /** the chance that the last board has */
  chance = 0;
  private tables: readonly Table[] = [];
  /** how long the chain has to be before this plays */
  readonly from: number;
  private readonly longest: number;
  // for each length of the chain
  private readonly weights: Int16Array[] = [];
  private readonly scale: number[] = [];
  private readonly rest: number[] = []; // what the weights that nobody has learned add up to: the others are more or less than that
  private readonly apart: number; // what is left of the chance when two tiles of the chain that follow each other aren't side by side
  private left = 1; // what the last settle() left of it

  private readonly start = new Uint8Array(16);
  private readonly after = boards(4);
  private readonly next = new Uint8Array(16);
  private readonly nextAfter = new Uint8Array(16);
  private readonly digits = new Uint8Array(16);

  /** The part as pack.ts packed it, unzipped. */
  constructor(data: ArrayBuffer) {
    const head = new DataView(data);
    this.goal = head.getInt32(0, true);
    this.from = head.getInt32(4, true);
    this.longest = longest(this.goal);
    this.apart = head.getFloat32(8, true);
    let size = 0, at = 12;
    for (let w = this.from; w <= this.longest; w++, at += 8) {
      this.scale[w] = head.getFloat32(at, true);
      this.rest[w] = head.getFloat32(at + 4, true);
      size += stageSize(this.goal, w);
    }
    const all = new Int16Array(size);
    unpack(data, at, all);
    for (let w = this.from, start = 0; w <= this.longest; w++) this.weights[w] = all.subarray(start, (start += stageSize(this.goal, w)));
  }

  /** The move for a board as roadOf() shows it, or -1 if it isn't on this road yet. Sets `chance`. */
  choose(cells: Uint8Array, tables: readonly Table[]): number {
    const { start, after } = this, length = chainOf(cells, this.goal);
    this.tables = tables;
    if (length < this.from) return -1;
    const last = this.goal - length, code = lastCode(length);
    for (let k = 0; k < 16; k++) start[k] = cells[k]! < last ? cells[k]! : Math.min(code + cells[k]! - last, 15);

    let best = -1;
    this.chance = -1;
    for (let d = 0; d < 4; d++) {
      if (!slide(start, d, after[d]!, code, length === this.longest)) continue;
      const now = this.settle(start, after[d]!, length), left = this.left;
      let c = now === DONE ? 1 : this.expected(after[d]!, now);
      if (now !== DONE && now !== length) c = Math.max(c, this.known(after[d]!, now));
      c *= left;
      if (c > this.chance) {
        this.chance = c;
        best = d;
      }
    }
    if (best < 0) this.chance = 0;
    return best;
  }

  /**
   * After a move from `before` to b: has the chain got longer? Returns its length, or DONE if its smallest tile was
   * there twice and those two have merged. `left` is the part of the chance that is left.
   */
  private settle(before: Uint8Array, b: Uint8Array, length: number): number {
    const last = lastCode(length), n = count(b, last);
    this.left = 1;
    if (n !== 1) {
      // two of them: they have to merge first
      if (!n && length > 1 && !sideBySide(b, last + 1, last + 1)) this.left = this.apart;
      return n ? length : DONE;
    }
    if (count(before, last) > 1) return DONE;
    while (length < this.longest) {
      const v = wanted(this.goal, length), more = count(b, v);
      if (!more) break;
      if (length > 1) {
        for (let k = 0; k < 16; k++) if (b[k] === v) b[k] = 255;
        if (!sideBySide(b, lastCode(length), lastCode(length) + 1)) this.left *= this.apart;
        for (let k = 0; k < 16; k++) if (b[k] === 255) b[k] = v;
      }
      const code = lastCode(length + 1);
      for (let k = 0; k < 16; k++)
        if (b[k] === v) b[k] = code;
        else if (length >= 3 && (b[k] === 14 || b[k] === 13)) b[k]!++; // 14 becomes 15, 13 becomes 14
      length++;
      if (more > 1) break;
    }
    return length;
  }

  /** the chance over every tile that can come */
  private expected(b: Uint8Array, length: number): number {
    const { next, nextAfter } = this, last = lastCode(length), isLongest = length === this.longest;
    let sum = 0, empty = 0;
    next.set(b);
    for (let k = 0; k < 16; k++) {
      if (b[k]) continue;
      empty++;
      for (let tile = 1; tile <= 2; tile++) {
        let top = 0;
        next[k] = tile;
        for (let d = 0; d < 4 && top < 1; d++) {
          if (!slide(next, d, nextAfter, last, isLongest)) continue;
          const now = this.settle(next, nextAfter, length), left = this.left;
          let c = 1;
          if (now !== DONE) {
            c = this.worth(nextAfter, now);
            if (now !== length) c = Math.max(c, this.known(nextAfter, now));
          }
          if (left * c > top) top = left * c;
        }
        sum += top * (tile === 1 ? 0.9 : 0.1);
      }
      next[k] = 0;
    }
    return sum / empty;
  }

  /** what the network says about a board */
  private worth(b: Uint8Array, length: number): number {
    const { digits, goal } = this, weights = this.weights[length]!, n = base(goal, length), few = small(goal, length), codes = n - few;
    const tab = n ** 6, smallTab = n ** 4, smallAt = tab * LARGE.length;
    for (let k = 0; k < 16; k++) digits[k] = b[k]! >= 16 - codes ? n - 16 + b[k]! : Math.min(b[k]!, few - 1);
    let sum = 0;
    for (let p = 0, c = 0; p < LARGE.length; p++)
      for (let turn = 0; turn < 8; turn++, c += 6)
        sum += weights[p * tab + ((((digits[LARGE_CELLS[c]!]! * n + digits[LARGE_CELLS[c + 1]!]!) * n + digits[LARGE_CELLS[c + 2]!]!) * n + digits[LARGE_CELLS[c + 3]!]!) * n + digits[LARGE_CELLS[c + 4]!]!) * n + digits[LARGE_CELLS[c + 5]!]!]!;
    for (let p = 0, c = 0; p < SMALL.length; p++)
      for (let turn = 0; turn < 8; turn++, c += 4)
        sum += weights[smallAt + p * smallTab + ((digits[SMALL_CELLS[c]!]! * n + digits[SMALL_CELLS[c + 1]!]!) * n + digits[SMALL_CELLS[c + 2]!]!) * n + digits[SMALL_CELLS[c + 3]!]!]!;
    return this.scale[length]! / (1 + Math.exp(-this.rest[length]! - sum * FINE));
  }

  /** The tables' chance for a board whose chain has just got to six tiles, or -1. It is the least that it is worth. */
  private known(b: Uint8Array, length: number): number {
    const table = length === 6 && this.tables.find((table) => table.T === this.goal - 6);
    let best = -1;
    if (!table) return best;
    for (let turn = 0; turn < 8; turn++) {
      let six = b[turned(5, turn)] === 13; // the smallest
      for (let i = 0; i < 5; i++) six &&= b[turned(i, turn)]! > 13;
      if (!six) continue;
      let high = 0, low = 0;
      for (let k = 7; k >= 0; k--) {
        high = (high << 4) | b[turned(k, turn)]!;
        low = (low << 4) | b[turned(k + 8, turn)]!;
      }
      best = Math.max(best, table.chance(high, low));
    }
    return best;
  }
}
