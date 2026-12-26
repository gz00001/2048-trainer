/**
 * Makes the network for the road to a 32768 (native/chain.c) small enough for a web page:
 * node space/pack-road.ts ROAD FOLDER
 *
 * The page needs one number for each weight, and only the tables from the chain length on at which road.ts uses it.
 *
 *   the scale of each chain length and what a gap in the chain costs, in 4 bytes each
 *   the weights, as in squeeze.ts
 */
import { mkdirSync } from "node:fs";
import { FINE, FROM, GOAL, LONGEST, ROAD_PIECES, roadSize } from "./road.ts";
import { reader, squeeze, writePieces } from "./squeeze.ts";

const [path, folder] = process.argv.slice(2);
if (!path || !folder) throw new Error("usage: node space/pack-road.ts ROAD FOLDER");

const BLOCK = 4096, CHAINS = 11;
const starts = [0, 0]; // where each chain length starts
for (let w = 1; w <= LONGEST; w++) starts.push(starts[w]! + roadSize(w));
const cells = starts[LONGEST + 1]!, first = starts[FROM]!;

// native/chain.h: a header, the scales, then every block that has learned something
const take = reader(path), head = Buffer.from(take(16 + 4 * (CHAINS + 2)) ?? []);
if (head.readUInt32LE(0) !== 0x32414f52 || head.readUInt32LE(4) !== GOAL || head.readUInt32LE(8) !== cells || head.readUInt32LE(12) > FROM) throw new Error("that isn't a network this page can use");
const weights = new Int16Array(cells - first), learned = new Uint8Array(cells - first);
for (let block; (block = take(4)?.readUInt32LE()) !== undefined; ) {
  const at = block * BLOCK, n = Math.min(BLOCK, cells - at), data = take(8 * n)!;
  for (let i = Math.max(first - at, 0); i < n; i++) {
    const weight = Math.round(data.readFloatLE(8 * i) / FINE);
    if (Math.abs(weight) > 32767) throw new Error("a weight is too large");
    if (weight) (weights[at + i - first] = weight), (learned[at + i - first] = 1);
  }
}
const scales = Buffer.alloc(4 * (LONGEST + 2));
for (let w = 0; w <= LONGEST; w++) scales.writeFloatLE(head.readFloatLE(16 + 4 * w), 4 * w);
scales.writeFloatLE(head.readFloatLE(16 + 4 * (CHAINS + 1)), 4 * (LONGEST + 1));

mkdirSync(folder, { recursive: true });
writePieces(folder, "road", ROAD_PIECES, Buffer.concat([scales, squeeze(weights, learned)]));
