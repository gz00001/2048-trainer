import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHUNK_FLOATS } from "../src/core/codec.ts";
import { grow, packGrown, unpackGrown } from "../scripts/grow.ts";
import { NETS, NTupleNet, netSize, symmetries, type NetSpec } from "../src/core/ntuple.ts";
import { Rng } from "../src/core/rng.ts";
import { readParts, writeParts } from "../scripts/parts.ts";

const small: NetSpec = { id: "s", tuples: [[0, 1, 2, 3], [0, 1, 4, 5], [1, 2, 5, 6]], stages: [8] };
const large: NetSpec = { id: "l", tuples: [[0, 1, 2, 3, 4], [0, 1, 4, 5, 8], [1, 2, 5, 6, 9]], stages: [8] };

function randomNet(spec: NetSpec, rng: Rng): NTupleNet {
  const net = new NTupleNet(spec);
  for (let i = 0; i < net.w.length; i++) net.w[i] = rng.float() * 200 - 50;
  return net;
}
const board = (rng: Rng, top: number) => Uint8Array.from({ length: 16 }, () => rng.int(top + 1));

test("each n6x8s2 pattern is an n5x8s2 pattern plus one touching cell, and no two are the same shape", () => {
  const a = NETS.n5x8s2;
  const b = NETS.n6x8s2;
  assert.deepEqual(b.stages, a.stages);
  assert.equal(netSize(b), netSize(a) * 16);
  const shapes = new Set<string>();
  b.tuples.forEach((t, i) => {
    assert.deepEqual(t.slice(0, 5), a.tuples[i]);
    const x = t[5];
    assert.ok(!a.tuples[i].includes(x));
    assert.ok(a.tuples[i].some((c) => Math.abs((c >> 2) - (x >> 2)) + Math.abs((c & 3) - (x & 3)) === 1));
    shapes.add(symmetries(t).map((s) => s.sort((p, q) => p - q).join()).sort()[0]);
  });
  assert.equal(shapes.size, b.tuples.length);
});

test("a grown network values every board exactly like the one it came from", () => {
  const rng = new Rng(5);
  const s = randomNet(small, rng);
  const l = new NTupleNet(large, grow(s.w, netSize(large)));
  for (let i = 0; i < 2000; i++) {
    const b = board(rng, i % 2 ? 7 : 15);
    assert.equal(l.value(b), s.value(b));
  }
});

test("learning on six-cell patterns matches value() then update()", () => {
  const spec: NetSpec = { id: "six", tuples: [[0, 1, 2, 3, 4, 5]] };
  const a = new NTupleNet(spec);
  const b = new NTupleNet(spec);
  const rng = new Rng(9);
  for (let i = 0; i < 300; i++) {
    const c = board(rng, 2);
    const before = b.value(c);
    b.update(c, 0.01 * (500 - before));
    assert.equal(a.learn(c, 500, 0.01), before);
    assert.equal(a.value(c), b.value(c));
  }
});

test("packed weights come back bit for bit, on disk too, and a damaged file is refused", async () => {
  const rng = new Rng(3);
  const base = Float32Array.from({ length: CHUNK_FLOATS / 8 }, () => rng.float());
  const w = grow(base, base.length * 16); // two chunks
  for (let i = 0; i < 5000; i++) w[rng.int(CHUNK_FLOATS)] += rng.float() - 0.5;
  const parts = await packGrown(w, base);
  assert.equal(parts.length, 2);
  assert.ok(parts[1].length < 200, "an untouched chunk takes almost no space");
  const dir = mkdtempSync(join(tmpdir(), "grow-"));
  try {
    const file = join(dir, "x.bin");
    writeParts(file, { hello: 1 }, parts);
    const back = readParts(file);
    assert.deepEqual(back.header, { hello: 1 });
    assert.deepEqual(unpackGrown(back.parts, base, w.length), w);
    const bytes = readFileSync(file);
    bytes[bytes.length >> 1] ^= 1;
    writeFileSync(file, bytes);
    assert.throws(() => readParts(file), /damaged/);
    writeFileSync(file, bytes.subarray(0, 100));
    assert.throws(() => readParts(file), /damaged/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
