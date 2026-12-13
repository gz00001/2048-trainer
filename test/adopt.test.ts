import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, TrainingRun } from "../src/core/run.ts";
import type { EvalSummary } from "../src/core/td.ts";

const ev = (avg: number): EvalSummary => ({ games: 128, avg, median: avg, max: avg * 2, reach: {}, avgMoves: 2000 });

function run(champAvg: number) {
  const state = { ...TrainingRun.fresh({ ...DEFAULT_CONFIG, net: "n4x5" }), gen: 40, champion: { gen: 36, avg: champAvg } };
  state.totals = { games: 1000, moves: 5_000_000, updates: 0 };
  return new TrainingRun(state);
}

test("browser weights that lose to the champion are not kept", () => {
  const r = run(48_000);
  assert.equal(r.adoptIfBetter(ev(47_000), { moves: 1e8, games: 5e4 }), null);
  assert.equal(r.adoptIfBetter(ev(48_000), { moves: 1e8, games: 5e4 }), null, "a tie is not better");
  assert.deepEqual(r.state.champion, { gen: 36, avg: 48_000 });
  assert.equal(r.state.totals.moves, 5_000_000);
});

test("browser weights that beat the champion become the champion of the current generation", () => {
  const r = run(48_000);
  const rec = r.adoptIfBetter(ev(52_000), { moves: 1e8, games: 5e4 });
  assert.ok(rec);
  assert.equal(rec.gen, 40);
  assert.equal(rec.champion, true);
  assert.equal(rec.source, "browser");
  assert.deepEqual(r.state.champion, { gen: 40, avg: 52_000 });
  assert.equal(r.state.totals.moves, 105_000_000);
  r.beginNextGeneration();
  assert.equal(r.state.gen, 41);
  assert.equal(r.state.genStartMoves, 105_000_000);
});
