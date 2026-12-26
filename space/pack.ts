/**
 * Makes the network small enough for a web page: node space/pack.ts NETWORK FOLDER
 *
 * The page needs one number for each weight, not how it learns, and only the tables for boards up to an 8192: larger
 * tiles are halved before the network sees them (player.ts). Rounding the weights to steps of 8 doesn't change how well
 * it plays: over 1,500 games it makes a 16384 in 72.6% of them, and in 73.7% without rounding, which is within the luck
 * of so many games. That leaves about a tenth of the file.
 *
 * The three tables are packed one by one (squeeze.ts), so that the game can start with the first.
 */
import { mkdirSync } from "node:fs";
import { PIECES, SETS, SMALL_AT, STEP, setSize } from "./network.ts";
import { reader, squeeze, writePieces } from "./squeeze.ts";

const [path, folder] = process.argv.slice(2);
if (!path || !folder) throw new Error("usage: node space/pack.ts NETWORK FOLDER");

const STAGES = [0, 12, 13, 14, 15];
const BLOCK = 4096;

const next = reader(path);
const take = (n: number): Buffer => {
  const bytes = next(n);
  if (!bytes) throw new Error("the network's file is cut short");
  return bytes;
};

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

mkdirSync(folder, { recursive: true });
sets.forEach((set, s) => {
  const weights = new Int16Array(set.learned.length);
  weights.set(set.large);
  weights.set(set.small, set.large.length);
  writePieces(folder, `network-${s}`, PIECES[s]!, squeeze(weights, set.learned));
});
