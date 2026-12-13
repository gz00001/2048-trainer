/**
 * One training thread for the admin page. The page holds one or more models,
 * each in shared memory; this thread plays some games for some of them. Games
 * of one model train it together, lock-free ("Hogwild" style: each move
 * touches a few of 16 million weights, so threads rarely write the same one).
 *
 * The loop runs flat out, so it cannot read messages while training; the page
 * stops it through a shared flag instead.
 */
import { NTupleNet, type NetSpec } from "../../src/core/ntuple.ts";
import { DEFAULT_LEARNER, Evaluator, Learner, type GameResult } from "../../src/core/td.ts";

type In =
  | { type: "init"; models: SharedArrayBuffer[]; flag: SharedArrayBuffer; spec: NetSpec; alpha: number; seed: number; assign: number[] }
  | { type: "train"; alpha: number }
  | { type: "eval"; model: number; seeds: number[]; task: number };

export type Played = GameResult & { model: number };

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

let nets: NTupleNet[] = [];
/** Games this thread plays side by side; assign[k] is the model game k trains. */
let learners: Learner[] = [];
let flag: Int32Array | null = null;
let games: Played[] = [];

const moved = () => learners.reduce((a, l) => a + l.totalMoves, 0);
const played = () => learners.reduce((a, l) => a + l.totalGames, 0);

function train(alpha: number): void {
  for (const l of learners) l.opts = { ...l.opts, alpha };
  // Take turns in small slices so every game moves along together.
  const slice = Math.max(500, Math.floor(20_000 / Math.max(1, learners.length)));
  let lastPost = performance.now();
  let movesAt = moved();
  let gamesAt = played();
  while (Atomics.load(flag!, 0) === 1 && learners.length) {
    for (const l of learners) l.step(slice);
    const now = performance.now();
    if (now - lastPost >= 250) {
      const m = moved();
      const g = played();
      post({ type: "progress", moves: m - movesAt, games: g - gamesAt, done: games });
      games = [];
      movesAt = m;
      gamesAt = g;
      lastPost = now;
    }
  }
  post({ type: "progress", moves: moved() - movesAt, games: played() - gamesAt, done: games });
  games = [];
  post({ type: "stopped" });
}

function evaluate(model: number, seeds: number[], task: number): void {
  const ev = new Evaluator(nets[model], seeds);
  while (!ev.done) ev.step(50_000);
  post({ type: "eval", task, model, results: ev.results });
}

self.onmessage = (e: MessageEvent<In>) => {
  const m = e.data;
  try {
    if (m.type === "init") {
      nets = m.models.map((b) => new NTupleNet(m.spec, new Float32Array(b)));
      flag = new Int32Array(m.flag);
      learners = m.assign.map((model, k) => {
        const l = new Learner(nets[model], { ...DEFAULT_LEARNER, alpha: m.alpha }, (m.seed + k * 7919) >>> 0);
        l.onGame = (g) => games.push({ ...g, model });
        return l;
      });
      post({ type: "ready" });
    } else if (m.type === "train") train(m.alpha);
    else if (m.type === "eval") evaluate(m.model, m.seeds, m.task);
  } catch (err) {
    post({ type: "error", message: String((err as Error)?.message ?? err) });
  }
};
