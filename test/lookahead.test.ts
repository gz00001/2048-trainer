import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, LOOKAHEAD_STEPS, TrainingRun, raiseLookahead, type RunState } from "../src/core/run.ts";

/** A run whose champion is generation `champ`, now finishing generation `gen`. */
function state(champ: number, gen: number, extra: Partial<RunState> = {}): RunState {
  return { ...TrainingRun.fresh(DEFAULT_CONFIG), champion: { gen: champ, avg: 40000 }, gen, ...extra };
}

test("lookahead stays put for the first 9 generations without a champion", () => {
  for (let gen = 21; gen <= 29; gen++) {
    const s = state(20, gen);
    assert.equal(raiseLookahead(s), false);
    assert.equal(s.lookaheadMs, undefined);
  }
});

test("10 generations without a champion raise it one step", () => {
  const s = state(20, 30);
  assert.equal(raiseLookahead(s), true);
  assert.equal(s.lookaheadMs, LOOKAHEAD_STEPS[1]);
  assert.equal(s.lookaheadFrom, 30);
});

test("the next raise needs another 10 stalled generations", () => {
  const s = state(20, 31, { lookaheadMs: 50, lookaheadFrom: 30 });
  assert.equal(raiseLookahead(s), false);
  s.gen = 40;
  assert.equal(raiseLookahead(s), true);
  assert.equal(s.lookaheadMs, 100);
});

test("a new champion restarts the count but keeps the raised time", () => {
  const s = state(35, 44, { lookaheadMs: 50, lookaheadFrom: 30 });
  assert.equal(raiseLookahead(s), false);
  s.gen = 45;
  assert.equal(raiseLookahead(s), true);
  assert.equal(s.lookaheadMs, 100);
});

test("it stops at the top step", () => {
  const top = LOOKAHEAD_STEPS[LOOKAHEAD_STEPS.length - 1];
  const s = state(1, 200, { lookaheadMs: top, lookaheadFrom: 100 });
  assert.equal(raiseLookahead(s), false);
  assert.equal(s.lookaheadMs, top);
});
