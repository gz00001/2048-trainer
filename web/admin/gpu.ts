/**
 * GPU training for the admin page (WebGPU). Thousands of games run at once,
 * one per GPU thread, all training one copy of the network held on the GPU.
 *
 * Differences from the CPU learner, forced by the GPU:
 * - Weights are fixed-point integers (value * SCALE), because GPU atomics only
 *   add integers. Updates use atomicAdd, so threads never lose each other's work.
 * - Learning is online afterstate TD(0) (Szubert & Jaskowski 2014): each move
 *   updates the previous afterstate toward reward + value of the new one. No
 *   per-game history is kept, which the GPU has no room for.
 * - Tile exponents are capped at 15 (a 32768 tile), as the network already does.
 *
 * The page merges the GPU's learning into its own copy every few seconds:
 * weights += (gpu - base), so CPU and GPU can train the same model together.
 */
import type { NetSpec } from "../../src/core/ntuple.ts";
import { netSize, stageSize, symmetries } from "../../src/core/ntuple.ts";

export const SCALE = 16384;
const RING = 4096;
const WG = 64;

const LINE: number[] = [];
for (let d = 0; d < 4; d++)
  for (let l = 0; l < 4; l++)
    for (let k = 0; k < 4; k++) {
      // Same layout as board.ts: up, right, down, left; k = 0 at the edge tiles slide toward.
      LINE.push([k * 4 + l, l * 4 + (3 - k), (3 - k) * 4 + l, l * 4 + k][d]);
    }

