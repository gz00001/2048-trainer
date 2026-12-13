import { test } from "node:test";
import assert from "node:assert/strict";
import { NETS, NTupleNet, netSize, stageSize } from "../src/core/ntuple.ts";
import { newGame, move, spawn } from "../src/core/board.ts";
import { Rng } from "../src/core/rng.ts";

const one = NETS.n5x8;
const two = NETS.n5x8s2;

test("the two-stage net is twice the size and splits at a 4096 tile", () => {
  assert.equal(netSize(two), 2 * netSize(one));
  assert.equal(stageSize(two), netSize(one));
  const net = new NTupleNet(two, new Float32Array(netSize(two)));
  const b = new Uint8Array(16);
  b[0] = 11; // 2048
  assert.equal(net.stage(b), 0);
  b[5] = 12; // 4096
  assert.equal(net.stage(b), 1);
  b[5] = 15;
  assert.equal(net.stage(b), 1);
});

test("a two-stage net seeded by copying plays exactly like the single-stage net", () => {
  const rng = new Rng(7);
  const w1 = new Float32Array(netSize(one));
  for (let i = 0; i < w1.length; i += 97) w1[i] = rng.float() * 100 - 50;
  const w2 = new Float32Array(netSize(two));
  w2.set(w1, 0);
  w2.copyWithin(stageSize(two), 0, stageSize(two));
  const a = new NTupleNet(one, w1);
  const b = new NTupleNet(two, w2);
  const board = new Uint8Array(16);
  const after = new Uint8Array(16);
  newGame(board, rng);
  for (let k = 0; k < 400; k++) {
    for (const lift of [0, 12]) {
      const c = board.slice();
      if (lift) c[15] = lift; // force some boards into stage 2
      assert.equal(b.value(c), a.value(c));
    }
    let moved = false;
    for (let d = 0; d < 4 && !moved; d++) if (move(board, (d + k) & 3, after) >= 0) moved = true;
    if (!moved) newGame(board, rng);
    else {
      board.set(after);
      spawn(board, rng);
    }
  }
});

test("updates touch only the board's own stage", () => {
  const net = new NTupleNet(two);
  const early = new Uint8Array(16);
  early[0] = 3;
  const late = early.slice();
  late[1] = 12;
  net.update(late, 1);
  assert.notEqual(net.value(late), 0);
  assert.equal(net.value(early), 0);
});
