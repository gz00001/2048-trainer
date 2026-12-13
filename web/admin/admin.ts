/**
 * Admin page: trains the champion on every core of this computer, tests it on
 * the trainer's own 128 fixed games, and uploads the weights. The trainer then
 * tests them itself and makes them champion only if they win.
 */
import { CHUNK_FLOATS, decodeChunk, encodeChunk } from "../../src/core/codec.ts";
import { netSize, type NetSpec } from "../../src/core/ntuple.ts";
import { DEFAULT_CONFIG } from "../../src/core/run.ts";
import { mixSeed } from "../../src/core/rng.ts";
import { summarize, type GameResult } from "../../src/core/td.ts";

export {};

interface Manifest {
  ready: boolean;
  gen: number;
  net: NetSpec;
  chunks: number;
  chunkFloats: number;
  fill: number;
  record: { eval: { avg: number; games: number } } | null;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const fmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const n = (v: number) => fmt.format(Math.round(v));
const pct = (v: number) => `${Math.round(v * 100)}%`;

let password = sessionStorage.getItem("admin-pw") ?? "";
let manifest: Manifest | null = null;
let shared: SharedArrayBuffer | null = null;
let weights: Float32Array | null = null;
const flag = new Int32Array(new SharedArrayBuffer(4));
let workers: Worker[] = [];
let training = false;
let busy = false;
let totals = { moves: 0, games: 0, since: 0, sinceMoves: 0 };
let recent: GameResult[] = [];

function say(text: string): void {
  $("msg").textContent = text;
}

async function admin(action: string, body?: BodyInit, json = true): Promise<Response> {
  return fetch(`/api/admin/${action}`, {
    method: "POST",
    headers: { authorization: `Bearer ${password}`, ...(json && body ? { "content-type": "application/json" } : {}) },
    body,
  });
}

/* ------------------------------------------------------------- unlock */

async function unlock(pw: string): Promise<boolean> {
  password = pw;
  const r = await admin("check");
  if (!r.ok) return false;
  sessionStorage.setItem("admin-pw", pw);
  $("gate").hidden = true;
  $("panel").hidden = false;
  const info = (await r.json()) as { alpha: number | null };
  $<HTMLInputElement>("alpha").value = String(info.alpha ?? 0.025);
  $<HTMLInputElement>("threads").value = String(navigator.hardwareConcurrency || 4);
  $<HTMLInputElement>("games").value = String(navigator.hardwareConcurrency || 4);
  if (!crossOriginIsolated) {
    say("This browser blocked shared memory for this page, so training can't use several cores. Try Chrome, Edge or Firefox.");
    $<HTMLButtonElement>("load-btn").disabled = true;
  }
  return true;
}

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

async function download(): Promise<void> {
  const m = (await (await fetch(`/api/weights/manifest?v=admin-${Date.now()}`, { cache: "no-store" })).json()) as Manifest;
  if (!m.ready) throw new Error("There is no champion yet.");
  const size = netSize(m.net);
  shared = new SharedArrayBuffer(size * 4);
  weights = new Float32Array(shared);
  if (m.fill) weights.fill(m.fill);
  const queue = Array.from({ length: m.chunks }, (_, i) => i);
  let done = 0;
  const pull = async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      const r = await fetch(`/api/weights/${m.gen}/${i}`);
      if (!r.ok) throw new Error(`Part ${i} failed to download (${r.status}).`);
      decodeChunk(await r.arrayBuffer(), weights!, i);
      done++;
      $("meter").style.transform = `scaleX(${done / m.chunks})`;
      say(`Downloading the champion, ${done} of ${m.chunks} parts`);
    }
  };
  await Promise.all([pull(), pull(), pull(), pull(), pull(), pull()]);
  manifest = m;
  const champ = m.record?.eval.avg;
  $("panel-note").textContent = `Starting from generation ${m.gen}, ${(size * 4 / 1e6).toFixed(1)} MB.`;
  $("t-note").textContent = champ ? `Champion, generation ${m.gen}: ${n(champ)} on the same games.` : "";
}

function spawnWorkers(count: number): Promise<void> {
  for (const w of workers) w.terminate();
  workers = [];
  const alpha = Number($<HTMLInputElement>("alpha").value);
  const ready: Promise<void>[] = [];
  const total = Math.max(count, Math.min(500, Number($<HTMLInputElement>("games").value) || count));
  for (let k = 0; k < count; k++) {
    const share = Math.floor(total / count) + (k < total % count ? 1 : 0);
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
    w.postMessage({ type: "init", weights: shared, flag: flag.buffer, spec: manifest!.net, alpha, seed: (Math.random() * 2 ** 31) >>> 0, games: share });
  }
  return Promise.all(ready).then(() => {});
}

$("load-btn").addEventListener("click", async () => {
  const btn = $<HTMLButtonElement>("load-btn");
  btn.disabled = true;
  try {
    await download();
    const threads = Math.max(1, Math.min(64, Number($<HTMLInputElement>("threads").value) || 4));
    await spawnWorkers(threads);
    say(`Ready: ${$<HTMLInputElement>("games").value} games at once on ${threads} threads.`);
    $<HTMLButtonElement>("train-btn").disabled = false;
    $<HTMLButtonElement>("test-btn").disabled = false;
    $("bar-status").textContent = "Champion loaded";
  } catch (err) {
    say((err as Error).message);
    btn.disabled = false;
  }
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
  for (const w of workers) {
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === "progress") {
        totals.moves += m.moves;
        totals.sinceMoves += m.moves;
        totals.games += m.games;
        recent.push(...(m.done as GameResult[]));
        if (recent.length > 500) recent = recent.slice(-500);
      } else if (m.type === "error") say(m.message);
    };
    w.postMessage({ type: "train", alpha });
  }
  $("train-btn").textContent = "Stop training";
  $<HTMLButtonElement>("test-btn").disabled = true;
  $<HTMLButtonElement>("send-btn").disabled = true;
  $("bar-status").textContent = `Training on ${workers.length} threads`;
  say("Training. Leave this tab open; it slows down in the background.");
}

