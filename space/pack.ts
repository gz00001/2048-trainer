/**
 * Makes the network small enough for a web page: node space/pack.ts NETWORK FOLDER
 *
 * NETWORK is a file of native/train.c. The page needs one number for each weight, not how it learns, and only the tables
 * for boards up to an 8192: larger tiles are halved before the network sees them (player.ts). Rounding the weights to
 * steps of 8 doesn't change how well it plays: over 1,500 games it makes a 16384 in 72.6% of them, and in 73.7% without
 * rounding, which is within the luck of so many games. That leaves about a tenth of the file.
 *
 * The network is packed in parts, so that the game can start with the first: the three sets of tables, and then one part
 * for each road in the file, to a 16384, a 32768 or a 65536 (road.ts). A part comes in pieces, network-PART-PIECE.bin, and
 * network.json says how many there are of each, for make-page.mjs.
 *
 * What there is of a road:
 *
 *   its goal, the length of the chain at which it begins, and what a gap in the chain costs, in 4 bytes each
 *   for each length from there on the scale, and what the weights that nobody has learned add up to, in 4 bytes each
 *   the weights as in squeeze.ts, less what one that nobody has learned counts as
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOOKUPS, type Part, SETS, SMALL_AT, STEP, TALL, setSize } from "./network.ts";
import { FINE, FIRST, SMALLEST, longest, stageSize } from "./road.ts";
import { reader, squeeze, writePieces } from "./squeeze.ts";

const [path, folder] = process.argv.slice(2);
if (!path || !folder) throw new Error("usage: node space/pack.ts NETWORK FOLDER");

const STAGES = [0, 12, 13, 14, 15];
const BLOCK = 4096;
const CHAINS = 11; // native/chain.h
const ROAD_STEPS = 2048; // a road's weights are whole numbers of 1/2048 in the file

const next = reader(path);
const take = (n: number): Buffer => {
  const bytes = next(n);
  if (!bytes) throw new Error("the network's file is cut short");
  return bytes;
};
/** Goes through the weights that have been learned, up to the end of their list: `each` hears which one, and where its `size` bytes are. */
function weights(size: number, each: (cell: number, data: Buffer, at: number) => void): void {
  for (let block; (block = take(4).readUInt32LE()) !== 0xffffffff; ) {
    const which = Buffer.from(take(BLOCK / 8));
    let n = 0, at = 0;
    for (const byte of which) for (let bits = byte; bits; bits &= bits - 1) n++;
    const data = take(n * size);
    for (let i = 0; i < BLOCK; i++)
      if ((which[i >> 3]! >> (i & 7)) & 1) {
        each(block * BLOCK + i, data, at);
        at += size;
      }
  }
}

mkdirSync(folder, { recursive: true });
const parts: Part[] = [];
const write = (data: Buffer, goal?: number) => void parts.push({ ...writePieces(folder, `network-${parts.length}`, data), goal });

// native/net.h: a header, the tests, since "2048NET3" what large tiles add, the weights, and since "2048NET2" the roads. A
// checksum ends it.
const head = Buffer.from(take(72)), magic = head.toString("latin1", 0, 8);
if (!["2048NET1", "2048NET2", "2048NET3"].includes(magic) || STAGES.some((from, i) => head.readInt32LE(12 + 4 * i) !== from)) throw new Error("that isn't a network this page can use");
if (head.readFloatLE(44) !== 0) throw new Error("this page expects unknown boards to count as 0");
take(head.readInt32LE(36) * 112);
const tall = Buffer.alloc(4 * TALL);
if (magic === "2048NET3") for (let data = Buffer.from(take(8 * TALL)), i = 0; i < TALL; i++) data.copy(tall, 4 * i, 8 * i, 8 * i + 4);
packSets();
for (let roads = magic !== "2048NET1" ? take(4).readUInt32LE() : 0; roads; roads--) packRoad();
take(8);
if (next(1)) throw new Error("there is more in the network's file than there should be");
writeFileSync(join(folder, "network.json"), JSON.stringify(parts) + "\n");

