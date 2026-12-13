/**
 * Admin page: trains copies of the champion on every core of this computer.
 * With several models, each trains on its own share of the games. On stop,
 * every model plays the trainer's own 128 fixed test games (the exact test the
 * trainer runs), the best is picked, and it is sent only if it beats the
 * champion. The trainer then tests it again and keeps it only if it wins.
 */
import { CHUNK_FLOATS, decodeChunk, encodeChunk } from "../../src/core/codec.ts";
import { netSize, type NetSpec } from "../../src/core/ntuple.ts";
import { DEFAULT_CONFIG, LOOKAHEAD_STEPS } from "../../src/core/run.ts";
import { mixSeed } from "../../src/core/rng.ts";
import { summarize, type EvalSummary, type GameResult } from "../../src/core/td.ts";
import type { Played } from "./train-worker.ts";
import { GpuTrainer, SCALE } from "./gpu.ts";

interface Manifest {
  ready: boolean;
  gen: number;
  net: NetSpec;
  chunks: number;
  chunkFloats: number;
  fill: number;
  record: { eval: { avg: number; games: number } } | null;
}

interface Model {
  buf: SharedArrayBuffer;
  w: Float32Array;
  recent: GameResult[];
  test: EvalSummary | null;
}

const MAX_MODELS = 50;
const MAX_GAMES = 500;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const fmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const n = (v: number) => fmt.format(Math.round(v));
const pct = (v: number) => `${Math.round(v * 100)}%`;
const num = (id: string, lo: number, hi: number, dflt: number) => Math.max(lo, Math.min(hi, Math.floor(Number($<HTMLInputElement>(id).value)) || dflt));

let password = sessionStorage.getItem("admin-pw") ?? "";
let manifest: Manifest | null = null;
let models: Model[] = [];
const flag = new Int32Array(new SharedArrayBuffer(4));
let workers: Worker[] = [];
/** One promise per training thread, settled when that thread reports it has stopped. */
let threadsStopped: Promise<void>[] = [];
let training = false;
let busy = false;
let totals = { moves: 0, games: 0, since: 0, sinceMoves: 0 };
let recent: GameResult[] = [];
/** Training since the last test; tests are stale once this is non-zero. */
let untested = 0;
type Device = "cpu" | "gpu" | "both";
/** Where training runs, fixed when the champion is loaded. */
let device: Device = "cpu";
let gpu: GpuTrainer | null = null;
/** Model 1's weights as last sent to the GPU; the GPU's learning is gpu - base. */
let gpuBase: Float32Array | null = null;
let gpuTimer = 0;
let mergeTimer = 0;
let merging: Promise<void> | null = null;

/**
 * Thousands of GPU games update the same common weights at once, each from the
 * same stale value, so their steps pile up. Measured on an Intel GPU: 512 games
 * at the page's rate learn as well as the CPU; 4096 games needed a 100x smaller
 * rate to stay stable. So the GPU's rate shrinks as its game count grows.
 */
const GPU_GAMES_AT_FULL_RATE = 512;
let gpuGames = 512;
const gpuAlpha = (alpha: number) => alpha * Math.min(1, GPU_GAMES_AT_FULL_RATE / gpuGames);

const chosenDevice = (): Device => (document.querySelector<HTMLInputElement>('input[name="device"]:checked')?.value as Device) ?? "cpu";

function say(text: string): void {
  $("msg").textContent = text;
}

function setButtons(): void {
  const ready = models.length > 0 && !busy;
  $<HTMLButtonElement>("load-btn").disabled = training || busy;
  $<HTMLButtonElement>("train-btn").disabled = !ready;
  $<HTMLButtonElement>("test-btn").disabled = !ready || training;
  $<HTMLButtonElement>("send-btn").disabled = !ready || training || totals.moves === 0;
  for (const id of ["threads", "games", "models", "gpu-games"]) $<HTMLInputElement>(id).disabled = training || busy;
  document.querySelectorAll<HTMLInputElement>('input[name="device"]').forEach((r) => (r.disabled = training || busy || (r.value !== "cpu" && !navigator.gpu)));
}

