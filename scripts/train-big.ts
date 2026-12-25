/**
 * Trains the big network (n6x8s2) in the background, for days or weeks. Made for a small computer such as a Raspberry Pi:
 *
 *   node scripts/train-big.ts --dir DIR --status FILE
 *
 * --dir      where the starting weights and the best network are kept
 * --status   a small JSON file rewritten every 2 s (put it in memory)
 * --threads  how many processor cores to use (default 1)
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
 * The threads share one copy of the weights: see crew.ts.
 *
 * Everything runs in memory. The best network is written to --dir at most once
 * a day, and when the program is stopped (SIGTERM), and only if it is new.
 * A restart carries on from that best network.
 *
 * For a window or a script that watches it, the folder of --status also holds
 * history.json (every test so far, rewritten after each one), and an empty file
 * put there asks for something:
 *
 *   pause   wait, keeping everything in memory, until the file is removed
 *   save    write the best network to --dir now (the program removes the file)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CHUNK_FLOATS, decodeChunk } from "../src/core/codec.ts";
import { NETS, netSize, type NetSpec } from "../src/core/ntuple.ts";
import { mixSeed } from "../src/core/rng.ts";
import { DEFAULT_CONFIG, TrainingRun, evalSeeds, type RunState } from "../src/core/run.ts";
import { summarize, type GameResult } from "../src/core/td.ts";
import { Crew, sharedWeights } from "./crew.ts";
import { grow, packGrown, unpackGrown } from "./grow.ts";
import { readParts, writeParts } from "./parts.ts";

const SITE = "https://2048bot.pages.dev";
const SITE_GAMES = 128;
const SAVE_EVERY = 24 * 3600_000;
/** Tests kept in the saved files: about four months of them. */
const KEEP_TESTS = 5000;

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1]);
const need = (k: string): string => {
  const v = args.get(k);
  if (!v) throw new Error(`--${k} is required`);
  return v;
};
const dir = need("dir");
const statusFile = need("status");
const threads = Math.max(1, Math.floor(Number(args.get("threads") ?? 1)));
const maxTemp = Number(args.get("max-temp") ?? 70);
const testGames = Number(args.get("test-games") ?? 2000);
const genMovesMin = Number(args.get("gen-moves") ?? 100_000_000);
mkdirSync(dir, { recursive: true });
const baseFile = join(dir, "start.bin");
const bestFile = join(dir, "best.bin");
const stateFile = join(dir, "state.json");
const historyFile = join(dirname(statusFile), "history.json");
const pauseFile = join(dirname(statusFile), "pause");
const saveFile = join(dirname(statusFile), "save");

/** One finished generation, or the starting network (gen 0). */
interface Test {
  gen: number;
  at: number;
  moves: number;
  alpha: number;
  avg: number;
  /** Standard error of avg: how far luck typically moves it. Missing in the first saved tests. */
  err?: number;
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
const points = (n: number) => Math.round(n).toLocaleString("en-US");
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
function standardError(scores: GameResult[], avg: number): number {
  const n = scores.length;
  return Math.sqrt(scores.reduce((a, r) => a + (r.score - avg) ** 2, 0) / Math.max(1, n - 1) / n);
}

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
const weights = sharedWeights("n6x8s2");
const run = new TrainingRun(state, best ? unpackGrown(best, small, size, weights) : grow(small, size, weights));
log(best ? `carrying on from the best network, round ${state.champion!.gen}` : "starting from the site's champion, grown");

let unsaved = false;
let lastSave = Date.now();
/** Why the last save failed. The best network stays in memory, and an hour later it tries again. */
let saveError: string | null = null;
/** A thread that failed stops the program, after a save. */
let failed: Error | null = null;
// Seeds that depend on the moves so far, so a restart doesn't replay the same games.
const crew = new Crew("n6x8s2", weights, Array.from({ length: threads }, (_, i) => mixSeed(state.learnerSeed, state.totals.moves, i)), (e) => {
  failed ??= e;
  stopping = true;
});
crew.onPlayed = (p) => run.addPlayed(p);
let mode: "testing the start" | "training" | "testing" | "cooling down" | "paused" | "saving" = "training";
let speed = 0;
/** Playing the test games, also while that waits. */
let inTest = false;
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
  const waiting = mode === "paused" || mode === "cooling down";
  replace(statusFile, JSON.stringify({
    at: now, startedAt, mode, temp: temperature(), maxTemp, gen: s.gen, threads,
    progress: inTest ? crew.tested / testGames : run.progress(), movesPerSec: waiting ? 0 : speed,
    moves: run.learner.totalMoves, games: run.learner.totalGames, alpha: s.alpha,
    recentAvg: run.state.train.games ? Math.round(run.state.train.avg) : null,
    start: tests[0] ?? null, best: champ, last: tests.at(-1) ?? null, testGames, unsaved, lastSave, saveError,
  }));
}

function addTest(t: Test): void {
  tests.push(t);
  replace(historyFile, JSON.stringify(tests));
}