function packSets(): void {
  const sets = SETS.map((_, i) => ({ large: new Int16Array(setSize(i)), small: new Int16Array(SMALL_AT), learned: new Uint8Array(setSize(i) + SMALL_AT) }));
  /** where in the file's order each table starts: all small ones first, then the large ones */
  const starts = [0];
  for (const base of [12, 13, 14, 15, 16]) starts.push(starts[starts.length - 1]! + base ** 6 * 8);
  const largeAt = STAGES.length * SMALL_AT;
  weights(6, (cell, data, at) => {
    const weight = Math.round(data.readFloatLE(at) / STEP);
    if (Math.abs(weight) > 32767) throw new Error("a weight is too large");
    if (cell < largeAt) {
      const set = sets[Math.floor(cell / SMALL_AT)];
      if (!set) return;
      set.small[cell % SMALL_AT] = weight;
      set.learned[set.large.length + (cell % SMALL_AT)] = 1;
    } else {
      let s = 0;
      while (cell - largeAt >= starts[s + 1]!) s++;
      const set = sets[s];
      if (!set) return;
      set.large[cell - largeAt - starts[s]!] = weight;
      set.learned[cell - largeAt - starts[s]!] = 1;
    }
  });
  for (const set of sets) {
    const all = new Int16Array(set.learned.length);
    all.set(set.large);
    all.set(set.small, set.large.length);
    const packed = squeeze(all, set.learned);
    write(set === sets[sets.length - 1] ? Buffer.concat([tall, packed]) : packed);
  }
}

/** Rounds halves to the even side. One weight in eight is a half, and 104 of them rounded up would make every chance too high. */
function nearest(x: number): number {
  const n = Math.round(x);
  return n - x === 0.5 && n % 2 ? n - 1 : n;
}

function packRoad(): void {
  // native/net.h, road_header_t: the scales and what an unlearned weight counts as, for each length of the chain
  const road = Buffer.from(take(16 + 8 * (CHAINS + 1) + 4));
  const goal = road.readInt32LE(0), from = road.readInt32LE(8), last = longest(goal);
  if (goal <= SMALLEST + FIRST || goal > 16 || road.readInt32LE(4) !== FIRST || from < FIRST || from > last) throw new Error("that isn't a road this page can use");
  const starts = [0]; // where each length starts in the file, from FIRST on
  for (let w = FIRST; w <= last; w++) starts.push(starts[starts.length - 1]! + stageSize(goal, w));
  const cells = starts[starts.length - 1]!, skipped = starts[from - FIRST]!;
  if (road.readUInt32LE(12) !== cells) throw new Error("that isn't a road this page can use");

  const about = Buffer.alloc(12 + 8 * (last + 1 - from)), rest = starts.map(() => 0);
  about.writeInt32LE(goal, 0);
  about.writeInt32LE(from, 4);
  road.copy(about, 8, 16 + 8 * (CHAINS + 1));
  for (let w = from; w <= last; w++) {
    // rounded as the player in C does it
    const steps = (rest[w - FIRST] = Math.round(road.readFloatLE(16 + 4 * (CHAINS + 1) + 4 * w) * ROAD_STEPS));
    about.writeFloatLE(road.readFloatLE(16 + 4 * w), 12 + 8 * (w - from));
    about.writeFloatLE((LOOKUPS * steps) / ROAD_STEPS, 16 + 8 * (w - from));
  }
  const all = new Int16Array(cells - skipped);
  let w = 0;
  weights(4, (cell, data, at) => {
    while (cell >= starts[w + 1]!) w++; // they come in order
    if (cell >= skipped) all[cell - skipped] = nearest((data.readInt16LE(at) - rest[w]!) / (ROAD_STEPS * FINE));
  });
  write(Buffer.concat([about, squeeze(all, all)]), goal);
}
