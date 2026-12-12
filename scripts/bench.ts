/**
 * Local learning-curve experiments. Example:
 *   node scripts/bench.ts --net n5x8 --seconds 120 --alpha 0.1 --oi 0 --restarts 0
 * Prints the average score of recent training games over time, the training
 * speed, and a final greedy evaluation on fixed seeds.
 */
import { NTupleNet, NETS } from "../src/core/ntuple.ts";
import { Evaluator, Learner, DEFAULT_LEARNER, summarize } from "../src/core/td.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1]);
const netName = args.get("net") ?? "n5x8";
const seconds = Number(args.get("seconds") ?? 60);
const alpha = Number(args.get("alpha") ?? 0.1);
const oi = Number(args.get("oi") ?? 0);
const restarts = Number(args.get("restarts") ?? 0);
const evalGames = Number(args.get("eval") ?? 100);
const seed = Number(args.get("seed") ?? 1);

const net = new NTupleNet(NETS[netName]);
if (oi) net.w.fill(oi / net.F);
const learner = new Learner(net, { ...DEFAULT_LEARNER, alpha, restarts }, seed);
const recent: number[] = [];
let tiles = new Map<number, number>();
learner.onGame = (g) => {
  recent.push(g.score);
  tiles.set(g.maxTile, (tiles.get(g.maxTile) ?? 0) + 1);
};

const t0 = performance.now();
let lastReport = t0;
let units = 0;
console.log(`net=${netName} size=${(net.size * 4 / 1e6).toFixed(1)}MB F=${net.F} alpha=${alpha} oi=${oi} restarts=${restarts}`);
while (performance.now() - t0 < seconds * 1000) {
  units += learner.step(200000);
  const now = performance.now();
  if (now - lastReport > Math.max(5000, seconds * 100)) {
    const n = recent.length;
    const avg = n ? recent.reduce((a, b) => a + b, 0) / n : 0;
    const top = [...tiles.entries()].sort((a, b) => b[0] - a[0]).slice(0, 3).map(([e, k]) => `${2 ** e}:${k}`).join(" ");
    console.log(
      `t=${((now - t0) / 1000).toFixed(0)}s games=${learner.totalGames} recentAvg=${avg.toFixed(0)} (${n}) moves=${(learner.totalMoves / 1e6).toFixed(2)}M ` +
        `${(((now - t0) * 1000) / (learner.totalMoves + learner.totalUpdates)).toFixed(2)}us/step ${((now - t0) * 1000 / units).toFixed(3)}us/unit top=[${top}]`,
    );
    recent.length = 0;
    tiles = new Map();
    lastReport = now;
  }
}
const ev = new Evaluator(net, Array.from({ length: evalGames }, (_, i) => 1000 + i));
const te = performance.now();
let evUnits = 0;
while (!ev.done) evUnits += ev.step(100000);
const s = summarize(ev.results);
console.log(`EVAL ${JSON.stringify(s)} evalTime=${((performance.now() - te) / 1000).toFixed(1)}s ${(((performance.now() - te) * 1000) / evUnits).toFixed(3)}us/unit`);
