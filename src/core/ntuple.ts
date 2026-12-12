/**
 * N-tuple network: the board value is a sum of table lookups. Each base tuple
 * is a list of cells; the tile exponents on those cells (capped at 15) form an
 * index into that tuple's weight table. Every tuple is applied under all 8
 * symmetries of the square and shares one table across them.
 */

export interface NetSpec {
  /** Stable id stored with checkpoints, so weights are never loaded into the wrong shape. */
  id: string;
  tuples: number[][];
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
  readonly size: number;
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
    this.size = off;
    if (weights && weights.length !== off) throw new Error(`weights length ${weights.length} != ${off}`);
    this.w = weights ?? new Float32Array(off);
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
    let s = 0;
    switch (this.uniform) {
      case 5:
        for (let f = 0, p = 0; f < F; f++, p += 5) {
          s += w[fOff[f] + ((c[pos[p]] << 16) | (c[pos[p + 1]] << 12) | (c[pos[p + 2]] << 8) | (c[pos[p + 3]] << 4) | c[pos[p + 4]])];
        }
        return s;
      case 6:
        for (let f = 0, p = 0; f < F; f++, p += 6) {
          s += w[fOff[f] + ((c[pos[p]] << 20) | (c[pos[p + 1]] << 16) | (c[pos[p + 2]] << 12) | (c[pos[p + 3]] << 8) | (c[pos[p + 4]] << 4) | c[pos[p + 5]])];
        }
        return s;
      case 4:
        for (let f = 0, p = 0; f < F; f++, p += 4) {
          s += w[fOff[f] + ((c[pos[p]] << 12) | (c[pos[p + 1]] << 8) | (c[pos[p + 2]] << 4) | c[pos[p + 3]])];
        }
        return s;
      default: {
        const fLen = this.fLen;
        for (let f = 0, p = 0; f < F; f++) {
          const len = fLen[f];
          let idx = 0;
          for (let k = 0; k < len; k++) idx = (idx << 4) | c[pos[p + k]];
          p += len;
          s += w[fOff[f] + idx];
        }
        return s;
      }
    }
  }

  /** Add delta to every weight that contributes to this board's value. */
  update(c: Uint8Array, delta: number): void {
    const pos = this.pos;
    const fOff = this.fOff;
    const w = this.w;
    const F = this.F;
    switch (this.uniform) {
      case 5:
        for (let f = 0, p = 0; f < F; f++, p += 5) {
          w[fOff[f] + ((c[pos[p]] << 16) | (c[pos[p + 1]] << 12) | (c[pos[p + 2]] << 8) | (c[pos[p + 3]] << 4) | c[pos[p + 4]])] += delta;
        }
        return;
      case 6:
        for (let f = 0, p = 0; f < F; f++, p += 6) {
          w[fOff[f] + ((c[pos[p]] << 20) | (c[pos[p + 1]] << 16) | (c[pos[p + 2]] << 12) | (c[pos[p + 3]] << 8) | (c[pos[p + 4]] << 4) | c[pos[p + 5]])] += delta;
        }
        return;
      case 4:
        for (let f = 0, p = 0; f < F; f++, p += 4) {
          w[fOff[f] + ((c[pos[p]] << 12) | (c[pos[p + 1]] << 8) | (c[pos[p + 2]] << 4) | c[pos[p + 3]])] += delta;
        }
        return;
      default: {
        const fLen = this.fLen;
        for (let f = 0, p = 0; f < F; f++) {
          const len = fLen[f];
          let idx = 0;
          for (let k = 0; k < len; k++) idx = (idx << 4) | c[pos[p + k]];
          p += len;
          w[fOff[f] + idx] += delta;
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
