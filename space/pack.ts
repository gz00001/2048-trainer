/**
 * Makes the network small enough for a web page: node space/pack.ts NETWORK FOLDER
 *
 * The page needs one number for each weight, not how it learns, and only the tables for boards up to an 8192: larger
 * tiles are halved before the network sees them (player.ts). Rounding the weights to steps of 8 doesn't change how well
 * it plays: over 1,500 games it makes a 16384 in 72.6% of them, and in 73.7% without rounding, which is within the luck
 * of so many games. That leaves about a tenth of the file.
 *
 * The three tables are packed one by one, so that the game can start with the first, and cut into pieces of less than
 * 10 MB, which is easier to upload. network.ts reads them:
 *
 *   how many bytes the first part has, and how many weights there are, in 4 bytes each
 *   how many weights nobody has learned yet, how many have been learned, and so on in turn, 7 bits to a byte
 *   each learned weight in a byte, or -128 for one that doesn't fit
 *   those that don't fit, in 2 bytes each
 */
import { closeSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { PIECES, SETS, SMALL_AT, STEP, setSize } from "./network.ts";

const [path, folder] = process.argv.slice(2);
if (!path || !folder) throw new Error("usage: node space/pack.ts NETWORK FOLDER");

const STAGES = [0, 12, 13, 14, 15];
const BLOCK = 4096;

/** Reads a file from front to back. */
const file = openSync(path, "r");
const buffer = Buffer.alloc(16 << 20);
let at = 0, end = 0;
function take(n: number): Buffer {
  if (end - at < n) {
    buffer.copy(buffer, 0, at, end);
    end -= at;
    at = 0;
    for (let got = 1; got && end < buffer.length; end += got) got = readSync(file, buffer, end, buffer.length - end, null);
    if (end < n) throw new Error("the network's file is cut short");
  }
  at += n;
  return buffer.subarray(at - n, at);
}

// native/net.h: a header, the tests, then every block that has learned something
const head = take(72);
if (head.readBigUInt64LE(0) !== 0x3154454e38343032n || STAGES.some((from, i) => head.readInt32LE(12 + 4 * i) !== from)) throw new Error("that isn't a network this page can use");
if (head.readFloatLE(44) !== 0) throw new Error("this page expects unknown boards to count as 0");
take(head.readInt32LE(36) * 112);

const sets = SETS.map((_, i) => ({ large: new Int16Array(setSize(i)), small: new Int16Array(SMALL_AT), learned: new Uint8Array(setSize(i) + SMALL_AT) }));
/** where in the file's order each table starts: all small ones first, then the large ones */
const starts = [0];
for (const base of [12, 13, 14, 15, 16]) starts.push(starts[starts.length - 1]! + base ** 6 * 8);
const largeAt = STAGES.length * SMALL_AT;
for (;;) {
  const block = take(4).readUInt32LE();
  if (block === 0xffffffff) break;
  const which = Buffer.from(take(BLOCK / 8));
  for (let i = 0; i < BLOCK; i++) {
    if (!((which[i >> 3]! >> (i & 7)) & 1)) continue;
    const weight = Math.round(take(6).readFloatLE() / STEP);
    if (Math.abs(weight) > 32767) throw new Error("a weight is too large");
    const cell = block * BLOCK + i;
    if (cell < largeAt) {
      const set = sets[Math.floor(cell / SMALL_AT)];
      if (!set) continue;
      set.small[cell % SMALL_AT] = weight;
      set.learned[set.large.length + (cell % SMALL_AT)] = 1;
    } else {
      let s = 0;
      while (cell - largeAt >= starts[s + 1]!) s++;
      const set = sets[s];
      if (!set) continue;
      set.large[cell - largeAt - starts[s]!] = weight;
      set.learned[cell - largeAt - starts[s]!] = 1;
    }
  }
}
closeSync(file);

mkdirSync(folder, { recursive: true });
sets.forEach((set, s) => {
  const runs: number[] = [], codes = Buffer.alloc(set.learned.length), wide: number[] = [];
  let n = 0;
  const run = (length: number) => {
    for (; length > 127; length = Math.floor(length / 128)) runs.push((length % 128) | 128);
    runs.push(length);
  };
  for (let i = 0; i < set.learned.length; ) {
    let from = i;
    while (i < set.learned.length && !set.learned[i]) i++;
    run(i - from);
    for (from = i; i < set.learned.length && set.learned[i]; i++) {
      const weight = i < set.large.length ? set.large[i]! : set.small[i - set.large.length]!;
      if (Math.abs(weight) < 128) codes.writeInt8(weight, n++);
      else codes.writeInt8(-128, n++), wide.push(weight);
    }
    run(i - from);
  }
  const sizes = Buffer.alloc(8);
  sizes.writeUInt32LE(runs.length, 0);
  sizes.writeUInt32LE(n, 4);
  const packed = gzipSync(Buffer.concat([sizes, Buffer.from(runs), codes.subarray(0, n), Buffer.from(Int16Array.from(wide).buffer)]), { level: 9 });
  const size = Math.ceil(packed.length / PIECES[s]!);
  for (let i = 0; i < PIECES[s]!; i++) writeFileSync(join(folder, `network-${s}-${i}.bin`), packed.subarray(i * size, (i + 1) * size));
  console.log(`network-${s}: ${n} weights, ${PIECES[s]} pieces of ${(size / 1e6).toFixed(1)} MB`);
});
