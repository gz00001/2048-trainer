/**
 * Weight chunks for storage and download.
 *
 * Weights are stored in chunks of CHUNK_FLOATS floats (1 MB raw), each one SQL
 * row (Durable Object rows top out at 2 MB). Most table entries are never
 * visited and keep their initial value, so a chunk is stored as runs: pairs of
 * (skip, literal) counts, where skipped floats equal the fill value. A chunk
 * that would not shrink is stored raw.
 *
 * Layout, all 32-bit little-endian words:
 *   [0] magic 0x31574b43   [1] mode (0 raw, 1 runs)   [2] float count   [3] fill (f32 bits)
 *   raw:  floats...
 *   runs: [4] pair count, then (skip, literal) pairs, then the literal floats
 */
export const CHUNK_FLOATS = 1 << 18;
const MAGIC = 0x31574b43;

export function chunkCount(totalFloats: number): number {
  return Math.ceil(totalFloats / CHUNK_FLOATS);
}

export function encodeChunk(w: Float32Array, chunk: number, fill: number): Uint8Array {
  const start = chunk * CHUNK_FLOATS;
  const n = Math.min(CHUNK_FLOATS, w.length - start);
  const bits = new Uint32Array(w.buffer, w.byteOffset + start * 4, n);
  const fillBits = new Uint32Array(new Float32Array([fill]).buffer)[0];

  // Pass 1: count pairs and literals.
  let pairs = 0;
  let literals = 0;
  let i = 0;
  while (i < n) {
    while (i < n && bits[i] === fillBits) i++;
    if (i >= n) {
      pairs++;
      break;
    }
    const litStart = i;
    while (i < n && bits[i] !== fillBits) i++;
    literals += i - litStart;
    pairs++;
  }

  const runWords = 5 + pairs * 2 + literals;
  if (runWords >= 4 + n) {
    const out = new Uint32Array(4 + n);
    out[0] = MAGIC;
    out[1] = 0;
    out[2] = n;
    out[3] = fillBits;
    out.set(bits, 4);
    return new Uint8Array(out.buffer);
  }

  const out = new Uint32Array(runWords);
  out[0] = MAGIC;
  out[1] = 1;
  out[2] = n;
  out[3] = fillBits;
  out[4] = pairs;
  let pw = 5;
  let lw = 5 + pairs * 2;
  i = 0;
  while (i < n) {
    const skipStart = i;
    while (i < n && bits[i] === fillBits) i++;
    const litStart = i;
    while (i < n && bits[i] !== fillBits) i++;
    out[pw++] = litStart - skipStart;
    out[pw++] = i - litStart;
    out.set(bits.subarray(litStart, i), lw);
    lw += i - litStart;
  }
  return new Uint8Array(out.buffer);
}

/** Decode a chunk into w at its position. Returns the float count. */
export function decodeChunk(bytes: Uint8Array | ArrayBuffer, w: Float32Array, chunk: number): number {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // Copy to an aligned buffer if needed.
  const aligned = u8.byteOffset % 4 === 0 ? u8 : u8.slice();
  const words = new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 2);
  if (words[0] !== MAGIC) throw new Error("bad weight chunk");
  const mode = words[1];
  const n = words[2];
  const start = chunk * CHUNK_FLOATS;
  const bits = new Uint32Array(w.buffer, w.byteOffset + start * 4, n);
  if (mode === 0) {
    bits.set(words.subarray(4, 4 + n));
    return n;
  }
  const fillBits = words[3];
  const pairs = words[4];
  let lw = 5 + pairs * 2;
  let i = 0;
  for (let p = 0; p < pairs; p++) {
    const skip = words[5 + p * 2];
    const lit = words[6 + p * 2];
    bits.fill(fillBits, i, i + skip);
    i += skip;
    bits.set(words.subarray(lw, lw + lit), i);
    lw += lit;
    i += lit;
  }
  if (i < n) bits.fill(fillBits, i, n);
  return n;
}