function shader(len: number): string {
  return /* wgsl */ `
struct Params { games: u32, steps: u32, alphaFS: f32, stageSize: u32, stageAt: u32, staged: u32, F: u32, seed: u32 }
@group(0) @binding(0) var<storage, read_write> W: array<atomic<i32>>;
@group(0) @binding(1) var<storage, read_write> G: array<u32>;
@group(0) @binding(2) var<storage, read> POS: array<u32>;
@group(0) @binding(3) var<storage, read> FOFF: array<u32>;
@group(0) @binding(4) var<storage, read_write> S: array<atomic<u32>>;
@group(0) @binding(5) var<uniform> P: Params;

var<private> LINE: array<u32, 64> = array<u32, 64>(${LINE.join(", ")});
const SCALE: f32 = ${SCALE}.0;
const LEN: u32 = ${len}u;
const RING: u32 = ${RING}u;

fn rnd(s: ptr<function, u32>) -> u32 {
  var x = *s;
  x ^= x << 13u; x ^= x >> 17u; x ^= x << 5u;
  *s = x;
  return x;
}

fn base(b: ptr<function, array<u32, 16>>) -> u32 {
  if (P.staged == 0u) { return 0u; }
  var m = 0u;
  for (var i = 0u; i < 16u; i++) { m = max(m, (*b)[i]); }
  return select(0u, P.stageSize, m >= P.stageAt);
}

fn index(b: ptr<function, array<u32, 16>>, f: u32) -> u32 {
  var idx = 0u;
  let p = f * LEN;
  for (var k = 0u; k < LEN; k++) { idx = (idx << 4u) | (*b)[POS[p + k]]; }
  return FOFF[f] + idx;
}

fn value(b: ptr<function, array<u32, 16>>) -> f32 {
  let o = base(b);
  var s = 0.0;
  for (var f = 0u; f < P.F; f++) { s += f32(atomicLoad(&W[o + index(b, f)])); }
  return s / SCALE;
}

fn update(b: ptr<function, array<u32, 16>>, err: f32) {
  let d = i32(round(clamp(err * P.alphaFS, -1.0e9, 1.0e9)));
  if (d == 0) { return; }
  let o = base(b);
  for (var f = 0u; f < P.F; f++) { atomicAdd(&W[o + index(b, f)], d); }
}

// Slide board b in direction d into a. Returns the merge reward, or -1 if nothing moved.
fn slide(b: ptr<function, array<u32, 16>>, d: u32, a: ptr<function, array<u32, 16>>) -> i32 {
  var reward = 0i;
  var moved = false;
  for (var l = 0u; l < 4u; l++) {
    var o = array<u32, 4>(0u, 0u, 0u, 0u);
    var w = 0u;
    var pending = 0u;
    for (var k = 0u; k < 4u; k++) {
      let v = (*b)[LINE[(d * 4u + l) * 4u + k]];
      if (v == 0u) { continue; }
      if (pending == v) {
        o[w] = min(v + 1u, 15u);
        w++;
        reward += i32(1u << (v + 1u));
        pending = 0u;
      } else {
        if (pending != 0u) { o[w] = pending; w++; }
        pending = v;
      }
    }
    if (pending != 0u) { o[w] = pending; w++; }
    for (var k = 0u; k < 4u; k++) {
      let c = LINE[(d * 4u + l) * 4u + k];
      if ((*b)[c] != o[k]) { moved = true; }
      (*a)[c] = o[k];
    }
  }
  return select(-1i, reward, moved);
}

fn spawn(b: ptr<function, array<u32, 16>>, s: ptr<function, u32>) {
  var n = 0u;
  for (var i = 0u; i < 16u; i++) { if ((*b)[i] == 0u) { n++; } }
  if (n == 0u) { return; }
  var k = rnd(s) % n;
  let v = select(1u, 2u, rnd(s) % 10u == 0u);
  for (var i = 0u; i < 16u; i++) {
    if ((*b)[i] == 0u) {
      if (k == 0u) { (*b)[i] = v; return; }
      k--;
    }
  }
}

fn unpack(lo: u32, hi: u32) -> array<u32, 16> {
  var b: array<u32, 16>;
  for (var i = 0u; i < 8u; i++) { b[i] = (lo >> (i * 4u)) & 15u; b[i + 8u] = (hi >> (i * 4u)) & 15u; }
  return b;
}

fn packLo(b: ptr<function, array<u32, 16>>) -> u32 {
  var x = 0u;
  for (var i = 0u; i < 8u; i++) { x |= (*b)[i] << (i * 4u); }
  return x;
}

fn packHi(b: ptr<function, array<u32, 16>>) -> u32 {
  var x = 0u;
  for (var i = 0u; i < 8u; i++) { x |= (*b)[i + 8u] << (i * 4u); }
  return x;
}

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = id.x;
  if (g >= P.games) { return; }
  let o = g * 8u;
  var b = unpack(G[o], G[o + 1u]);
  var plo = G[o + 2u];
  var phi = G[o + 3u];
  var flags = G[o + 4u];
  var rng = G[o + 5u];
  var score = G[o + 6u];
  var top = G[o + 7u];
  if (rng == 0u) { rng = ((g + 1u) * 2654435761u) ^ P.seed; if (rng == 0u) { rng = 1u; } }
  var moves = 0u;

  for (var s = 0u; s < P.steps; s++) {
    if ((flags & 2u) == 0u) {
      for (var i = 0u; i < 16u; i++) { b[i] = 0u; }
      spawn(&b, &rng);
      spawn(&b, &rng);
      flags = 2u;
      score = 0u;
      top = 0u;
    }
    var best = -1.0e30;
    var bestR = 0i;
    var after: array<u32, 16>;
    var found = false;
    for (var d = 0u; d < 4u; d++) {
      var a: array<u32, 16>;
      let r = slide(&b, d, &a);
      if (r < 0i) { continue; }
      let v = f32(r) + value(&a);
      if (v > best) { best = v; bestR = r; after = a; found = true; }
    }
    if (!found) {
      if ((flags & 1u) != 0u) {
        var p = unpack(plo, phi);
        update(&p, -value(&p));
      }
      for (var i = 0u; i < 16u; i++) { top = max(top, b[i]); }
      let slot = atomicAdd(&S[2], 1u);
      if (slot < RING) {
        atomicStore(&S[4u + slot * 2u], score);
        atomicStore(&S[5u + slot * 2u], top);
      }
      atomicAdd(&S[1], 1u);
      flags = 0u;
      continue;
    }
    if ((flags & 1u) != 0u) {
      var p = unpack(plo, phi);
      update(&p, best - value(&p));
    }
    plo = packLo(&after);
    phi = packHi(&after);
    flags = flags | 1u;
    score += u32(bestR);
    b = after;
    spawn(&b, &rng);
    moves++;
  }
  atomicAdd(&S[0], moves);
  G[o] = packLo(&b);
  G[o + 1u] = packHi(&b);
  G[o + 2u] = plo;
  G[o + 3u] = phi;
  G[o + 4u] = flags;
  G[o + 5u] = rng;
  G[o + 6u] = score;
  G[o + 7u] = top;
}
`;
}