function save(): void {
  const before = mode;
  mode = "saving";
  status(true);
  const t = Date.now();
  // The weights carry on from the best network, so a restart begins a new generation there.
  const s: RunState = { ...run.state, genStartMoves: run.learner.totalMoves, train: { games: 0, avg: 0, best: 0, tiles: {} } };
  const out: Saved = { run: s, tests: tests.slice(0, 1).concat(tests.slice(1).slice(-KEEP_TESTS)) };
  try {
    if (unsaved && best) {
      writeParts(bestFile, out, best);
      log(`saved the best network: ${Math.round(best.reduce((a, p) => a + p.length, 0) / 1e6)} MB in ${((Date.now() - t) / 1000).toFixed(1)} s`);
    }
    replace(stateFile, JSON.stringify(out));
    unsaved = false;
    lastSave = Date.now();
    saveError = null;
  } catch (e) {
    saveError = (e as Error).message;
    lastSave = Date.now() - SAVE_EVERY + 3600_000;
    log(`could not save: ${saveError}`);
  }
  mode = before;
  status(true);
}

function saveIfAsked(): void {
  if (!existsSync(saveFile)) return;
  rmSync(saveFile, { force: true });
  if (tests.length) save();
}

/** Wait for as long as `reason` holds, still reporting, saving on request and ready to stop. */
async function hold(name: "paused" | "cooling down", reason: () => boolean): Promise<void> {
  if (stopping || !reason()) return;
  const before = mode;
  mode = name;
  log(name === "paused" ? "paused" : `too hot (${temperature()?.toFixed(0)} C), waiting`);
  while (!stopping && reason()) {
    saveIfAsked();
    status();
    await sleep(1000);
  }
  mode = before;
  if (!stopping) log("carrying on");
  // The wait doesn't count towards the speed.
  markAt = Date.now();
  markMoves = run.learner.totalMoves;
}
const hot = () => (temperature() ?? 0) >= (mode === "cooling down" ? maxTemp - 8 : maxTemp);

/** Keep the threads at it until `done`, meanwhile reporting and doing what is asked. They stand still afterwards. */
async function keepAt(name: "testing the start" | "testing" | "training", start: () => void, done: () => boolean): Promise<void> {
  mode = name;
  inTest = name !== "training";
  markAt = Date.now();
  markMoves = run.learner.totalMoves;
  while (!stopping && !done()) {
    if (hot() || existsSync(pauseFile)) {
      await crew.halt();
      await hold("cooling down", hot);
      await hold("paused", () => existsSync(pauseFile));
      continue;
    }
    if (!crew.working) start();
    await sleep(50);
    status();
    saveIfAsked();
    if (tests.length && Date.now() - lastSave >= SAVE_EVERY) save();
  }
  if (failed) return; // that thread will never report back
  await crew.halt();
}

/** The scores of the test games, or null if the program is stopping. */
async function playTest(name: "testing the start" | "testing"): Promise<GameResult[] | null> {
  const seeds = evalSeeds(state.config);
  await keepAt(name, () => crew.test(seeds), () => crew.tested >= seeds.length);
  if (stopping) return null;
  const results = crew.takeResults();
  crew.tested = 0;
  inTest = false;
  return results;
}

replace(historyFile, JSON.stringify(tests));
if (!tests.length) {
  const results = await playTest("testing the start");
  if (results) {
    const r = summarize(results);
    addTest({ gen: 0, at: Date.now(), moves: 0, alpha: state.alpha, avg: r.avg, err: standardError(results, r.avg), site: siteAvg(results), reach: r.reach, best: true });
    state.champion = { gen: 0, avg: r.avg };
    state.lastEvalMoves = r.avgMoves;
    log(`the start averages ${points(r.avg)} (${points(tests[0].site)} on the site's test games)`);
    save();
  }
}

while (!stopping) {
  await keepAt("training", () => crew.train(run.state.alpha), () => run.progress() >= 1);
  if (stopping) break;
  const results = await playTest("testing");
  if (!results) break;
  const rec = run.finishTest(results);
  addTest({ gen: rec.gen, at: rec.endedAt, moves: rec.totalMoves, alpha: rec.alpha, avg: rec.eval.avg, err: standardError(results, rec.eval.avg), site: siteAvg(results), reach: rec.eval.reach, best: rec.champion });
  log(`round ${rec.gen}: ${points(rec.eval.avg)}${rec.champion ? ", the new best" : `, best is still ${points(run.state.champion!.avg)}`} (learning rate ${rec.alpha})`);
  if (rec.champion) {
    const t = Date.now();
    best = await packGrown(run.net.w, small);
    unsaved = true;
    log(`packed to ${Math.round(best.reduce((a, p) => a + p.length, 0) / 1e6)} MB in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  }
  run.beginNextGeneration();
}
if (tests.length) save();
if (failed) {
  log(`a thread failed: ${(failed as Error).stack ?? failed}`);
  process.exit(1);
}
await crew.close();
log("stopped");
