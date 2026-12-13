/**
 * Runs the champion in the browser: downloads its weights, owns the game,
 * and picks each move with expectimax search. Also runs benchmarks.
 */
import { canMove, maxExp, move, newGame, spawn, tileValue } from "../src/core/board.ts";
import { decodeChunk } from "../src/core/codec.ts";
import { NTupleNet, netSize, stageSize, type NetSpec } from "../src/core/ntuple.ts";
import { Rng } from "../src/core/rng.ts";
import { Searcher } from "../src/core/search.ts";

interface Manifest {
  ready: boolean;
  gen: number;
  net: NetSpec;
  chunks: number;
  chunkFloats: number;
  fill: number;
}

type In =
  | { type: "load"; hint: number }
  | { type: "new"; seed: number }
  | { type: "step"; timeMs: number }
  | { type: "bench"; games: number; timeMs: number; seed: number };

const post = (msg: unknown, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer);

let net: NTupleNet | null = null;
let searcher: Searcher | null = null;
let gen = 0;
/** Chunks of the later stages still to fetch, and the tile exponent that triggers it. */
let rest: { gen: number; from: number; to: number; at: number; chunkFloats: number; w: Float32Array } | null = null;
let restLoading: Promise<void> | null = null;

/** Fetch the later stages' tables. Until they land, those boards use the first stage's copy. */
function loadRest(): Promise<void> {
  if (!rest) return Promise.resolve();
  if (restLoading) return restLoading;
  const r0 = rest;
  const queue = Array.from({ length: r0.to - r0.from }, (_, i) => r0.from + i);
  const worker = async () => {
    const tmp = new Float32Array(r0.chunkFloats);
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      const res = await fetch(`/api/weights/${r0.gen}/${i}`);
      if (!res.ok) throw new Error(`chunk ${i}: ${res.status}`);
      // Decode aside, then copy in whole, so search never sees half a chunk.
      const n = decodeChunk(await res.arrayBuffer(), tmp, 0);
      r0.w.set(tmp.subarray(0, n), i * r0.chunkFloats);
    }
  };
  restLoading = Promise.all([worker(), worker()])
    .then(() => {
      if (rest === r0) rest = null;
    })
    .catch(() => {})
    .finally(() => {
      restLoading = null;
    });
  return restLoading;
}

const board = new Uint8Array(16);
const after = new Uint8Array(16);
let rng = new Rng(1);
let score = 0;
let moves = 0;
let over = false;

/** hint: the champion generation the page expects; it keys the edge cache, so a new champion is never hidden by a stale manifest. */
async function load(hint: number): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`/api/weights/manifest?v=${hint}${attempt ? `-${attempt}` : ""}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`manifest ${res.status}`);
    const m = (await res.json()) as Manifest;
    if (!m.ready) {
      post({ type: "none" });
      return;
    }
    if (net && gen === m.gen) {
      post({ type: "ready", gen });
      return;
    }
    const size = netSize(m.net);
    const w = new Float32Array(size);
    if (m.fill) w.fill(m.fill);
    // Load the first stage now. Later stages start as copies of it and are
    // fetched only when a game gets close to needing them.
    const stages = m.net.stages ?? [];
    const per = stages.length ? stageSize(m.net) : size;
    const first = Math.ceil(per / m.chunkFloats);
    let done = 0;
    let stale = false;
    const queue = Array.from({ length: Math.min(first, m.chunks) }, (_, i) => i);
    const worker = async () => {
      for (let i = queue.shift(); i !== undefined && !stale; i = queue.shift()) {
        const r = await fetch(`/api/weights/${m.gen}/${i}`);
        if (r.status === 410) {
          stale = true;
          return;
        }
        if (!r.ok) throw new Error(`chunk ${i}: ${r.status}`);
        decodeChunk(await r.arrayBuffer(), w, i);
        post({ type: "progress", done: ++done, total: Math.min(first, m.chunks) });
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (stale) continue; // a newer champion landed mid-download
    for (let k = 1; k <= stages.length; k++) w.copyWithin(k * per, 0, per);
    rest = stages.length ? { gen: m.gen, from: Math.floor(per / m.chunkFloats), to: m.chunks, at: stages[0] - 1, chunkFloats: m.chunkFloats, w } : null;
    net = new NTupleNet(m.net, w);
    searcher = new Searcher(net, 20);
    gen = m.gen;
    post({ type: "ready", gen });
    return;
  }
  throw new Error("the champion kept changing during download");
}

function state(extra: Record<string, unknown> = {}) {
  return { type: "state", board: Array.from(board), score, moves, maxTile: tileValue(maxExp(board)), over, ...extra };
}

function start(seed: number): void {
  rng = new Rng(seed);
  newGame(board, rng);
  score = 0;
  moves = 0;
  over = !canMove(board);
  searcher?.clear();
  post(state({ fresh: true }));
}

function step(timeMs: number): void {
  if (!searcher || over) return;
  const t0 = performance.now();
  const r = searcher.search(board, { maxDepth: 7, timeMs });
  if (r.dir < 0) {
    over = true;
    post(state({ dir: -1 }));
    return;
  }
  const before = Array.from(board);
  score += move(board, r.dir, after);
  board.set(after);
  let spawnAt = -1;
  const empty: number[] = [];
  for (let i = 0; i < 16; i++) if (board[i] === 0) empty.push(i);
  if (spawn(board, rng)) for (const i of empty) if (board[i] !== 0) spawnAt = i;
  moves++;
  over = !canMove(board);
  if (rest && maxExp(board) >= rest.at) void loadRest();
  post(state({ before, dir: r.dir, values: r.values, depth: r.depth, nodes: r.nodes, ms: performance.now() - t0, spawnAt }));
}

function bench(games: number, timeMs: number, seed: number): void {
  if (!searcher) return;
  const b = new Uint8Array(16);
  const a = new Uint8Array(16);
  const results: { score: number; tile: number }[] = [];
  for (let g = 0; g < games; g++) {
    const r = new Rng(seed + g * 7919);
    newGame(b, r);
    let s = 0;
    searcher.clear();
    for (;;) {
      const res = searcher.search(b, { maxDepth: 7, timeMs });
      if (res.dir < 0) break;
      s += move(b, res.dir, a);
      b.set(a);
      spawn(b, r);
    }
    results.push({ score: s, tile: tileValue(maxExp(b)) });
    post({ type: "bench", done: g + 1, games, results });
  }
}

self.onmessage = (e: MessageEvent<In>) => {
  const m = e.data;
  try {
    if (m.type === "load") load(m.hint).catch((err) => post({ type: "error", message: String(err?.message ?? err) }));
    else if (m.type === "new") start(m.seed);
    else if (m.type === "step") step(m.timeMs);
    else if (m.type === "bench") void loadRest().then(() => bench(m.games, m.timeMs, m.seed));
  } catch (err) {
    post({ type: "error", message: String((err as Error)?.message ?? err) });
  }
};