async function admin(action: string, body?: BodyInit, json = true): Promise<Response> {
  return fetch(`/api/admin/${action}`, {
    method: "POST",
    headers: { authorization: `Bearer ${password}`, ...(json && body ? { "content-type": "application/json" } : {}) },
    body,
  });
}

/* ------------------------------------------------------------- unlock */

/**
 * How many threads actually run in parallel here. Runs busy loops on more and
 * more threads and stops adding once throughput stops rising: browsers like
 * Safari report at most 8 cores, and Macs with more have both fast and slower
 * cores, which both add throughput.
 */
async function measureCores(start: number): Promise<number> {
  const src = `onmessage = (e) => { const end = performance.now() + e.data; let n = 0, x = 1; while (performance.now() < end) { for (let i = 0; i < 20000; i++) x = (x * 1103515245 + 12345) | 0; n++; } postMessage(n + (x & 0)); };`;
  const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
  const run = async (n: number): Promise<number> => {
    const ws = Array.from({ length: n }, () => new Worker(url));
    // Let every thread start before timing, so slow startup doesn't count.
    await Promise.all(ws.map((w) => new Promise<number>((res) => { w.onmessage = (e) => res(e.data); w.postMessage(50); })));
    const counts = await Promise.all(ws.map((w) => new Promise<number>((res) => { w.onmessage = (e) => res(e.data); w.postMessage(400); })));
    for (const w of ws) w.terminate();
    return counts.reduce((a, b) => a + b, 0);
  };
  try {
    let best = start;
    let prev = await run(start);
    for (let n = start + 2; n <= 32; n += 2) {
      const t = await run(n);
      // Slower cores add less, but still add; stop when two more threads add under 4%.
      if (t < prev * 1.04) break;
      best = n;
      prev = t;
    }
    return best;
  } catch {
    return start;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function unlock(pw: string): Promise<boolean> {
  password = pw;
  const r = await admin("check");
  if (!r.ok) return false;
  sessionStorage.setItem("admin-pw", pw);
  $("gate").hidden = true;
  $("panel").hidden = false;
  const info = (await r.json()) as { alpha: number | null; lookahead: number | null };
  showLookahead(info.lookahead);
  const cores = navigator.hardwareConcurrency || 4;
  // Empty while the trainer is busy (testing an upload); the champion's own rate fills it on load.
  $<HTMLInputElement>("alpha").value = info.alpha ? String(info.alpha) : "";
  $<HTMLInputElement>("threads").value = String(cores);
  $<HTMLInputElement>("games").value = String(cores);
  $<HTMLInputElement>("models").value = "1";
  setButtons();
  say(`This browser reports ${cores} cores.`);
  // Safari reports at most 8 cores whatever the computer has, so measure.
  if (cores <= 8 && crossOriginIsolated) {
    say(`This browser reports ${cores} cores; measuring how many this computer really has.`);
    void measureCores(cores).then((n) => {
      if (n > cores && !models.length) $<HTMLInputElement>("threads").value = String(n);
      $<HTMLInputElement>("games").value = String(Math.max(n, Number($<HTMLInputElement>("games").value) || 0));
      say(
        n > cores
          ? `This browser reports ${cores} cores, but ${n} threads run faster than ${cores}, so Threads is set to ${n}. Keep this tab in front.`
          : `This computer has about ${cores} cores to use.`,
      );
    });
  }
  if (!crossOriginIsolated) {
    say("This browser blocked shared memory for this page, so training can't use several cores. Try Chrome, Edge or Firefox.");
    $<HTMLButtonElement>("load-btn").disabled = true;
  }
  return true;
}

/* ---------------------------------------------------- site lookahead */

const lookText = (ms: number) => `${ms} ms a move`;

function showLookahead(ms: number | null): void {
  const slider = $<HTMLInputElement>("look");
  slider.max = String(LOOKAHEAD_STEPS.length - 1);
  if (ms == null) {
    slider.disabled = true;
    $("look-out").textContent = "Trainer busy";
    return;
  }
  const i = LOOKAHEAD_STEPS.indexOf(ms);
  slider.value = String(i < 0 ? 0 : i);
  slider.disabled = false;
  $("look-out").textContent = lookText(ms);
}

$("look").addEventListener("input", () => {
  $("look-out").textContent = lookText(LOOKAHEAD_STEPS[Number($<HTMLInputElement>("look").value)]);
});

$("look").addEventListener("change", async () => {
  const slider = $<HTMLInputElement>("look");
  const ms = LOOKAHEAD_STEPS[Number(slider.value)];
  slider.disabled = true;
  try {
    const r = await admin("lookahead", JSON.stringify({ ms }));
    if (!r.ok) throw new Error(await r.text());
    const st = (await r.json()) as { run?: { lookahead?: { ms: number } } | null };
    showLookahead(st.run?.lookahead?.ms ?? ms);
    say(`The bot on the site now thinks ${lookText(ms)}.`);
  } catch (err) {
    say(`Lookahead not changed: ${(err as Error).message}`);
    const c = await admin("check").then((x) => x.json()).catch(() => null);
    showLookahead((c as { lookahead: number | null } | null)?.lookahead ?? null);
  }
});

$("gate-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $<HTMLButtonElement>("gate-btn");
  btn.disabled = true;
  $("gate-out").textContent = "Checking";
  const ok = await unlock($<HTMLInputElement>("pw").value).catch(() => false);
  btn.disabled = false;
  $("gate-out").textContent = ok ? "" : "That password didn't work.";
});

if (password) void unlock(password).catch(() => {});

/* ---------------------------------------------------------- weights in */

/** Fetch one part of the champion, retrying a few times: a busy computer or network can drop one. */
async function fetchPart(url: string, i: number, total: number): Promise<ArrayBuffer> {
  let last = "";
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.arrayBuffer();
      last = `status ${r.status}`;
      if (r.status === 404) break; // the champion changed while downloading; retrying won't help
    } catch (err) {
      last = (err as Error).message || "network error";
    }
    await new Promise((res) => setTimeout(res, 500 * 2 ** attempt));
  }
  throw new Error(`Part ${i + 1} of ${total} would not download (${last}). Try Load champion again.`);
}

