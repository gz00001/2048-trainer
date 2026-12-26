/** What pack.ts and pack-road.ts have in common: weights in few bytes, for unpack() in network.ts. */
import { closeSync, openSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

/**
 *   how many bytes the first part has, and how many weights there are, in 4 bytes each
 *   how many weights nobody has learned yet, how many have been learned, and so on in turn, 7 bits to a byte
 *   each learned weight in a byte, or -128 for one that doesn't fit
 *   those that don't fit, in 2 bytes each
 */
export function squeeze(weights: Int16Array, learned: Uint8Array): Buffer {
  const runs: number[] = [], codes = Buffer.alloc(weights.length), wide: number[] = [];
  let n = 0;
  const run = (length: number) => {
    for (; length > 127; length = Math.floor(length / 128)) runs.push((length % 128) | 128);
    runs.push(length);
  };
  for (let i = 0; i < weights.length; ) {
    let from = i;
    while (i < weights.length && !learned[i]) i++;
    run(i - from);
    for (from = i; i < weights.length && learned[i]; i++) {
      if (Math.abs(weights[i]!) < 128) codes.writeInt8(weights[i]!, n++);
      else codes.writeInt8(-128, n++), wide.push(weights[i]!);
    }
    run(i - from);
  }
  const sizes = Buffer.alloc(8);
  sizes.writeUInt32LE(runs.length, 0);
  sizes.writeUInt32LE(n, 4);
  return Buffer.concat([sizes, Buffer.from(runs), codes.subarray(0, n), Buffer.from(Int16Array.from(wide).buffer)]);
}

/** Zips it and writes it in pieces, NAME-0.bin and so on: less than 10 MB each is easier to upload. */
export function writePieces(folder: string, name: string, pieces: number, data: Buffer): void {
  const packed = gzipSync(data, { level: 9 }), size = Math.ceil(packed.length / pieces);
  for (let i = 0; i < pieces; i++) writeFileSync(join(folder, `${name}-${i}.bin`), packed.subarray(i * size, (i + 1) * size));
  console.log(`${name}: ${pieces} pieces of ${(size / 1e6).toFixed(1)} MB`);
}

/** Reads a file from front to back: `take(n)` gives the next n bytes, or null at its end. */
export function reader(path: string): (n: number) => Buffer | null {
  const file = openSync(path, "r"), buffer = Buffer.alloc(16 << 20);
  let at = 0, end = 0;
  return (n) => {
    if (end - at < n) {
      buffer.copy(buffer, 0, at, end);
      end -= at;
      at = 0;
      for (let got = 1; got && end < buffer.length; end += got) got = readSync(file, buffer, end, buffer.length - end, null);
      if (!end) return closeSync(file), null;
      if (end < n) throw new Error("the network's file is cut short");
    }
    at += n;
    return buffer.subarray(at - n, at);
  };
}
