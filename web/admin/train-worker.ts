/**
 * One training thread for the admin page. Every thread trains the same network
 * in shared memory (lock-free, "Hogwild" style: each move touches a few of 16
 * million weights, so threads rarely write the same one at once).
 *
 * The loop runs flat out, so it cannot read messages while training; the page
 * stops it through a shared flag instead.
 */
import { NTupleNet, type NetSpec } from "../../src/core/ntuple.ts";
import { DEFAULT_LEARNER, Evaluator, Learner, type GameResult } from "../../src/core/td.ts";

type In =
  | { type: "init"; weights: SharedArrayBuffer; flag: SharedArrayBuffer; spec: NetSpec; alpha: number; seed: number; games: number }
  | { type: "train"; alpha: number }
  | { type: "eval"; seeds: number[] };

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

let net: NTupleNet | null = null;
/** Games this thread plays side by side, all training the shared network. */
let learners: Learner[] = [];
let flag: Int32Array | null = null;
let games: GameResult[] = [];

const moved = () => learners.reduce((a, l) => a + l.totalMoves, 0);
const played = () => learners.reduce((a, l) => a + l.totalGames, 0);

function train(alpha: number): void {
  for (const l of learners) l.opts = { ...l.opts, alpha };
  // Take turns in small slices so every game moves along together.
  const slice = Math.max(500, Math.floor(20_000 / learners.length));
  let lastPost = performance.now();
  let movesAt = moved();
  let gamesAt = played();
  while (Atomics.load(flag!, 0) === 1) {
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

function evaluate(seeds: number[]): void {
  const ev = new Evaluator(net!, seeds);
  while (!ev.done) ev.step(50_000);
  post({ type: "eval", results: ev.results });
}

self.onmessage = (e: MessageEvent<In>) => {
  const m = e.data;
  try {
    if (m.type === "init") {
      net = new NTupleNet(m.spec, new Float32Array(m.weights));
      flag = new Int32Array(m.flag);
      learners = Array.from({ length: Math.max(1, m.games) }, (_, k) => {
        const l = new Learner(net!, { ...DEFAULT_LEARNER, alpha: m.alpha }, (m.seed + k * 7919) >>> 0);
        l.onGame = (g) => games.push(g);
        return l;
      });
      post({ type: "ready" });
    } else if (m.type === "train") train(m.alpha);
    else if (m.type === "eval") evaluate(m.seeds);
  } catch (err) {
    post({ type: "error", message: String((err as Error)?.message ?? err) });
  }
};
