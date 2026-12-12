/**
 * Expectimax search on top of the learned afterstate values.
 *
 * depth 1 is the greedy policy the trainer uses (reward + V(afterstate)).
 * Each extra level averages over every possible tile spawn (2 at 90%, 4 at
 * 10%) and takes the best reply. Branches whose probability falls below
 * minProb are cut off and valued by the network directly. A transposition
 * table shares work between move orders that reach the same board.
 *
 * Iterative deepening runs depth 1, 2, 3, ... until the time budget is spent,
 * and returns the move from the deepest search that completed.
 */
import { maxExp, move, packHi, packLo } from "./board.ts";
import { NTupleNet, capped } from "./ntuple.ts";

export interface SearchResult {
  dir: number;
  depth: number;
  nodes: number;
  /** Expected future score for each direction (NaN if illegal), from the deepest finished depth. */
  values: number[];
}

const MAX_DEPTH = 8;

export class Searcher {
  readonly net: NTupleNet;
  private readonly mask: number;
  private ttHi: Int32Array;
  private ttLo: Int32Array;
  private ttDepth: Int8Array;
  private ttVal: Float64Array;
  private afters: Uint8Array[][] = [];
  private kids: Uint8Array[] = [];
  private tmp = new Uint8Array(16);
  private big = false;
  private minProb = 1e-4;
  private nodes = 0;
  private deadline = Infinity;
  private aborted = false;
  private now: () => number;

  constructor(net: NTupleNet, ttBits = 20, now: () => number = () => performance.now()) {
    this.net = net;
    const size = 1 << ttBits;
    this.mask = size - 1;
    this.ttHi = new Int32Array(size);
    this.ttLo = new Int32Array(size);
    this.ttDepth = new Int8Array(size).fill(-1);
    this.ttVal = new Float64Array(size);
    this.now = now;
    for (let d = 0; d <= MAX_DEPTH; d++) {
      this.afters.push([new Uint8Array(16), new Uint8Array(16), new Uint8Array(16), new Uint8Array(16)]);
      this.kids.push(new Uint8Array(16));
    }
  }

  clear(): void {
    this.ttDepth.fill(-1);
  }

  private leaf(after: Uint8Array): number {
    return this.net.value(this.big ? capped(after, this.tmp) : after);
  }

  /** Expected future reward after placing a random tile on `after`, then playing on. */
  private chance(after: Uint8Array, depth: number, prob: number): number {
    if (depth <= 1 || prob < this.minProb) return this.leaf(after);
    if (this.aborted) return 0;
    const hi = packHi(after);
    const lo = packLo(after);
    const slot = (Math.imul(hi ^ Math.imul(lo, 0x9e3779b1), 0x85ebca6b) >>> 0) & this.mask;
    if (this.ttDepth[slot] >= depth && this.ttHi[slot] === hi && this.ttLo[slot] === lo) return this.ttVal[slot];

    if ((++this.nodes & 1023) === 0 && this.now() > this.deadline) {
      this.aborted = true;
      return 0;
    }

    const kid = this.kids[depth];
    let empties = 0;
    for (let i = 0; i < 16; i++) if (after[i] === 0) empties++;
    let sum = 0;
    const p2 = (prob * 0.9) / empties;
    const p4 = (prob * 0.1) / empties;
    for (let i = 0; i < 16; i++) {
      if (after[i] !== 0) continue;
      kid.set(after);
      kid[i] = 1;
      sum += 0.9 * this.best(kid, depth - 1, p2);
      kid[i] = 2;
      sum += 0.1 * this.best(kid, depth - 1, p4);
    }
    const v = sum / empties;
    this.ttHi[slot] = hi;
    this.ttLo[slot] = lo;
    this.ttDepth[slot] = depth;
    this.ttVal[slot] = v;
    return v;
  }

  /** Best reward + future value over the legal moves; 0 if the game is over. */
  private best(board: Uint8Array, depth: number, prob: number): number {
    const afters = this.afters[depth];
    let best = 0;
    let any = false;
    for (let d = 0; d < 4; d++) {
      const r = move(board, d, afters[d]);
      if (r < 0) continue;
      const v = r + this.chance(afters[d], depth, prob);
      if (!any || v > best) {
        best = v;
        any = true;
      }
    }
    return any ? best : 0;
  }

  private root(board: Uint8Array, depth: number, values: number[]): number {
    const afters = this.afters[MAX_DEPTH];
    let bestD = -1;
    let best = -Infinity;
    for (let d = 0; d < 4; d++) {
      const r = move(board, d, afters[d]);
      if (r < 0) {
        values[d] = NaN;
        continue;
      }
      const v = r + this.chance(afters[d], depth, 1);
      values[d] = v;
      if (v > best) {
        best = v;
        bestD = d;
      }
    }
    return bestD;
  }

  /**
   * Pick a move. Searches deeper while time allows, up to maxDepth.
   * Returns dir -1 if no move is legal.
   */
  search(board: Uint8Array, opts: { maxDepth: number; timeMs: number; minProb?: number }): SearchResult {
    this.big = maxExp(board) >= 15;
    this.minProb = opts.minProb ?? 1e-4;
    this.nodes = 0;
    this.aborted = false;
    const start = this.now();
    let result: SearchResult = { dir: -1, depth: 0, nodes: 0, values: [NaN, NaN, NaN, NaN] };
    const maxDepth = Math.min(opts.maxDepth, MAX_DEPTH - 1);
    for (let depth = 1; depth <= maxDepth; depth++) {
      this.deadline = depth === 1 ? Infinity : start + opts.timeMs;
      const values = [NaN, NaN, NaN, NaN];
      const dir = this.root(board, depth, values);
      if (this.aborted) break;
      result = { dir, depth, nodes: this.nodes, values };
      if (dir < 0) break;
      // Stop early if the next depth would very likely overrun the budget.
      const spent = this.now() - start;
      if (spent * 6 > opts.timeMs) break;
    }
    result.nodes = this.nodes;
    return result;
  }
}
