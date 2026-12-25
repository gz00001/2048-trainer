/**
 * Trains the big network (n6x8s2) in the background on one core, for days or
 * weeks. Made for a small computer such as a Raspberry Pi:
 *
 *   node scripts/train-big.ts --dir DIR --status FILE
 *
 * --dir      where the starting weights and the best network are kept
 * --status   a small JSON file rewritten every 2 s (put it in memory)
 * --max-temp pause at this processor temperature in C (default 70), resume 8 lower
 *
 * The first run downloads the site's champion and grows it into the big
 * network, which then plays exactly the same. After that the loop is the same
 * as the Cloudflare trainer's (TrainingRun): train, play the fixed test games,
 * and keep the result only if it beats the best so far. It plays 2,000 test
 * games instead of 128, because the gains left are smaller than the luck in
 * 128 games. The first 128 are the site's own test games, so `site` in the
 * status compares directly with the champion on the site.
 *
 * Everything runs in memory. The best network is written to --dir at most once
 * a day, and when the program is stopped (SIGTERM), and only if it is new.
 * A restart carries on from that best network.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHUNK_FLOATS, decodeChunk } from "../src/core/codec.ts";
import { NETS, netSize, type NetSpec } from "../src/core/ntuple.ts";
import { DEFAULT_CONFIG, TrainingRun, evalSeeds, type RunState } from "../src/core/run.ts";
import { Evaluator, summarize, type GameResult } from "../src/core/td.ts";
import { grow, packGrown, unpackGrown } from "./grow.ts";
import { readParts, writeParts } from "./parts.ts";

const SITE = "https://2048bot.pages.dev";
const SITE_GAMES = 128;
const SAVE_EVERY = 24 * 3600_000;

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1]);
const need = (k: string): string => {
  const v = args.get(k);
  if (!v) throw new Error(`--${k} is required`);
  return v;
};
const dir = need("dir");
const statusFile = need("status");
const maxTemp = Number(args.get("max-temp") ?? 70);
const testGames = Number(args.get("test-games") ?? 2000);
const genMovesMin = Number(args.get("gen-moves") ?? 100_000_000);
mkdirSync(dir, { recursive: true });
const baseFile = join(dir, "start.bin");
const bestFile = join(dir, "best.bin");
const stateFile = join(dir, "state.json");

/** One finished generation, or the starting network (gen 0). */
interface Test {
  gen: number;
  at: number;
  moves: number;
  alpha: number;
  avg: number;
  /** Average over the site's own 128 test games. */
  site: number;
  /** Share of test games that reached each tile. */
  reach: Record<string, number>;
  best: boolean;
}
interface Saved {
  run: RunState;
  tests: Test[];
}

let stopping = false;
for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => (stopping = true));
const log = (m: string) => console.log(m);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function replace(path: string, text: string): void {
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
}

function temperature(): number | null {
  try {
    return Number(readFileSync("/sys/class/thermal/thermal_zone0/temp", "utf8")) / 1000;
  } catch {
    return null;
  }
}

/** The site's champion, downloaded once and kept so the packed weights always have their starting point. */
async function startingWeights(): Promise<Float32Array> {
  const spec = NETS.n5x8s2;
  const w = new Float32Array(netSize(spec));
  if (!existsSync(baseFile)) {
    const m = (await (await fetch(`${SITE}/api/weights/manifest`)).json()) as { gen: number; net: NetSpec; chunks: number; chunkFloats: number };
    if (JSON.stringify(m.net.tuples) !== JSON.stringify(spec.tuples) || m.net.id !== spec.id || m.chunkFloats !== CHUNK_FLOATS) {
      throw new Error("the site's champion is a different network");
    }
    const parts: Uint8Array[] = [];
    for (let i = 0; i < m.chunks; i++) {
      const r = await fetch(`${SITE}/api/weights/${m.gen}/${i}`);
      if (!r.ok) throw new Error(`champion part ${i}: ${r.status}`);
      parts.push(new Uint8Array(await r.arrayBuffer()));
    }
    writeParts(baseFile, { gen: m.gen }, parts);
    log(`downloaded the site's champion, generation ${m.gen}`);
  }
  readParts(baseFile).parts.forEach((p, i) => decodeChunk(p, w, i));
  return w;
}

const siteAvg = (scores: GameResult[]) => summarize(scores.slice(0, SITE_GAMES)).avg;

const startedAt = Date.now();
const small = await startingWeights();
const size = netSize(NETS.n6x8s2);
let saved: Saved | null = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as Saved) : null;
/** The best network, packed, once it is no longer the starting one. */
let best: Uint8Array[] | null = null;
if (existsSync(bestFile)) {
  const f = readParts<Saved>(bestFile);
  best = f.parts.map((p) => p.slice());
  // The two files are written one after the other; if they disagree, believe the one with the weights.
  if (saved?.run.champion?.gen !== f.header.run.champion?.gen) saved = f.header;
} else if (saved?.run.champion?.gen) saved = null;