/** Stop every thread and wait until each one has left its loop. */
function stopTraining(): Promise<void> {
  Atomics.store(flag, 0, 0);
  training = false;
  return Promise.all(
    workers.map(
      (w) =>
        new Promise<void>((res) => {
          const prev = w.onmessage;
          w.onmessage = (e) => {
            prev?.call(w, e);
            if (e.data.type === "stopped") res();
          };
        }),
    ),
  ).then(() => {
    $("train-btn").textContent = "Start training";
    $<HTMLButtonElement>("test-btn").disabled = false;
    $<HTMLButtonElement>("send-btn").disabled = totals.moves === 0;
    $("bar-status").textContent = "Training stopped";
    say(`Stopped after ${n(totals.moves)} moves here.`);
    render();
  });
}

$("train-btn").addEventListener("click", () => {
  if (busy) return;
  if (training) void stopTraining().then(() => (totals.moves > 0 ? send() : undefined));
  else startTraining();
});

setInterval(() => training && render(), 500);

/* --------------------------------------------------------------- test */

$("test-btn").addEventListener("click", async () => {
  if (busy || training) return;
  busy = true;
  const btn = $<HTMLButtonElement>("test-btn");
  btn.disabled = true;
  $<HTMLButtonElement>("train-btn").disabled = true;
  say("Playing the 128 test games with no lookahead");
  const seeds = Array.from({ length: DEFAULT_CONFIG.evalGames }, (_, i) => mixSeed(DEFAULT_CONFIG.seed, 7, i));
  const parts = workers.map((_, k) => seeds.filter((_, i) => i % workers.length === k));
  const results = await Promise.all(
    workers.map(
      (w, k) =>
        new Promise<GameResult[]>((res) => {
          w.onmessage = (e) => e.data.type === "eval" && res(e.data.results as GameResult[]);
          w.postMessage({ type: "eval", seeds: parts[k] });
        }),
    ),
  );
  const ev = summarize(results.flat());
  const champ = manifest?.record?.eval.avg ?? 0;
  $("t-avg").textContent = n(ev.avg);
  $("t-note").textContent =
    `Median ${n(ev.median)}, reached 8192 in ${pct(ev.reach["8192"] ?? 0)}. ` +
    (champ ? (ev.avg > champ ? `Beats the champion's ${n(champ)}.` : `The champion has ${n(champ)}; keep training.`) : "");
  say("Test done.");
  btn.disabled = false;
  $<HTMLButtonElement>("train-btn").disabled = false;
  busy = false;
});

/* --------------------------------------------------------------- send */

$("send-btn").addEventListener("click", () => void send());

/** Upload the weights. The trainer keeps them only if they beat its champion. */
async function send(): Promise<void> {
  if (busy || training || !weights || !manifest) return;
  busy = true;
  const btn = $<HTMLButtonElement>("send-btn");
  btn.disabled = true;
  try {
    const begin = await admin("upload/begin");
    if (!begin.ok) throw new Error(`The trainer said: ${await begin.text()}`);
    const info = (await begin.json()) as { chunks: number; chunkFloats: number; net: string };
    if (info.net !== manifest.net.id || info.chunkFloats !== CHUNK_FLOATS) throw new Error("The trainer's network changed. Reload this page.");
    const queue = Array.from({ length: info.chunks }, (_, i) => i);
    let done = 0;
    const push = async () => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
        const bytes = encodeChunk(weights!, i, manifest!.fill);
        const r = await admin(`upload/chunk/${i}`, bytes.slice().buffer as ArrayBuffer, false);
        if (!r.ok) throw new Error(`Part ${i}: ${await r.text()}`);
        done++;
        $("meter").style.transform = `scaleX(${done / info.chunks})`;
        say(`Sending, ${done} of ${info.chunks} parts`);
      }
    };
    await Promise.all([push(), push(), push()]);
    const commit = await admin("upload/commit", JSON.stringify({ moves: totals.moves, games: totals.games }));
    if (!commit.ok) throw new Error(`The trainer said: ${await commit.text()}`);
    say("Sent. The trainer is saving its own progress, then testing yours on the same 128 games.");
    totals.moves = 0;
    totals.games = 0;
    render();
    void watchVerdict(Date.now());
  } catch (err) {
    say((err as Error).message);
    await admin("upload/abort").catch(() => {});
    btn.disabled = false;
  }
  busy = false;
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
          ? `Kept. Your model scored ${n(b.last.avg)} and beat the champion's ${n(b.last.champion)}. It is the new champion and the trainer continues from it.`
          : `Not kept. Your model scored ${n(b.last.avg)}; the champion has ${n(b.last.champion)}. The trainer carried on with its own.`,
      );
      return;
    }
    if (b.testing) say(b.testing.stage === "cand-eval" ? `The trainer is testing your model, ${pct(b.testing.progress)} of the games played.` : "The trainer is saving its own progress first.");
  }
}
