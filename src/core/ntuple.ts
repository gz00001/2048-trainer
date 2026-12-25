/**
 * N-tuple network: the board value is a sum of table lookups. Each base tuple
 * is a list of cells; the tile exponents on those cells (capped at 15) form an
 * index into that tuple's weight table. Every tuple is applied under all 8
 * symmetries of the square and shares one table across them.
 *
 * A multi-stage net (Jaskowski 2018) keeps one full set of tables per game
 * stage, picked by the largest tile on the board. Each value() still reads one
 * set, so a stage costs memory but no extra time per move.
 */

export interface NetSpec {
  /** Stable id stored with checkpoints, so weights are never loaded into the wrong shape. */
  id: string;
  tuples: number[][];
  /**
   * Stage thresholds as tile exponents, ascending. A board whose largest tile
   * is at least stages[i] uses table set i + 1. Missing or empty: one stage.
   */
  stages?: number[];
}

/** Floats in one stage's tables. */
export function stageSize(spec: NetSpec): number {
  return spec.tuples.reduce((s, t) => s + 16 ** t.length, 0);
}

/** Floats in the whole network, every stage. */
export function netSize(spec: NetSpec): number {
  return stageSize(spec) * ((spec.stages?.length ?? 0) + 1);
}

/** The 8 symmetries of a 4x4 grid: optional transpose, then optional row and column flips. */
export function symmetries(cells: number[]): number[][] {
  const out: number[][] = [];
  for (let s = 0; s < 8; s++) {
    out.push(
      cells.map((i) => {
        let r = i >> 2;
        let c = i & 3;
        if (s & 4) [r, c] = [c, r];
        if (s & 1) r = 3 - r;
        if (s & 2) c = 3 - c;
        return r * 4 + c;
      }),
    );
  }
  return out;
}

export class NTupleNet {
  readonly spec: NetSpec;
  /** Number of features (tuples x 8 symmetries). */
  readonly F: number;
  /** Cell indices for every feature, back to back. */
  readonly pos: Uint8Array;
  readonly fLen: Uint8Array;
  readonly fOff: Int32Array;
  /** Table size per base tuple. */
  readonly tableSizes: number[];
  /** Floats per stage, and in total. */
  readonly stageSize: number;
  readonly size: number;
  /** Stage thresholds (tile exponents); empty for a single-stage net. */
  readonly stages: number[];
  /** Shared tuple length, or 0 if lengths differ. */
  readonly uniform: number;
  w: Float32Array;

  constructor(spec: NetSpec, weights?: Float32Array) {
    this.spec = spec;
    const tuples = spec.tuples;
    this.uniform = tuples.every((t) => t.length === tuples[0].length) ? tuples[0].length : 0;
    this.F = tuples.length * 8;
    this.fLen = new Uint8Array(this.F);
    this.fOff = new Int32Array(this.F);
    this.tableSizes = tuples.map((t) => 16 ** t.length);
    const pos: number[] = [];
    let off = 0;
    let f = 0;
    for (let t = 0; t < tuples.length; t++) {
      for (const sym of symmetries(tuples[t])) {
        this.fLen[f] = sym.length;
        this.fOff[f] = off;
        pos.push(...sym);
        f++;
      }
      off += this.tableSizes[t];
    }
    this.pos = Uint8Array.from(pos);
    this.stages = spec.stages ?? [];
    this.stageSize = off;
    this.size = off * (this.stages.length + 1);
    if (weights && weights.length !== this.size) throw new Error(`weights length ${weights.length} != ${this.size}`);
    this.w = weights ?? new Float32Array(this.size);
  }

  /** Which table set a board uses. */
  stage(c: Uint8Array): number {
    const st = this.stages;
    if (st.length === 0) return 0;
    let m = 0;
    for (let i = 0; i < 16; i++) if (c[i] > m) m = c[i];
    let k = 0;
    while (k < st.length && m >= st[k]) k++;
    return k;
  }

