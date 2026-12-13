import { test } from "node:test";
import assert from "node:assert/strict";
import { NETS, NTupleNet, netSize } from "../src/core/ntuple.ts";
import { Rng } from "../src/core/rng.ts";

// learn() must do exactly what value() followed by update() did, including
// boards whose symmetric features share a weight and boards in the second stage.
test("learn matches value then update", () => {
  const spec = NETS.n5x8s2;
  const rng = new Rng(9);
  const init = new Float32Array(netSize(spec));
  for (let i = 0; i < init.length; i += 97) init[i] = rng.float() * 10 - 5;
  const a = new NTupleNet(spec, init.slice());
  const b = new NTupleNet(spec, init.slice());
  const board = new Uint8Array(16);
  for (let n = 0; n < 2000; n++) {
    for (let i = 0; i < 16; i++) board[i] = rng.float() < 0.3 ? 0 : 1 + Math.floor(rng.float() * 14);
    if (n % 7 === 0) board.fill(board[0]); // fully symmetric: features collide
    const target = rng.float() * 2000;
    const rate = 0.05 / a.F;
    const va = a.value(board);
    a.update(board, rate * (target - va));
    const vb = b.learn(board, target, rate);
    assert.equal(vb, va);
  }
  for (let i = 0; i < a.w.length; i++) if (a.w[i] !== b.w[i]) assert.fail(`weight ${i}: ${a.w[i]} != ${b.w[i]}`);
});
