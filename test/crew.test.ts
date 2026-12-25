import { test } from "node:test";
import assert from "node:assert/strict";
import { Crew, sharedWeights } from "../scripts/crew.ts";
import { DEFAULT_CONFIG, TrainingRun, evalSeeds } from "../src/core/run.ts";
import { NETS, NTupleNet } from "../src/core/ntuple.ts";
import { Evaluator, summarize, type GameResult } from "../src/core/td.ts";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (ok: () => boolean) => {
  while (!ok()) await wait(5);
};
const seeds = evalSeeds({ ...DEFAULT_CONFIG, evalGames: 60 });
const alone = (w: Float32Array): GameResult[] => {
  const ev = new Evaluator(new NTupleNet(NETS.n4x5, w), seeds);
  while (!ev.done) ev.step(1e6);
  return ev.results;
};
const fail = (e: Error) => {
  throw e;
};

test("threads learn together, stand still when asked, and test exactly like one thread", async () => {
  const w = sharedWeights("n4x5");
  const crew = new Crew("n4x5", w, [1, 2], fail);
  try {
    const before = summarize(alone(w)).avg;
    let moves = 0;
    let updates = 0;
    const games: GameResult[] = [];
    crew.onPlayed = (p) => {
      moves += p.moves;
      updates += p.updates;
      games.push(...p.games);
    };
    crew.train(0.1);
    await until(() => moves > 600_000);
    await crew.halt();
    assert.equal(crew.working, false);
    const still = w.slice();
    const at = moves;
    await wait(60);
    assert.deepEqual(w, still);
    assert.equal(moves, at);
    assert.ok(updates > moves * 0.9 && updates <= moves);
    assert.ok(games.length > 100);

    const expected = alone(w);
    assert.ok(summarize(expected).avg > before * 3, "it learned");
    // Interrupted again and again, the test still ends with the same scores in the same order.
    crew.test(seeds);
    assert.throws(() => crew.takeResults());
    while (crew.tested < seeds.length) {
      await wait(3);
      await crew.halt();
      if (crew.tested < seeds.length) crew.test(seeds);
    }
    assert.deepEqual(crew.takeResults(), expected);
    assert.deepEqual(w, still, "testing changes nothing");
  } finally {
    await crew.close();
  }
});

test("a run takes in games and test scores from elsewhere", () => {
  const run = new TrainingRun(TrainingRun.fresh({ ...DEFAULT_CONFIG, net: "n4x5", genMovesMin: 1000, evalGames: 2 }));
  const g = { score: 5000, maxTile: 9, moves: 400 };
  run.addPlayed({ moves: 4800, updates: 4800, games: [g, { ...g, score: 7000 }] });
  assert.equal(run.progress(), 1);
  assert.equal(run.state.totals.games, 2);
  assert.equal(run.state.train.avg, 6000);
  const rec = run.finishTest([g, g]);
  assert.ok(rec.champion);
  assert.equal(run.state.champion!.avg, 5000);
  run.beginNextGeneration();
  assert.equal(run.state.genStartMoves, 4800);
  assert.equal(run.progress(), 0);
});