  /**
   * Value of a board whose cells are all <= 15. Tuples of one network share a
   * length in practice, so the hot paths are unrolled for 4, 5 and 6 cells.
   */
  value(c: Uint8Array): number {
    const pos = this.pos;
    const fOff = this.fOff;
    const w = this.w;
    const F = this.F;
    const b = this.stages.length ? this.stage(c) * this.stageSize : 0;
    let s = 0;
    switch (this.uniform) {
      case 5:
        for (let f = 0, p = 0; f < F; f++, p += 5) {
          s += w[b + fOff[f] + ((c[pos[p]] << 16) | (c[pos[p + 1]] << 12) | (c[pos[p + 2]] << 8) | (c[pos[p + 3]] << 4) | c[pos[p + 4]])];
        }
        return s;
      case 6:
        for (let f = 0, p = 0; f < F; f++, p += 6) {
          s += w[b + fOff[f] + ((c[pos[p]] << 20) | (c[pos[p + 1]] << 16) | (c[pos[p + 2]] << 12) | (c[pos[p + 3]] << 8) | (c[pos[p + 4]] << 4) | c[pos[p + 5]])];
        }
        return s;
      case 4:
        for (let f = 0, p = 0; f < F; f++, p += 4) {
          s += w[b + fOff[f] + ((c[pos[p]] << 12) | (c[pos[p + 1]] << 8) | (c[pos[p + 2]] << 4) | c[pos[p + 3]])];
        }
        return s;
      default: {
        const fLen = this.fLen;
        for (let f = 0, p = 0; f < F; f++) {
          const len = fLen[f];
          let idx = 0;
          for (let k = 0; k < len; k++) idx = (idx << 4) | c[pos[p + k]];
          p += len;
          s += w[b + fOff[f] + idx];
        }
        return s;
      }
    }
  }

  /** Add delta to every weight that contributes to this board's value. */
  private idx = new Int32Array(0);

  /**
   * One TD step on board c: read its value, then move every feature weight by
   * rate * (target - value). Same result as value() then update(), but each
   * weight's position is worked out once and the second touch hits the cache.
   * Returns the value before the update.
   */
  learn(c: Uint8Array, target: number, rate: number): number {
    const F = this.F;
    if (this.idx.length !== F) this.idx = new Int32Array(F);
    const idx = this.idx;
    const pos = this.pos;
    const fOff = this.fOff;
    const w = this.w;
    const b = this.stages.length ? this.stage(c) * this.stageSize : 0;
    let s = 0;
    if (this.uniform === 5) {
      for (let f = 0, p = 0; f < F; f++, p += 5) {
        const i = b + fOff[f] + ((c[pos[p]] << 16) | (c[pos[p + 1]] << 12) | (c[pos[p + 2]] << 8) | (c[pos[p + 3]] << 4) | c[pos[p + 4]]);
        idx[f] = i;
        s += w[i];
      }
    } else if (this.uniform === 6) {
      for (let f = 0, p = 0; f < F; f++, p += 6) {
        const i = b + fOff[f] + ((c[pos[p]] << 20) | (c[pos[p + 1]] << 16) | (c[pos[p + 2]] << 12) | (c[pos[p + 3]] << 8) | (c[pos[p + 4]] << 4) | c[pos[p + 5]]);
        idx[f] = i;
        s += w[i];
      }
    } else {
      const fLen = this.fLen;
      for (let f = 0, p = 0; f < F; f++) {
        const len = fLen[f];
        let k = 0;
        for (let j = 0; j < len; j++) k = (k << 4) | c[pos[p + j]];
        p += len;
        const i = b + fOff[f] + k;
        idx[f] = i;
        s += w[i];
      }
    }
    const step = rate * (target - s);
    for (let f = 0; f < F; f++) w[idx[f]] += step;
    return s;
  }

  update(c: Uint8Array, delta: number): void {
    const pos = this.pos;
    const fOff = this.fOff;
    const w = this.w;
    const F = this.F;
    const b = this.stages.length ? this.stage(c) * this.stageSize : 0;
    switch (this.uniform) {
      case 5:
        for (let f = 0, p = 0; f < F; f++, p += 5) {
          w[b + fOff[f] + ((c[pos[p]] << 16) | (c[pos[p + 1]] << 12) | (c[pos[p + 2]] << 8) | (c[pos[p + 3]] << 4) | c[pos[p + 4]])] += delta;
        }
        return;
      case 6:
        for (let f = 0, p = 0; f < F; f++, p += 6) {
          w[b + fOff[f] + ((c[pos[p]] << 20) | (c[pos[p + 1]] << 16) | (c[pos[p + 2]] << 12) | (c[pos[p + 3]] << 8) | (c[pos[p + 4]] << 4) | c[pos[p + 5]])] += delta;
        }
        return;
      case 4:
        for (let f = 0, p = 0; f < F; f++, p += 4) {
          w[b + fOff[f] + ((c[pos[p]] << 12) | (c[pos[p + 1]] << 8) | (c[pos[p + 2]] << 4) | c[pos[p + 3]])] += delta;
        }
        return;
      default: {
        const fLen = this.fLen;
        for (let f = 0, p = 0; f < F; f++) {
          const len = fLen[f];
          let idx = 0;
          for (let k = 0; k < len; k++) idx = (idx << 4) | c[pos[p + k]];
          p += len;
          w[b + fOff[f] + idx] += delta;
        }
      }
    }
  }
}

