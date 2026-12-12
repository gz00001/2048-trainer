/**
 * 2048 board engine.
 *
 * A board is a Uint8Array(16) of tile exponents in row-major order: 0 is an
 * empty cell, 1 is a 2, 2 is a 4, ... 11 is 2048, 17 would be 131072.
 *
 * Moves use precomputed tables over 16-bit "lines" (four 4-bit cells, the
 * first cell sitting at the edge the tiles slide toward). Lines holding a
 * 32768 or bigger fall back to a plain slide, since their merges no longer
 * fit in four bits. That only happens in the very late game.
 */
import type { Rng } from "./rng.ts";

export const UP = 0;
export const RIGHT = 1;
export const DOWN = 2;
export const LEFT = 3;
export const DIR_NAMES = ["up", "right", "down", "left"] as const;

/** LINE[(d * 4 + line) * 4 + k] = cell index of the k-th cell of a line, k = 0 at the leading edge. */
const LINE = new Uint8Array(64);
for (let l = 0; l < 4; l++) {
  for (let k = 0; k < 4; k++) {
    LINE[(UP * 4 + l) * 4 + k] = k * 4 + l;
    LINE[(RIGHT * 4 + l) * 4 + k] = l * 4 + (3 - k);
    LINE[(DOWN * 4 + l) * 4 + k] = (3 - k) * 4 + l;
    LINE[(LEFT * 4 + l) * 4 + k] = l * 4 + k;
  }
}

const SLIDE = new Uint16Array(65536);
const SLIDE_REWARD = new Int32Array(65536);

/** Slide one line of four exponents toward index 0, merging equal pairs once. */
function slideLine(a: number[], out: number[]): number {
  let reward = 0;
  let w = 0;
  let pending = 0;
  for (let k = 0; k < 4; k++) {
    const v = a[k];
    if (v === 0) continue;
    if (pending === v) {
      out[w++] = v + 1;
      reward += 2 ** (v + 1);
      pending = 0;
    } else {
      if (pending !== 0) out[w++] = pending;
      pending = v;
    }
  }
  if (pending !== 0) out[w++] = pending;
  while (w < 4) out[w++] = 0;
  return reward;
}

{
  const a = [0, 0, 0, 0];
  const o = [0, 0, 0, 0];
  for (let v = 0; v < 65536; v++) {
    a[0] = v & 15;
    a[1] = (v >> 4) & 15;
    a[2] = (v >> 8) & 15;
    a[3] = (v >> 12) & 15;
    const r = slideLine(a, o);
    // Entries whose merge would make a 16 are never read: lines holding a 15
    // take the slow path in move().
    SLIDE[v] = (o[0] & 15) | ((o[1] & 15) << 4) | ((o[2] & 15) << 8) | ((o[3] & 15) << 12);
    SLIDE_REWARD[v] = r;
  }
}

const slowIn = [0, 0, 0, 0];
const slowOut = [0, 0, 0, 0];

/**
 * Apply move d to src, writing the result (before any spawn) into dst.
 * Returns the merge reward, or -1 if the move changes nothing (illegal).
 * src and dst may not be the same array.
 */
export function move(src: Uint8Array, d: number, dst: Uint8Array): number {
  let changed = false;
  let reward = 0;
  const base = d << 4;
  for (let l = 0; l < 4; l++) {
    const o = base + (l << 2);
    const i0 = LINE[o];
    const i1 = LINE[o + 1];
    const i2 = LINE[o + 2];
    const i3 = LINE[o + 3];
    const a0 = src[i0];
    const a1 = src[i1];
    const a2 = src[i2];
    const a3 = src[i3];
    if (((a0 + 1) | (a1 + 1) | (a2 + 1) | (a3 + 1)) & 16) {
      slowIn[0] = a0;
      slowIn[1] = a1;
      slowIn[2] = a2;
      slowIn[3] = a3;
      reward += slideLine(slowIn, slowOut);
      if (slowOut[0] !== a0 || slowOut[1] !== a1 || slowOut[2] !== a2 || slowOut[3] !== a3) changed = true;
      dst[i0] = slowOut[0];
      dst[i1] = slowOut[1];
      dst[i2] = slowOut[2];
      dst[i3] = slowOut[3];
    } else {
      const v = a0 | (a1 << 4) | (a2 << 8) | (a3 << 12);
      const nv = SLIDE[v];
      if (nv !== v) {
        changed = true;
        reward += SLIDE_REWARD[v];
      }
      dst[i0] = nv & 15;
      dst[i1] = (nv >> 4) & 15;
      dst[i2] = (nv >> 8) & 15;
      dst[i3] = nv >> 12;
    }
  }
  return changed ? reward : -1;
}

/** Number of empty cells. */
export function countEmpty(c: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < 16; i++) if (c[i] === 0) n++;
  return n;
}

/** Place a random tile (2 with 90%, 4 with 10%) on an empty cell. Returns false if the board is full. */
export function spawn(c: Uint8Array, rng: Rng): boolean {
  const empty = countEmpty(c);
  if (empty === 0) return false;
  let pick = rng.int(empty);
  const value = rng.next() < 429496730 ? 2 : 1; // 10% chance of a 4
  for (let i = 0; i < 16; i++) {
    if (c[i] === 0) {
      if (pick === 0) {
        c[i] = value;
        return true;
      }
      pick--;
    }
  }
  return false;
}

const probe = new Uint8Array(16);
/** True if any move is legal. */
export function canMove(c: Uint8Array): boolean {
  for (let d = 0; d < 4; d++) if (move(c, d, probe) >= 0) return true;
  return false;
}

export function maxExp(c: Uint8Array): number {
  let m = 0;
  for (let i = 0; i < 16; i++) if (c[i] > m) m = c[i];
  return m;
}

export function newGame(c: Uint8Array, rng: Rng): void {
  c.fill(0);
  spawn(c, rng);
  spawn(c, rng);
}

/** Pack a board into two int32s (cells capped at 15). */
export function packHi(c: Uint8Array): number {
  let h = 0;
  for (let i = 0; i < 8; i++) h = (h << 4) | (c[i] > 15 ? 15 : c[i]);
  return h | 0;
}
export function packLo(c: Uint8Array): number {
  let h = 0;
  for (let i = 8; i < 16; i++) h = (h << 4) | (c[i] > 15 ? 15 : c[i]);
  return h | 0;
}
export function unpack(hi: number, lo: number, c: Uint8Array): void {
  for (let i = 7; i >= 0; i--) {
    c[i] = hi & 15;
    hi >>>= 4;
  }
  for (let i = 15; i >= 8; i--) {
    c[i] = lo & 15;
    lo >>>= 4;
  }
}

/** Tile value (2, 4, ...) for an exponent. */
export function tileValue(e: number): number {
  return e === 0 ? 0 : 2 ** e;
}