async function download(count: number): Promise<void> {
  let m: Manifest;
  try {
    m = (await (await fetch(`/api/weights/manifest?v=admin-${Date.now()}`, { cache: "no-store" })).json()) as Manifest;
  } catch {
    throw new Error("Could not reach the trainer to find the champion. Check the connection and try again.");
  }
  if (!m.ready) throw new Error("There is no champion yet.");
  const size = netSize(m.net);
  const base = new Float32Array(new SharedArrayBuffer(size * 4));
  if (m.fill) base.fill(m.fill);
  const queue = Array.from({ length: m.chunks }, (_, i) => i);
  let done = 0;
  const pull = async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      decodeChunk(await fetchPart(`/api/weights/${m.gen}/${i}`, i, m.chunks), base, i);
      done++;
      $("meter").style.transform = `scaleX(${done / m.chunks})`;
      say(`Downloading the champion, ${done} of ${m.chunks} parts`);
    }
  };
  await Promise.all([pull(), pull(), pull(), pull(), pull(), pull()]);
  models = [{ buf: base.buffer as SharedArrayBuffer, w: base, recent: [], test: null }];
  for (let k = 1; k < count; k++) {
    const buf = new SharedArrayBuffer(size * 4);
    const w = new Float32Array(buf);
    w.set(base);
    models.push({ buf, w, recent: [], test: null });
  }
  manifest = m;
  const rate = $<HTMLInputElement>("alpha");
  if (!rate.value) rate.value = String((m.record as { alpha?: number } | undefined)?.alpha ?? 0.05);
  const champ = m.record?.eval.avg;
  const mb = (size * 4 * count) / 1e6;
  $("panel-note").textContent = `${count === 1 ? "One model" : `${count} models`}, each starting from generation ${m.gen}. ${mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`} in memory.`;
  $("t-note").textContent = champ ? `Champion, generation ${m.gen}: ${n(champ)} on the same games.` : "";
}

function spawnWorkers(threads: number, games: number): Promise<void> {
  for (const w of workers) w.terminate();
  workers = [];
  const alpha = Number($<HTMLInputElement>("alpha").value);
  // Spread the games evenly over the models, then deal them out to the threads.
  const list: number[] = [];
  for (let g = 0; g < games; g++) list.push(g % models.length); // games may be 0: test-only threads
  const ready: Promise<void>[] = [];
  for (let t = 0; t < threads; t++) {
    const assign = list.filter((_, i) => i % threads === t);
    const w = new Worker("/admin/train-worker.js", { type: "module" });
    workers.push(w);
    ready.push(
      new Promise((res, rej) => {
        w.onmessage = (e) => {
          if (e.data.type === "ready") res();
          else if (e.data.type === "error") rej(new Error(e.data.message));
        };
      }),
    );
    w.postMessage({ type: "init", models: models.map((m) => m.buf), flag: flag.buffer, spec: manifest!.net, alpha, seed: (Math.random() * 2 ** 31) >>> 0, assign });
  }
  return Promise.all(ready).then(() => {});
}

/** The device settings the threads and GPU were last set up with. */
let applied = "";
const wanted = () => [chosenDevice(), num("threads", 1, 64, 4), num("games", 1, MAX_GAMES, 4), num("gpu-games", 64, 65536, 512)].join("|");

/**
 * Set up the CPU threads and the GPU for the device chosen now. Called when the
 * champion loads and again on Start if the choice changed since, so the toggle
 * always means what it shows. Model weights carry over untouched.
 */
async function setupDevice(): Promise<string> {
  const threads = num("threads", 1, 64, 4);
  // A thread with no game sits idle, so every thread gets at least one.
  const games = Math.min(MAX_GAMES, Math.max(models.length, threads, num("games", 1, MAX_GAMES, threads)));
  $<HTMLInputElement>("games").value = String(games);
  device = chosenDevice();
  gpu?.destroy();
  gpu = null;
  gpuBase = null;
  let gpuNote = "";
  if (device !== "cpu") {
    try {
      const n = Math.max(64, Math.min(65536, num("gpu-games", 64, 65536, 512)));
      gpuGames = n;
      gpu = await GpuTrainer.create(manifest!.net, n, gpuAlpha(Number($<HTMLInputElement>("alpha").value)));
      gpu.write(models[0].w);
      gpuBase = models[0].w.slice();
      gpuNote = ` GPU (${gpu.adapterName}): ${n} games.`;
    } catch (err) {
      device = "cpu";
      $<HTMLInputElement>("d-cpu").checked = true;
      gpuNote = ` The GPU could not start (${(err as Error).message}), so this trains on the CPU.`;
    }
  }
  // GPU only: the threads play no games, but stay to run the tests.
  await spawnWorkers(threads, device === "gpu" ? 0 : games);
  applied = wanted();
  const count = models.length;
  return (
    (device === "gpu"
      ? "Ready: GPU only, training model 1."
      : `Ready: ${count === 1 ? "one model" : `${count} models`}, ${games} games at once on ${threads} threads${device === "both" ? " plus the GPU on model 1" : ""}.`) + gpuNote
  );
}

$("load-btn").addEventListener("click", async () => {
  busy = true;
  setButtons();
  try {
    const count = num("models", 1, MAX_MODELS, 1);
    $<HTMLInputElement>("models").value = String(count);
    await download(count);
    const note = await setupDevice();
    totals = { moves: 0, games: 0, since: 0, sinceMoves: 0 };
    recent = [];
    untested = 0;
    renderRanking();
    say(note);
    $("bar-status").textContent = "Champion loaded";
  } catch (err) {
    say((err as Error).message);
  }
  busy = false;
  setButtons();
});

/* -------------------------------------------------------------- train */

function render(): void {
  const secs = (performance.now() - totals.since) / 1000;
  if (training && secs > 0.5) $("s-speed").innerHTML = `${n(totals.sinceMoves / secs)}<span class="u"> moves/s</span>`;
  $("s-moves").textContent = n(totals.moves);
  $("s-games").textContent = n(totals.games);
  if (recent.length) {
    const avg = recent.reduce((a, g) => a + g.score, 0) / recent.length;
    $("s-avg").innerHTML = `${n(avg)}<span class="u"> average</span>`;
    $("s-4096").textContent = pct(recent.filter((g) => g.maxTile >= 12).length / recent.length);
    $("s-8192").textContent = pct(recent.filter((g) => g.maxTile >= 13).length / recent.length);
  }
}

function startTraining(): void {
  training = true;
  totals.since = performance.now();
  totals.sinceMoves = 0;
  Atomics.store(flag, 0, 1);
  const alpha = Number($<HTMLInputElement>("alpha").value);
  if (gpu) {
    gpu.setAlpha(gpuAlpha(alpha));
    gpu.start();
    gpuTimer = window.setInterval(collectGpu, 500);
    // With both, fold the GPU's learning into model 1 every few seconds so the two train one model.
    if (device === "both") mergeTimer = window.setInterval(() => void merge(true), 5000);
  }
  threadsStopped = [];
  if (device !== "gpu") for (const w of workers) {
    // Made before the thread starts: a thread with no games stops at once, and
    // its "stopped" must not be missed.
    let stopped!: () => void;
    threadsStopped.push(new Promise<void>((res) => (stopped = res)));
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === "stopped") stopped();
      else if (m.type === "progress") {
        totals.moves += m.moves;
        totals.sinceMoves += m.moves;
        totals.games += m.games;
        untested += m.moves;
        for (const g of m.done as Played[]) {
          recent.push(g);
          const r = models[g.model]?.recent;
          if (r) {
            r.push(g);
            if (r.length > 200) r.splice(0, r.length - 200);
          }
        }
        if (recent.length > 500) recent = recent.slice(-500);
      } else if (m.type === "error") say(m.message);
    };
    w.postMessage({ type: "train", alpha });
  }
  $("train-btn").textContent = "Stop training";
  setButtons();
  $("bar-status").textContent = device === "gpu" ? "Training on the GPU" : device === "both" ? `Training on the GPU and ${workers.length} threads` : `Training on ${workers.length} threads`;
  say("Training. Leave this tab open; it slows down in the background.");
}

function collectGpu(): void {
  if (!gpu) return;
  const st = gpu.take();
  totals.moves += st.moves;
  totals.sinceMoves += st.moves;
  totals.games += st.games.length;
  untested += st.moves;
  for (const g of st.games) {
    const r = { score: g.score, maxTile: g.maxTile, moves: 0 };
    recent.push(r);
    models[0].recent.push(r);
  }
  if (recent.length > 500) recent = recent.slice(-500);
  if (models[0].recent.length > 200) models[0].recent.splice(0, models[0].recent.length - 200);
}

/** Pause the GPU, add what it learned to model 1, and hand it the merged weights. */
function merge(resume: boolean): Promise<void> {
  if (merging) return merging;
  merging = (async () => {
    if (!gpu || !gpuBase) return;
    await gpu.pause();
    collectGpu();
    const g = await gpu.read();
    const w = models[0].w;
    const base = gpuBase;
    for (let i = 0; i < w.length; i++) {
      w[i] += g[i] / SCALE - base[i];
      base[i] = w[i];
    }
    gpu.write(base);
    if (resume && training) gpu.start();
  })().finally(() => {
    merging = null;
  });
  return merging;
}

/** Stop every thread and wait until each one has left its loop. */
async function stopTraining(): Promise<void> {
  Atomics.store(flag, 0, 0);
  training = false;
  clearInterval(gpuTimer);
  clearInterval(mergeTimer);
  if (gpu) {
    if (merging) await merging;
    await merge(false);
  }
  // Threads finish their current slice within a fraction of a second; never let
  // a lost message leave the page stuck on "Training".
  await Promise.race([Promise.all(threadsStopped), new Promise((res) => setTimeout(res, 5000))]);
  threadsStopped = [];
  $("train-btn").textContent = "Start training";
  $("bar-status").textContent = "Training stopped";
  setButtons();
  render();
}

$("train-btn").addEventListener("click", async () => {
  if (busy) return;
  if (training) return void stopTraining().then(finish);
  if (wanted() !== applied) {
    busy = true;
    setButtons();
    try {
      say(await setupDevice());
    } catch (err) {
      say((err as Error).message);
      busy = false;
      setButtons();
      return;
    }
    busy = false;
  }
  startTraining();
});

setInterval(() => training && render(), 500);

/* --------------------------------------------------------------- test */

/** Play the trainer's 128 fixed test games with every model, spread over all threads. */
async function testAll(): Promise<void> {
  const seeds = Array.from({ length: DEFAULT_CONFIG.evalGames }, (_, i) => mixSeed(DEFAULT_CONFIG.seed, 7, i));
  const parts = 8;
  const tasks: { model: number; seeds: number[] }[] = [];
  models.forEach((_, model) => {
    for (let p = 0; p < parts; p++) tasks.push({ model, seeds: seeds.filter((_, i) => i % parts === p) });
  });
  const results: GameResult[][] = models.map(() => []);
  let done = 0;
  await Promise.all(
    workers.map(async (w) => {
      for (;;) {
        const k = tasks.length ? tasks.length - 1 : -1;
        if (k < 0) return;
        const task = tasks.pop()!;
        const out = await new Promise<GameResult[]>((res) => {
          w.onmessage = (e) => e.data.type === "eval" && res(e.data.results as GameResult[]);
          w.postMessage({ type: "eval", model: task.model, seeds: task.seeds, task: k });
        });
        results[task.model].push(...out);
        done++;
        $("meter").style.transform = `scaleX(${done / (models.length * parts)})`;
        say(`Testing ${models.length === 1 ? "the model" : `${models.length} models`} on the 128 test games, ${pct(done / (models.length * parts))}`);
      }
    }),
  );
  models.forEach((m, i) => (m.test = summarize(results[i])));
  untested = 0;
  renderRanking();
}

function best(): number {
  let b = 0;
  models.forEach((m, i) => {
    if ((m.test?.avg ?? -1) > (models[b].test?.avg ?? -1)) b = i;
  });
  return b;
}

/** Largest tile reached in any of the test games. */
function bestTile(t: EvalSummary): number {
  let tile = 0;
  for (const [k, v] of Object.entries(t.reach)) if (v > 0 && Number(k) > tile) tile = Number(k);
  return tile;
}

function tileText(t: EvalSummary): string {
  const tile = bestTile(t);
  return tile ? n(tile) : "under 1,024";
}

/** Top 10 models by test score. */
function renderRanking(): void {
  const list = $("ranking");
  const tested = models.map((m, i) => ({ i, t: m.test })).filter((x) => x.t) as { i: number; t: EvalSummary }[];
  if (!tested.length) {
    list.innerHTML = "";
    $("t-avg").textContent = "Not run";
    return;
  }
  tested.sort((a, b) => b.t.avg - a.t.avg);
  const champ = manifest?.record?.eval.avg ?? 0;
  const top = tested[0];
  $("t-avg").textContent = n(top.t.avg);
  $("t-note").textContent =
    `${models.length > 1 ? `Best of ${models.length} is model ${top.i + 1}. ` : ""}Median ${n(top.t.median)}, reached 8192 in ${pct(top.t.reach["8192"] ?? 0)}, best tile ${tileText(top.t)}. ` +
    (champ ? (top.t.avg > champ ? `Beats the champion's ${n(champ)}.` : `The champion has ${n(champ)}.`) : "");
  list.innerHTML = models.length > 1
    ? `<thead><tr><th scope="col">Model</th><th scope="col">Average</th><th scope="col">Best tile</th></tr></thead><tbody>` +
      tested
        .slice(0, 10)
        .map((x) => `<tr><td>Model ${x.i + 1}</td><td class="num">${n(x.t.avg)}</td><td class="num">${tileText(x.t)}</td></tr>`)
        .join("") +
      `</tbody>`
    : "";
}