const state: RunState = saved?.run ?? {
  ...TrainingRun.fresh({ ...DEFAULT_CONFIG, net: "n6x8s2", alpha: 0.005, evalGames: testGames, genMovesMin }),
};
const tests: Test[] = saved?.tests ?? [];
const run = new TrainingRun(state, best ? unpackGrown(best, small, size) : grow(small, size));
log(best ? `carrying on from the best network, generation ${state.champion!.gen}` : "starting from the site's champion, grown");

let unsaved = false;
let lastSave = Date.now();
let mode: "testing the start" | "training" | "testing" | "cooling down" | "saving" = "training";
let speed = 0;
let markAt = Date.now();
let markMoves = run.learner.totalMoves;
let lastStatus = 0;

function status(force = false): void {
  const now = Date.now();
  if (!force && now - lastStatus < 2000) return;
  lastStatus = now;
  if (now - markAt >= 30_000) {
    if (mode === "training") speed = Math.round(((run.learner.totalMoves - markMoves) * 1000) / (now - markAt));
    markAt = now;
    markMoves = run.learner.totalMoves;
  }
  const champ = tests.filter((t) => t.best).at(-1) ?? null;
  const s = run.state;
  replace(statusFile, JSON.stringify({
    at: now, startedAt, mode, temp: temperature(), gen: s.gen, progress: run.progress(), movesPerSec: speed,
    moves: run.learner.totalMoves, games: run.learner.totalGames, alpha: s.alpha,
    recentAvg: run.state.train.games ? Math.round(run.state.train.avg) : null,
    start: tests[0] ?? null, best: champ, last: tests.at(-1) ?? null, unsaved, lastSave,
  }));
}

function save(): void {
  const before = mode;
  mode = "saving";
  status(true);
  const t = Date.now();
  // The weights carry on from the best network, so a restart begins a new generation there.
  const s: RunState = { ...run.state, genStartMoves: run.learner.totalMoves, train: { games: 0, avg: 0, best: 0, tiles: {} } };
  const out: Saved = { run: s, tests: tests.slice(0, 1).concat(tests.slice(1).slice(-500)) };
  if (unsaved && best) {
    writeParts(bestFile, out, best);
    log(`saved the best network: ${Math.round(best.reduce((a, p) => a + p.length, 0) / 1e6)} MB in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  }
  replace(stateFile, JSON.stringify(out));
  unsaved = false;
  lastSave = Date.now();
  mode = before;
}

/** Between slices of work: report, let signals in, and wait out heat. */
async function pause(): Promise<void> {
  status();
  await new Promise<void>((r) => setImmediate(r));
  const t = temperature();
  if (t === null || t < maxTemp || stopping) return;
  const before = mode;
  mode = "cooling down";
  log(`paused at ${t.toFixed(0)} C`);
  while (!stopping && (temperature() ?? 0) > maxTemp - 8) {
    status(true);
    await sleep(2000);
  }
  mode = before;
}

if (!tests.length) {
  mode = "testing the start";
  const ev = new Evaluator(run.net, evalSeeds(state.config));
  while (!ev.done && !stopping) {
    ev.step(60_000);
    await pause();
  }
  if (ev.done) {
    const r = summarize(ev.results);
    tests.push({ gen: 0, at: Date.now(), moves: 0, alpha: state.alpha, avg: r.avg, site: siteAvg(ev.results), reach: r.reach, best: true });
    state.champion = { gen: 0, avg: r.avg };
    state.lastEvalMoves = r.avgMoves;
    log(`the start averages ${Math.round(r.avg)} (${tests[0].site} on the site's test games)`);
    save();
  }
}

while (!stopping) {
  const ev = run.evaluator;
  mode = ev ? "testing" : "training";
  const { event } = run.step(60_000);
  if (event === "generation") {
    const rec = run.finished!;
    tests.push({ gen: rec.gen, at: rec.endedAt, moves: rec.totalMoves, alpha: rec.alpha, avg: rec.eval.avg, site: siteAvg(ev!.results), reach: rec.eval.reach, best: rec.champion });
    log(`generation ${rec.gen}: ${Math.round(rec.eval.avg)}${rec.champion ? ", the new best" : ""} (best ${Math.round(run.state.champion!.avg)}, rate ${rec.alpha})`);
    if (rec.champion) {
      const t = Date.now();
      best = await packGrown(run.net.w, small);
      unsaved = true;
      log(`packed to ${Math.round(best.reduce((a, p) => a + p.length, 0) / 1e6)} MB in ${((Date.now() - t) / 1000).toFixed(1)} s`);
    }
    run.beginNextGeneration();
    markAt = Date.now();
    markMoves = run.learner.totalMoves;
  }
  if (Date.now() - lastSave >= SAVE_EVERY) save();
  await pause();
}
if (tests.length) save();
log("stopped");
