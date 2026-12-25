/**
 * Growing a network: every pattern gets one more cell at its end, and starts
 * as an exact copy of the smaller network's play. A table index is the cells
 * as hex digits, so entry i of the bigger tables extends entry i >> 4 of the
 * smaller ones, across all patterns and stages.
 *
 * Packed weights hold only what training changed since that start: each
 * weight's bits are XORed with the bits it started from, untouched stretches
 * are skipped, and the rest is compressed. Unpacking is exact.
 *
 * Needs Node (zlib with zstd), so it lives here and not in src/core.
 */
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { CHUNK_FLOATS, chunkCount, decodeChunk, encodeChunk } from "../src/core/codec.ts";

/** `w`: where to put the result, all zeros. */
export function grow(small: Float32Array, size: number, w: Float32Array = new Float32Array(size)): Float32Array {
  if (size !== small.length * 16) throw new Error("the bigger network must add one cell to every pattern");
  for (let i = 0; i < small.length; i++) if (small[i] !== 0) w.fill(small[i], i * 16, i * 16 + 16);
  return w;
}

const breathe = () => new Promise<void>((r) => setImmediate(r));

export async function packGrown(w: Float32Array, small: Float32Array): Promise<Uint8Array[]> {
  const bits = new Uint32Array(w.buffer, w.byteOffset, w.length);
  const from = new Uint32Array(small.buffer, small.byteOffset, small.length);
  const parts: Uint8Array[] = [];
  for (let c = 0; c < chunkCount(w.length); c++) {
    const start = c * CHUNK_FLOATS;
    const n = Math.min(CHUNK_FLOATS, w.length - start);
    const diff = new Uint32Array(n);
    for (let i = 0; i < n; i++) diff[i] = bits[start + i] ^ from[(start + i) >> 4];
    parts.push(zstdCompressSync(encodeChunk(new Float32Array(diff.buffer), 0, 0), { params: { [constants.ZSTD_c_compressionLevel]: 1 } }));
    if (c % 16 === 15) await breathe();
  }
  return parts;
}

export function unpackGrown(parts: Uint8Array[], small: Float32Array, size: number, into?: Float32Array): Float32Array {
  if (parts.length !== chunkCount(size)) throw new Error("wrong number of weight chunks");
  const w = grow(small, size, into);
  const bits = new Uint32Array(w.buffer, w.byteOffset, w.length);
  const tmp = new Float32Array(CHUNK_FLOATS);
  const diff = new Uint32Array(tmp.buffer);
  parts.forEach((p, c) => {
    const n = decodeChunk(zstdDecompressSync(p), tmp, 0);
    const start = c * CHUNK_FLOATS;
    for (let i = 0; i < n; i++) bits[start + i] ^= diff[i];
  });
  return w;
}
