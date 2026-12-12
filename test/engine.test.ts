import { test } from "node:test";
import assert from "node:assert/strict";
import { DOWN, LEFT, RIGHT, UP, canMove, move, packHi, packLo, unpack, spawn, countEmpty } from "../src/core/board.ts";
import { NTupleNet, NETS, symmetries } from "../src/core/ntuple.ts";
import { Rng } from "../src/core/rng.ts";
import { Evaluator, Learner, DEFAULT_LEARNER } from "../src/core/td.ts";

const B = (rows: number[][]) => Uint8Array.from(rows.flat());

test("left move merges once per pair and scores the merged tiles", () => {
  const src = B([
    [1, 1, 1, 1],
    [2, 0, 2, 0],
    [3, 3, 4, 0],
    [0, 0, 0, 5],
  ]);
  const dst = new Uint8Array(16);
  const r = move(src, LEFT, dst);
  assert.deepEqual([...dst], [2, 2, 0, 0, 3, 0, 0, 0, 4, 4, 0, 0, 5, 0, 0, 0]);
  assert.equal(r, 4 + 4 + 8 + 16);
});

test("right, up, down mirror left", () => {
  const src = B([
    [1, 1, 0, 0],
    [0, 0, 0, 0],
    [1, 0, 0, 0],
    [1, 0, 0, 2],
  ]);
  const dst = new Uint8Array(16);
  assert.equal(move(src, RIGHT, dst), 4);
  assert.deepEqual([...dst.slice(0, 4)], [0, 0, 0, 2]);
  assert.equal(move(src, UP, dst), 4);
  assert.deepEqual([dst[0], dst[4], dst[8], dst[12]], [2, 1, 0, 0]);
  assert.equal(move(src, DOWN, dst), 4);
  assert.deepEqual([dst[0], dst[4], dst[8], dst[12]], [0, 0, 1, 2]);
});

test("illegal move returns -1", () => {
  const src = B([
    [1, 2, 3, 4],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ]);
  assert.equal(move(src, LEFT, new Uint8Array(16)), -1);
  assert.equal(move(src, UP, new Uint8Array(16)), -1);
  assert.ok(move(src, DOWN, new Uint8Array(16)) >= 0);
});

test("32768 + 32768 makes 65536 via the slow path", () => {
  const src = B([
    [15, 15, 0, 0],
    [14, 0, 14, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ]);
  const dst = new Uint8Array(16);
  const r = move(src, LEFT, dst);
  assert.equal(dst[0], 16);
  assert.equal(dst[4], 15);
  assert.equal(r, 65536 + 32768);
});

test("pack/unpack round trip", () => {
  const rng = new Rng(7);
  const c = new Uint8Array(16);
  for (let i = 0; i < 16; i++) c[i] = rng.int(16);
  const d = new Uint8Array(16);
  unpack(packHi(c), packLo(c), d);
  assert.deepEqual([...d], [...c]);
});

test("spawn fills empties with 2s and 4s at about 9:1", () => {
  const rng = new Rng(1);
  let twos = 0;
  let fours = 0;
  for (let i = 0; i < 20000; i++) {
    const c = new Uint8Array(16);
    spawn(c, rng);
    assert.equal(countEmpty(c), 15);
    const v = c.find((x) => x > 0)!;
    if (v === 1) twos++;
    else fours++;
  }
  const p = fours / (twos + fours);
  assert.ok(p > 0.09 && p < 0.11, `4-rate ${p}`);
});

test("full board with no merges is terminal", () => {
  const c = B([
    [1, 2, 1, 2],
    [2, 1, 2, 1],
    [1, 2, 1, 2],
    [2, 1, 2, 1],
  ]);
  assert.equal(canMove(c), false);
});

test("symmetries are the 8 distinct images of a tuple", () => {
  const s = symmetries([0, 1, 2, 3, 4]);
  assert.equal(new Set(s.map((x) => x.join())).size, 8);
});

test("n-tuple value is symmetric under the 8 board symmetries", () => {
  const net = new NTupleNet(NETS.n4x5);
  const rng = new Rng(3);
  for (let i = 0; i < net.w.length; i++) net.w[i] = rng.float();
  const c = new Uint8Array(16);
  for (let i = 0; i < 16; i++) c[i] = rng.int(12);
  const v = net.value(c);
  const ident = Array.from({ length: 16 }, (_, i) => i);
  for (const sym of symmetries(ident)) {
    const d = new Uint8Array(16);
    for (let i = 0; i < 16; i++) d[sym[i]] = c[i];
    assert.ok(Math.abs(net.value(d) - v) < 1e-3 * Math.abs(v));
  }
});

test("learner improves on a small network within a few thousand games", () => {
  const net = new NTupleNet(NETS.n4x5);
  const learner = new Learner(net, { ...DEFAULT_LEARNER }, 42);
  const scores: number[] = [];
  learner.onGame = (g) => scores.push(g.score);
  while (scores.length < 3000) learner.step(10000);
  const early = scores.slice(0, 300).reduce((a, b) => a + b) / 300;
  const late = scores.slice(-300).reduce((a, b) => a + b) / 300;
  assert.ok(late > early * 2, `early ${early} late ${late}`);

  const ev = new Evaluator(net, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  while (!ev.done) ev.step(10000);
  assert.equal(ev.results.length, 10);
  // Same seeds and same weights give the same games.
  const ev2 = new Evaluator(net, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  while (!ev2.done) ev2.step(777);
  assert.deepEqual(ev2.results, ev.results);
});