$("test-btn").addEventListener("click", async () => {
  if (busy || training) return;
  busy = true;
  setButtons();
  await testAll();
  say("Test done.");
  busy = false;
  setButtons();
});

/** After training stops: test every model, then send the best if it beats the champion. */
async function finish(): Promise<void> {
  if (totals.moves === 0) return;
  busy = true;
  setButtons();
  await testAll();
  busy = false;
  setButtons();
  const b = best();
  const champ = manifest?.record?.eval.avg ?? 0;
  const score = models[b].test!.avg;
  if (score > champ) await send(b);
  else
    say(
      `${models.length > 1 ? `The best model scored ${n(score)}` : `It scored ${n(score)}`}, not more than the champion's ${n(champ)}, so nothing was sent. Keep training and stop again to retry.`,
    );
}

/* --------------------------------------------------------------- send */

$("send-btn").addEventListener("click", async () => {
  if (busy || training) return;
  if (untested > 0 || models.some((m) => !m.test)) {
    busy = true;
    setButtons();
    await testAll();
    busy = false;
  }
  await send(best());
});

/** Upload one model. The trainer keeps it only if it beats its champion. */
async function send(index: number): Promise<void> {
  if (busy || training || !manifest || !models[index]) return;
  busy = true;
  setButtons();
  const w = models[index].w;
  try {
    const begin = await admin("upload/begin");
    if (!begin.ok) throw new Error(`The trainer said: ${await begin.text()}`);
    const info = (await begin.json()) as { chunks: number; chunkFloats: number; net: string };
    if (info.net !== manifest.net.id || info.chunkFloats !== CHUNK_FLOATS) throw new Error("The trainer's network changed. Reload this page.");
    const queue = Array.from({ length: info.chunks }, (_, i) => i);
    let done = 0;
    const push = async () => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
        const bytes = encodeChunk(w, i, manifest!.fill);
        const r = await admin(`upload/chunk/${i}`, bytes.slice().buffer as ArrayBuffer, false);
        if (!r.ok) throw new Error(`Part ${i}: ${await r.text()}`);
        done++;
        $("meter").style.transform = `scaleX(${done / info.chunks})`;
        say(`Sending ${models.length > 1 ? `model ${index + 1}` : "the model"}, ${done} of ${info.chunks} parts`);
      }
    };
    await Promise.all([push(), push(), push()]);
    // Credit the trainer with the moves of the model that was sent.
    const share = 1 / models.length;
    const commit = await admin("upload/commit", JSON.stringify({ moves: Math.round(totals.moves * share), games: Math.round(totals.games * share) }));
    if (!commit.ok) throw new Error(`The trainer said: ${await commit.text()}`);
    say(`Sent ${models.length > 1 ? `model ${index + 1}` : "the model"}. The trainer is saving its own progress, then testing it on the same 128 games.`);
    totals.moves = 0;
    totals.games = 0;
    render();
    void watchVerdict(Date.now());
  } catch (err) {
    say((err as Error).message);
    await admin("upload/abort").catch(() => {});
  }
  busy = false;
  setButtons();
}

/** Poll the trainer until it has tested the upload, then say whether it was kept. */
async function watchVerdict(since: number): Promise<void> {
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 10_000));
    const st = (await (await fetch(`/api/status?x=${Date.now()}`, { cache: "no-store" })).json().catch(() => null)) as {
      browser?: { testing: { stage: string; progress: number } | null; last: { at: number; avg: number; champion: number; kept: boolean } | null };
    } | null;
    const b = st?.browser;
    if (!b) continue;
    if (b.last && b.last.at > since) {
      say(
        b.last.kept
          ? `Kept. It scored ${n(b.last.avg)} and beat the champion's ${n(b.last.champion)}. It is the new champion and the trainer continues from it.`
          : `Not kept. It scored ${n(b.last.avg)}; the champion has ${n(b.last.champion)}. The trainer carried on with its own.`,
      );
      if (b.last.kept && manifest?.record) manifest.record.eval.avg = b.last.avg;
      return;
    }
    if (b.testing) say(b.testing.stage === "cand-eval" ? `The trainer is testing it, ${pct(b.testing.progress)} of the games played.` : "The trainer is saving its own progress first.");
  }
}