export interface GpuStats {
  moves: number;
  games: { score: number; maxTile: number }[];
}

export class GpuTrainer {
  private running = false;
  private loop: Promise<void> | null = null;
  private pending: GpuStats = { moves: 0, games: [] };
  readonly adapterName: string;

  private device: GPUDevice;
  private pipeline: GPUComputePipeline;
  private bind: GPUBindGroup;
  private weights: GPUBuffer;
  private stats: GPUBuffer;
  private params: GPUBuffer;
  private readback: GPUBuffer;
  private size: number;
  private games: number;
  private steps: number;

  private constructor(o: {
    device: GPUDevice; pipeline: GPUComputePipeline; bind: GPUBindGroup; weights: GPUBuffer; stats: GPUBuffer;
    params: GPUBuffer; readback: GPUBuffer; size: number; games: number; steps: number; name: string;
  }) {
    this.device = o.device;
    this.pipeline = o.pipeline;
    this.bind = o.bind;
    this.weights = o.weights;
    this.stats = o.stats;
    this.params = o.params;
    this.readback = o.readback;
    this.size = o.size;
    this.games = o.games;
    this.steps = o.steps;
    this.adapterName = o.name;
  }

  static async create(spec: NetSpec, games: number, alpha: number): Promise<GpuTrainer> {
    if (!navigator.gpu) throw new Error("This browser has no WebGPU.");
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("No GPU is available to this browser.");
    const size = netSize(spec);
    const bytes = size * 4;
    if (bytes > adapter.limits.maxStorageBufferBindingSize) throw new Error("The GPU can't hold this network in one buffer.");
    const device = await adapter.requestDevice({
      requiredLimits: { maxStorageBufferBindingSize: bytes, maxBufferSize: bytes },
    });
    const len = spec.tuples[0].length;
    if (!spec.tuples.every((t) => t.length === len)) throw new Error("GPU training needs tuples of one length.");
    if ((spec.stages?.length ?? 0) > 1) throw new Error("GPU training supports at most two stages.");

    const pos: number[] = [];
    const foff: number[] = [];
    let off = 0;
    for (const t of spec.tuples) {
      for (const sym of symmetries(t)) {
        pos.push(...sym);
        foff.push(off);
      }
      off += 16 ** t.length;
    }
    const F = foff.length;

    const usage = GPUBufferUsage;
    const mk = (n: number, u: number) => device.createBuffer({ size: Math.ceil(n / 4) * 4, usage: u });
    const weights = mk(bytes, usage.STORAGE | usage.COPY_DST | usage.COPY_SRC);
    const state = mk(games * 8 * 4, usage.STORAGE | usage.COPY_DST);
    device.queue.writeBuffer(state, 0, new Uint32Array(games * 8));
    const posBuf = mk(pos.length * 4, usage.STORAGE | usage.COPY_DST);
    device.queue.writeBuffer(posBuf, 0, new Uint32Array(pos));
    const foffBuf = mk(F * 4, usage.STORAGE | usage.COPY_DST);
    device.queue.writeBuffer(foffBuf, 0, new Uint32Array(foff));
    const statsBytes = (4 + RING * 2) * 4;
    const stats = mk(statsBytes, usage.STORAGE | usage.COPY_DST | usage.COPY_SRC);
    device.queue.writeBuffer(stats, 0, new Uint32Array(4 + RING * 2));
    const params = mk(32, usage.UNIFORM | usage.COPY_DST);
    const readback = mk(statsBytes, usage.MAP_READ | usage.COPY_DST);

    const module = device.createShaderModule({ code: shader(len) });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === "error");
    if (errors.length) throw new Error(`GPU shader: ${errors.map((e) => `${e.lineNum}: ${e.message}`).join("; ")}`);
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const bind = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [weights, state, posBuf, foffBuf, stats, params].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });

    const t = new GpuTrainer({ device, pipeline, bind, weights, stats, params, readback, size, games, steps: 16, name: adapter.info?.description || adapter.info?.vendor || "GPU" });
    t.setParams(alpha, stageSize(spec), spec.stages?.[0] ?? 99, (spec.stages?.length ?? 0) > 0, F);
    return t;
  }

  private setParams(alpha: number, stage: number, stageAt: number, staged: boolean, F: number): void {
    const buf = new ArrayBuffer(32);
    const u = new Uint32Array(buf);
    const f = new Float32Array(buf);
    u[0] = this.games;
    u[1] = this.steps;
    f[2] = (alpha / F) * SCALE;
    u[3] = stage;
    u[4] = stageAt;
    u[5] = staged ? 1 : 0;
    u[6] = F;
    u[7] = (Math.random() * 2 ** 32) >>> 0;
    this.device.queue.writeBuffer(this.params, 0, buf);
    this.alpha = alpha;
    this.F = F;
    this.stage = stage;
    this.stageAt = stageAt;
    this.staged = staged;
  }
  private alpha = 0;
  private F = 0;
  private stage = 0;
  private stageAt = 0;
  private staged = false;

  setAlpha(alpha: number): void {
    this.setParams(alpha, this.stage, this.stageAt, this.staged, this.F);
  }

  /** Load float weights onto the GPU as fixed point. */
  write(w: Float32Array): void {
    const out = new Int32Array(this.size);
    for (let i = 0; i < out.length; i++) {
      const v = Math.round(w[i] * SCALE);
      out[i] = v > 2147483647 ? 2147483647 : v < -2147483648 ? -2147483648 : v;
    }
    this.device.queue.writeBuffer(this.weights, 0, out);
  }

  /** Read the GPU's weights back as fixed point. Call while paused. */
  async read(): Promise<Int32Array> {
    const bytes = this.size * 4;
    const rb = this.device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.weights, 0, rb, 0, bytes);
    this.device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const out = new Int32Array(rb.getMappedRange().slice(0));
    rb.unmap();
    rb.destroy();
    return out;
  }

  /** Moves and finished games since the last call. */
  take(): GpuStats {
    const s = this.pending;
    this.pending = { moves: 0, games: [] };
    return s;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  /** Stop dispatching and wait for the GPU to finish what it has. */
  async pause(): Promise<void> {
    this.running = false;
    await this.loop;
    this.loop = null;
  }

  private async run(): Promise<void> {
    const groups = Math.ceil(this.games / WG);
    let lastPoll = performance.now();
    while (this.running) {
      const enc = this.device.createCommandEncoder();
      for (let k = 0; k < 4; k++) {
        const pass = enc.beginComputePass();
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, this.bind);
        pass.dispatchWorkgroups(groups);
        pass.end();
      }
      this.device.queue.submit([enc.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      if (performance.now() - lastPoll > 250) {
        await this.poll();
        lastPoll = performance.now();
      }
    }
    await this.poll();
  }

  private async poll(): Promise<void> {
    const bytes = (4 + RING * 2) * 4;
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.stats, 0, this.readback, 0, bytes);
    this.device.queue.submit([enc.finish()]);
    this.device.queue.writeBuffer(this.stats, 0, new Uint32Array(4));
    await this.readback.mapAsync(GPUMapMode.READ);
    const s = new Uint32Array(this.readback.getMappedRange().slice(0));
    this.readback.unmap();
    this.pending.moves += s[0];
    const n = Math.min(s[2], RING);
    for (let i = 0; i < n; i++) this.pending.games.push({ score: s[4 + i * 2], maxTile: s[5 + i * 2] });
  }

  destroy(): void {
    this.running = false;
    this.device.destroy();
  }
}