/** Copy of a board with every cell capped at 15, for boards that hold a 65536 or more. */
export function capped(c: Uint8Array, out: Uint8Array): Uint8Array {
  for (let i = 0; i < 16; i++) out[i] = c[i] > 15 ? 15 : c[i];
  return out;
}

// Cell numbering:
//   0  1  2  3
//   4  5  6  7
//   8  9 10 11
//  12 13 14 15

/** Candidate networks. Sizes are for Float32 weights. */
export const NETS: Record<string, NetSpec> = {
  // 5 x 4-tuples: lines and squares. 1.3 MB. Learns fast, plateaus early.
  n4x5: {
    id: "n4x5",
    tuples: [
      [0, 1, 2, 3],
      [4, 5, 6, 7],
      [0, 1, 4, 5],
      [1, 2, 5, 6],
      [5, 6, 9, 10],
    ],
  },
  // n5x8 with a second table set for boards holding a 4096 or bigger. 67 MB.
  n5x8s2: {
    id: "n5x8s2",
    tuples: [
      [0, 1, 2, 3, 4],
      [4, 5, 6, 7, 8],
      [0, 1, 2, 4, 5],
      [4, 5, 6, 8, 9],
      [1, 2, 5, 6, 9],
      [0, 4, 5, 6, 7],
      [0, 1, 5, 6, 7],
      [1, 2, 3, 5, 6],
    ],
    stages: [12],
  },
  // n5x8s2 with one touching cell added to the end of every pattern. 1.07 GB:
  // trained by scripts/train-big.ts, far too big for a Worker. See scripts/grow.ts.
  n6x8s2: {
    id: "n6x8s2",
    tuples: [
      [0, 1, 2, 3, 4, 5],
      [4, 5, 6, 7, 8, 9],
      [0, 1, 2, 4, 5, 6],
      [4, 5, 6, 8, 9, 10],
      [1, 2, 5, 6, 9, 0],
      [0, 4, 5, 6, 7, 1],
      [0, 1, 5, 6, 7, 10],
      [1, 2, 3, 5, 6, 9],
    ],
    stages: [12],
  },
  // 8 x 5-tuples. 33.5 MB.
  n5x8: {
    id: "n5x8",
    tuples: [
      [0, 1, 2, 3, 4],
      [4, 5, 6, 7, 8],
      [0, 1, 2, 4, 5],
      [4, 5, 6, 8, 9],
      [1, 2, 5, 6, 9],
      [0, 4, 5, 6, 7],
      [0, 1, 5, 6, 7],
      [1, 2, 3, 5, 6],
    ],
  },
  // 12 x 5-tuples. 50 MB.
  n5x12: {
    id: "n5x12",
    tuples: [
      [0, 1, 2, 3, 4],
      [4, 5, 6, 7, 8],
      [0, 1, 2, 4, 5],
      [4, 5, 6, 8, 9],
      [1, 2, 5, 6, 9],
      [0, 4, 5, 6, 7],
      [0, 1, 5, 6, 7],
      [1, 2, 3, 5, 6],
      [0, 1, 2, 3, 5],
      [4, 5, 6, 7, 9],
      [0, 1, 4, 8, 9],
      [1, 5, 6, 9, 10],
    ],
  },
  // Yeh et al. 4 x 6-tuples. 268 MB: too big for a Worker, kept for local comparison.
  n6x4: {
    id: "n6x4",
    tuples: [
      [0, 1, 2, 3, 4, 5],
      [4, 5, 6, 7, 8, 9],
      [0, 1, 2, 4, 5, 6],
      [4, 5, 6, 8, 9, 10],
    ],
  },
};
