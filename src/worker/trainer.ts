/**
 * The trainer Durable Object. It keeps the network in memory and trains it in
 * short alarm-driven slices: on the Workers Free plan every invocation gets
 * about 10 ms of CPU, so each alarm does ~5 ms of work and schedules the next.
 * Alarms are spread across the UTC day so the account stays under the budget.
 *
 * Weights live in two storage slots. The champion's slot is never written
 * while it is the champion; every other save goes to the other slot. If the
 * object is evicted mid-save, it resumes from whichever slot is intact.
 */
import { DurableObject } from "cloudflare:workers";
import { chunkCount, decodeChunk, encodeChunk, CHUNK_FLOATS } from "../core/codec.ts";
import { NETS, NTupleNet, netSize, stageSize } from "../core/ntuple.ts";
import { DEFAULT_CONFIG, LOOKAHEAD_STEPS, TrainingRun, evalSeeds, type GenRecord, type RunConfig, type RunState } from "../core/run.ts";
import { Evaluator, summarize } from "../core/td.ts";
import { PLANS, budget, fetchAccountUsage, freshUsage, utcDay, type Plan, type PlanLimits, type Usage } from "./governor.ts";

export interface Env {
  TRAINER: DurableObjectNamespace<Trainer>;
  ASSETS: Fetcher;
  PLAN?: string;
  BUDGET_FRACTION?: string;
  /** Fixed work units per alarm; overrides the default and any measurement. */
  UNITS?: string;
  ADMIN_TOKEN?: string;
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  /** Separate secret for /api/admin/reset, which wipes all weights. Unset: reset is off. */
  RESET_TOKEN?: string;
}

interface Slots {
  net: string;
  fill: number;
  chunks: number;
  /** Slot to resume training from. */
  latest: number | null;
  champion: number | null;
  championGen: number | null;
}

interface Control {
  paused: boolean;
  fraction: number | null;
}

type Mode = "boot" | "migrate" | "init" | "load" | "ready" | "save" | "sleep" | "cand-load" | "cand-eval";

/** Save progress at least this often, so an eviction loses little. */
const INTERIM_SAVE_MS = 30 * 60_000;
/**
 * Work units per alarm on the free plan. The Workers clock does not advance
 * during synchronous work, so the trainer cannot time itself there; this is
 * sized from Cloudflare's own CPU numbers: 2,400 units averaged about 3 ms of
 * CPU per invocation (Dec 2026, no CPU errors), so 5,000 lands near 6 ms and
 * leaves room under the 10 ms limit for saves and garbage collection. At
 * 5,000 Cloudflare measured p50 5.7 ms and p99 10.4 ms (no CPU errors). The
 * learner's update then got ~9% cheaper per unit (NTupleNet.learn), so 5,400
 * keeps the same CPU per alarm and turns the saving into moves.
 * Override with the UNITS variable.
 */
const FREE_UNITS = 5_400;
const FILL_PER_STEP = 1 << 21;
const LOAD_PER_STEP = 3;
const SAVE_PER_STEP = 2;
/** Chunk rows copied per step while upgrading a net to more stages. */
const MIGRATE_PER_STEP = 2;

/**
 * True if weights of net `from` can become net `to` by copying its tables into
 * every new stage: same tuples, and `from` has fewer stages. The copy plays
 * exactly like the original, so the champion and its scores stay valid.
 */
function upgradable(from: string, to: string): boolean {
  const a = NETS[from];
  const b = NETS[to];
  if (!a || !b || from === to) return false;
  if (JSON.stringify(a.tuples) !== JSON.stringify(b.tuples)) return false;
  return (a.stages?.length ?? 0) === 0 && (b.stages?.length ?? 0) > 0;
}

export class Trainer extends DurableObject<Env> {
  private sql: SqlStorage;
  private planName: Plan;
  private plan: PlanLimits;
  private control: Control = { paused: false, fraction: null };
  private usage: Usage = freshUsage();
  private slots: Slots | null = null;
  private config: RunConfig = DEFAULT_CONFIG;
  private championRec: GenRecord | null = null;

  private run: TrainingRun | null = null;
  private weights: Float32Array | null = null;
  private mode: Mode = "boot";
  private cursor = 0;
  private saving: { slot: number; interim: boolean; rec: GenRecord | null; state: RunState } | null = null;
  private lastSaveAt = Date.now();
  /** Weights arriving from the admin page: slot being written and chunks received. */
  private upload: { slot: number; got: Set<number>; startedAt: number } | null = null;
  /** Uploaded weights waiting to be tested against the champion (persisted as "candidate"). */
  private cand: { slot: number; moves: number; games: number } | null = null;
  private candEval: Evaluator | null = null;
  private candResult: { at: number; avg: number; champion: number; kept: boolean } | null = null;

  private units = 400;
  private unitsPerMs = 0;
  /** Pieces of work, and how many of them saw the clock move (it often does not in Workers). */
  private clock = { pieces: 0, ticked: 0 };
  private avgAlarmMs = 8;
  private intervalMs = 1000;
  private nextAlarmAt = 0;
  private usageSavedAt = 0;
  private othersCheckedAt = 0;
  private bootAt = Date.now();
  private rate = { t: Date.now(), moves: 0, mps: 0, gph: 0, games: 0 };
  private events: Array<{ t: number; msg: string }> = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.planName = env.PLAN === "paid" ? "paid" : "free";
    this.plan = PLANS[this.planName];
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS weights (slot INTEGER NOT NULL, chunk INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (slot, chunk))");
      this.sql.exec("CREATE TABLE IF NOT EXISTS gens (gen INTEGER PRIMARY KEY, rec TEXT NOT NULL)");
      const usage = this.kvGet<Usage>("usage");
      this.usage = usage && usage.day === utcDay() ? usage : freshUsage();
      this.control = this.kvGet<Control>("control") ?? this.control;
      this.slots = this.kvGet<Slots>("slots");
      this.config = { ...DEFAULT_CONFIG, ...(this.kvGet<Partial<RunConfig>>("config") ?? {}) };
      // A saved config on an older single-stage net follows the default's upgrade.
      if (upgradable(this.config.net, DEFAULT_CONFIG.net)) this.config.net = DEFAULT_CONFIG.net;
      this.cand = this.kvGet<{ slot: number; moves: number; games: number }>("candidate");
      this.candResult = this.kvGet("candidateResult");
      if (this.slots?.championGen != null) {
        const row = this.q("SELECT rec FROM gens WHERE gen = ?", this.slots.championGen)[0];
        this.championRec = row ? (JSON.parse(row.rec as string) as GenRecord) : null;
      }
    });
  }

  // ---------------------------------------------------------------- storage

  private q(query: string, ...params: SqlStorageValue[]): Record<string, SqlStorageValue>[] {
    const cur = this.sql.exec(query, ...params);
    const rows = cur.toArray();
    this.usage.rowsRead += cur.rowsRead;
    this.usage.rowsWritten += cur.rowsWritten;
    return rows;
  }

  private kvGet<T>(k: string): T | null {
    const r = this.q("SELECT v FROM kv WHERE k = ?", k)[0];
    return r ? (JSON.parse(r.v as string) as T) : null;
  }

  private kvPut(k: string, v: unknown): void {
    this.q("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", k, JSON.stringify(v));
  }

  private log(msg: string): void {
    this.events.push({ t: Date.now(), msg });
    if (this.events.length > 40) this.events.shift();
    console.log(msg);
  }

  private get fraction(): number {
    const f = this.control.fraction ?? Number(this.env.BUDGET_FRACTION ?? "0.8");
    return Math.min(0.95, Math.max(0.01, Number.isFinite(f) ? f : 0.8));
  }

  private rollDay(now = Date.now()): void {
    const day = utcDay(now);
    if (this.usage.day !== day) {
      this.log(`new UTC day ${day}; yesterday ${this.usage.alarms} alarms, ${this.usage.doRequests} requests`);
      this.usage = freshUsage(day);
      if (this.mode === "sleep") this.mode = this.run ? "ready" : "boot";
    }
  }

  // ---------------------------------------------------------------- alarm loop

  async alarm(): Promise<void> {
    const t0 = Date.now();
    this.rollDay(t0);
    this.usage.alarms++;
    this.usage.doRequests++;
    this.usage.rowsWritten++; // setAlarm below
    try {
      await this.tick(t0);
    } catch (e) {
      this.log(`error: ${(e as Error).stack ?? e}`);
    }
    await this.scheduleNext(t0);
  }

  private async scheduleNext(t0: number): Promise<void> {
    const now = Date.now();
    const wall = Math.max(1, now - t0);
    this.usage.activeMs += wall + 1;
    this.avgAlarmMs = this.avgAlarmMs * 0.98 + wall * 0.02;
    if (this.control.paused) return;

    const reserve = {
      rows: (this.slots?.chunks ?? 40) * 3 + 50,
      requests: Math.max(500, this.usage.apiRequests * 1.2),
    };
    const b = budget(this.plan, this.fraction, this.usage, this.avgAlarmMs, reserve, now);
    this.intervalMs = b.intervalMs;
    if (b.exhausted) {
      if (this.mode === "save") {
        // Finish the checkpoint; the reserve covers it.
        this.intervalMs = Math.max(250, this.plan.minIntervalMs);
      } else if (this.mode === "ready" && this.run?.phase === "train" && this.movedSinceSave() > 0) {
        // Out of budget: checkpoint first, then sleep.
        this.beginSave(true);
        this.intervalMs = Math.max(250, this.plan.minIntervalMs);
      } else {
        if (this.mode !== "sleep") this.log("daily budget reached; sleeping until 00:00 UTC");
        this.mode = "sleep";
        this.intervalMs = b.intervalMs + 30_000;
      }
    }
    this.nextAlarmAt = now + this.intervalMs;
    await this.ctx.storage.setAlarm(this.nextAlarmAt);

    if (now - this.usageSavedAt > 60_000) {
      this.usageSavedAt = now;
      this.kvPut("usage", this.usage);
    }
  }

  private savedMoves = 0;
  private movedSinceSave(): number {
    return this.run ? this.run.learner.totalMoves - this.savedMoves : 0;
  }

  private async tick(t0: number): Promise<void> {
    if (this.control.paused || this.mode === "sleep") return;
    await this.maybeCheckOthers(t0);
    const sliceEnd = t0 + this.plan.sliceMs;
    // Hard cap on pieces per alarm, in case the clock does not advance.
    const maxPieces = this.planName === "free" ? 1 : Math.ceil(this.plan.sliceMs / this.plan.chunkMs) + 1;
    for (let piece = 0; piece < maxPieces; piece++) {
      const c0 = Date.now();
      const did = this.work();
      // Yield so the clock advances (it is frozen during synchronous code) and
      // queued requests can run.
      await new Promise((r) => setTimeout(r, 0));
      const dt = Date.now() - c0;
      if (did > 0) {
        this.clock.pieces++;
        if (dt > 0) this.clock.ticked++;
      }
      const fixed = Number(this.env.UNITS || (this.planName === "free" ? FREE_UNITS : 0));
      if (fixed > 0) {
        this.units = Math.round(Math.min(this.plan.maxUnits, fixed));
      } else {
        if (did > 0 && dt > 0) {
          const rate = did / dt;
          this.unitsPerMs = this.unitsPerMs ? this.unitsPerMs * 0.8 + rate * 0.2 : rate;
        }
        if (this.unitsPerMs > 0) {
          this.units = Math.round(Math.min(this.plan.maxUnits, Math.max(200, this.unitsPerMs * this.plan.chunkMs * 0.9)));
        }
      }
      if (Date.now() >= sliceEnd || this.control.paused || (this.mode as Mode) === "sleep") break;
    }
  }

  /** One bounded piece of work. Returns training units done (0 for other modes). */
  private work(): number {
    switch (this.mode) {
      case "boot":
        this.boot();
        return 0;
      case "init": {
        const w = this.weights!;
        const end = Math.min(w.length, this.cursor + FILL_PER_STEP);
        const fill = this.slots!.fill;
        if (fill !== 0) w.fill(fill, this.cursor, end);
        this.cursor = end;
        if (end >= w.length) {
          this.run = new TrainingRun(TrainingRun.fresh(this.config), w);
          this.mode = "ready";
          this.lastSaveAt = Date.now();
          this.log(`fresh run: net ${this.config.net}, ${(w.length * 4 / 1e6).toFixed(1)} MB`);
        }
        return 0;
      }
      case "cand-load":
        return this.candLoadStep();
      case "cand-eval":
        return this.candEvalStep();
      case "migrate":
        return this.migrateStep();
      case "load":
        return this.loadStep();
      case "save":
        return this.saveStep();
      case "ready": {
        // An upload left hanging (tab closed) is dropped.
        if (this.upload && Date.now() - this.upload.startedAt > 15 * 60_000) {
          this.upload = null;
          this.log("browser upload timed out");
        }
        if (this.cand) return this.candStart();
        const run = this.run!;
        const r = run.step(this.units);
        this.usage.units += r.used;
        this.updateRate();
        if (r.event === "generation") {
          const rec = run.finished!;
          this.log(
            `gen ${rec.gen}: eval avg ${Math.round(rec.eval.avg)}, median ${Math.round(rec.eval.median)}` +
              (rec.champion ? " (new champion)" : ""),
          );
          if (rec.lookaheadRaised) {
            const p = run.state.config.lookaheadPatience ?? DEFAULT_CONFIG.lookaheadPatience;
            this.log(`no new champion in ${p} generations; play lookahead raised to ${rec.lookaheadMs} ms a move`);
          }
          this.beginSave(false);
        } else if (run.phase === "train" && Date.now() - this.lastSaveAt > INTERIM_SAVE_MS) {
          this.beginSave(true);
        }
        return r.used;
      }
      default:
        return 0;
    }
  }

  private updateRate(): void {
    const now = Date.now();
    const dt = now - this.rate.t;
    if (!this.run) return;
    const moves = this.run.learner.totalMoves;
    const games = this.run.learner.totalGames;
    if (this.rate.moves === 0 || moves < this.rate.moves) {
      this.rate = { t: now, moves, games, mps: 0, gph: 0 };
      return;
    }
    if (dt < 60_000) return;
    const mps = ((moves - this.rate.moves) / dt) * 1000;
    const gph = ((games - this.rate.games) / dt) * 3600_000;
    this.rate = { t: now, moves, games, mps: this.rate.mps ? this.rate.mps * 0.7 + mps * 0.3 : mps, gph: this.rate.gph ? this.rate.gph * 0.7 + gph * 0.3 : gph };
  }

  private boot(): void {
    const spec = NETS[this.config.net];
    const size = netSize(spec);
    this.cursor = 0;
    if (this.slots && this.slots.latest !== null && upgradable(this.slots.net, this.config.net)) {
      this.mode = "migrate";
      this.log(`upgrading ${this.slots.net} to ${this.config.net}: copying the tables into the new stage`);
      return;
    }
    this.weights = new Float32Array(size);
    if (this.slots && this.slots.latest !== null && this.slots.net === this.config.net) {
      this.mode = "load";
      this.log(`loading slot ${this.slots.latest}`);
    } else {
      this.slots = {
        net: this.config.net,
        fill: TrainingRun.fill(this.config),
        chunks: chunkCount(size),
        latest: null,
        champion: null,
        championGen: null,
      };
      this.kvPut("slots", this.slots);
      this.mode = "init";
    }
  }

  /**
   * Copy each saved chunk of both slots into the new stages, a few rows per
   * step to stay inside the CPU limit. Idempotent, so an eviction midway just
   * starts it over. The slots switch to the new net in one transaction at the end.
   */
  private migrateStep(): number {
    const slots = this.slots!;
    const old = slots.chunks;
    const spec = NETS[this.config.net];
    const total = chunkCount(netSize(spec));
    const per = stageSize(spec) / CHUNK_FLOATS;
    if (!Number.isInteger(per) || per !== old) throw new Error("stage tables must fill whole chunks");
    const used = [slots.latest, slots.champion].filter((x, i, a): x is number => x !== null && a.indexOf(x) === i);
    for (let k = 0; k < MIGRATE_PER_STEP && this.cursor < total - old; k++, this.cursor++) {
      const dst = old + this.cursor;
      const src = dst % old;
      for (const slot of used) {
        this.q("INSERT OR REPLACE INTO weights (slot, chunk, data) SELECT slot, ?, data FROM weights WHERE slot = ? AND chunk = ?", dst, slot, src);
      }
    }
    if (this.cursor < total - old) return 0;
    this.ctx.storage.transactionSync(() => {
      for (const slot of used) {
        const st = this.kvGet<RunState>(`run:${slot}`);
        if (st) this.kvPut(`run:${slot}`, { ...st, config: { ...st.config, net: this.config.net } });
      }
      slots.net = this.config.net;
      slots.chunks = total;
      this.kvPut("slots", slots);
    });
    this.log(`upgrade done: ${this.config.net}, ${total} chunks a slot`);
    this.mode = "boot";
    return 0;
  }

  private loadStep(): number {
    const slots = this.slots!;
    const slot = slots.latest!;
    for (let k = 0; k < LOAD_PER_STEP && this.cursor < slots.chunks; k++, this.cursor++) {
      const row = this.q("SELECT data FROM weights WHERE slot = ? AND chunk = ?", slot, this.cursor)[0];
      if (!row) throw new Error(`missing chunk ${this.cursor} of slot ${slot}`);
      decodeChunk(row.data as ArrayBuffer, this.weights!, this.cursor);
    }
    if (this.cursor >= slots.chunks) {
      const state = this.kvGet<RunState>(`run:${slot}`);
      if (!state) throw new Error(`missing run state for slot ${slot}`);
      this.run = new TrainingRun(state, this.weights!);
      this.savedMoves = state.totals.moves;
      this.lastSaveAt = Date.now();
      this.mode = "ready";
      this.log(`resumed at gen ${state.gen}, ${state.totals.games} games trained`);
    }
    return 0;
  }

  private beginSave(interim: boolean): void {
    const run = this.run!;
    const slots = this.slots!;
    let rec: GenRecord | null = null;
    if (!interim) {
      rec = run.finished;
      run.beginNextGeneration();
    }
    const slot = this.saveSlot();
    // Never resume from a slot that is half overwritten.
    if (slots.latest === slot) {
      slots.latest = slots.champion;
      this.kvPut("slots", slots);
    }
    const state: RunState = JSON.parse(JSON.stringify(run.state));
    this.saving = { slot, interim, rec, state };
    this.cursor = 0;
    this.mode = "save";
  }

  /**
   * Slot for the next save: never the champion's, nor one an upload or a
   * waiting candidate holds. A slot other than the latest is best, so the
   * latest stays whole while the new one is written.
   */
  private saveSlot(): number {
    const slots = this.slots!;
    const busy = new Set([slots.champion, this.upload?.slot, this.cand?.slot].filter((x): x is number => x != null));
    const free = [0, 1, 2].filter((x) => !busy.has(x));
    return free.find((x) => x !== slots.latest) ?? free[0];
  }

  private saveStep(): number {
    const s = this.saving!;
    const slots = this.slots!;
    for (let k = 0; k < SAVE_PER_STEP && this.cursor < slots.chunks; k++, this.cursor++) {
      const bytes = encodeChunk(this.weights!, this.cursor, slots.fill);
      this.q("INSERT OR REPLACE INTO weights (slot, chunk, data) VALUES (?, ?, ?)", s.slot, this.cursor, bytes.buffer as ArrayBuffer);
    }
    if (this.cursor < slots.chunks) return 0;

    this.ctx.storage.transactionSync(() => {
      this.kvPut(`run:${s.slot}`, s.state);
      slots.latest = s.slot;
      if (s.rec) {
        this.q("INSERT OR REPLACE INTO gens (gen, rec) VALUES (?, ?)", s.rec.gen, JSON.stringify(s.rec));
        if (s.rec.champion) {
          slots.champion = s.slot;
          slots.championGen = s.rec.gen;
          this.championRec = s.rec;
        }
      }
      this.kvPut("slots", slots);
      this.kvPut("usage", this.usage);
    });
    this.savedMoves = s.state.totals.moves;
    this.lastSaveAt = Date.now();
    this.saving = null;
    this.mode = "ready";
    if (s.interim) this.log(`checkpoint saved to slot ${s.slot}`);
    if (this.cand) this.kvPut("usage", this.usage);
    return 0;
  }

  private async maybeCheckOthers(now: number): Promise<void> {
    const token = this.env.CF_API_TOKEN;
    const account = this.env.CF_ACCOUNT_ID;
    if (!token || !account || now - this.othersCheckedAt < 15 * 60_000) return;
    this.othersCheckedAt = now;
    const acct = await fetchAccountUsage(token, account);
    if (!acct) return;
    // The account totals include this object; keep only the rest.
    this.usage.others = {
      doRequests: Math.max(0, acct.doRequests - this.usage.doRequests),
      gbSeconds: Math.max(0, acct.gbSeconds - (this.usage.activeMs / 1000) * 0.125),
      workerRequests: acct.workerRequests,
      at: now,
    };
  }

  // ---------------------------------------------------------------- HTTP API

  async fetch(req: Request): Promise<Response> {
    this.rollDay();
    this.usage.doRequests++;
    const url = new URL(req.url);
    const path = url.pathname;
    if (path !== "/api/kick") this.usage.apiRequests++;
    await this.ensureAlarm();

    if (path === "/api/status" || path === "/api/kick") return Response.json(this.status());
    if (path === "/api/history") {
      const rows = this.q("SELECT rec FROM gens ORDER BY gen");
      return new Response(`[${rows.map((r) => r.rec as string).join(",")}]`, { headers: { "content-type": "application/json" } });
    }
    if (path === "/api/weights/manifest") return this.manifest();
    const m = path.match(/^\/api\/weights\/(\d+)\/(\d+)$/);
    if (m) return this.chunk(Number(m[1]), Number(m[2]));
    if (path.startsWith("/api/admin/") && req.method === "POST") return this.admin(path.slice(11), req);
    return new Response("not found", { status: 404 });
  }

  private async ensureAlarm(): Promise<void> {
    if (this.control.paused) return;
    if (this.nextAlarmAt > Date.now() - 60_000) return;
    const a = await this.ctx.storage.getAlarm();
    if (a === null) {
      this.nextAlarmAt = Date.now() + 50;
      await this.ctx.storage.setAlarm(this.nextAlarmAt);
      this.usage.rowsWritten++;
    } else {
      this.nextAlarmAt = a;
    }
  }

  private status() {
    const run = this.run;
    const reserve = { rows: (this.slots?.chunks ?? 40) * 3 + 50, requests: Math.max(500, this.usage.apiRequests * 1.2) };
    const b = budget(this.plan, this.fraction, this.usage, this.avgAlarmMs, reserve);
    const spec = NETS[this.config.net];
    return {
      now: Date.now(),
      plan: this.planName,
      mode: this.control.paused ? "paused" : this.mode,
      bootAt: this.bootAt,
      net: { id: spec.id, tuples: spec.tuples.length, tupleSize: spec.tuples[0].length, mb: Math.round(((this.weights?.length ?? 0) * 4) / 1e5) / 10 },
      run: run
        ? {
            gen: run.state.gen,
            phase: run.phase,
            progress: run.progress(),
            alpha: run.state.alpha,
            sinceChampion: run.state.sinceChampion,
            lookahead: {
              ms: run.lookaheadMs,
              stalled: run.stalled,
              patience: run.state.config.lookaheadPatience ?? DEFAULT_CONFIG.lookaheadPatience,
            },
            genMoves: run.genMoves(),
            totals: { games: run.learner.totalGames, moves: run.learner.totalMoves },
            train: run.state.train,
            recent: run.recent.slice(-24).map((g) => [g.score, g.maxTile]),
          }
        : null,
      champion: this.championRec,
      speed: { movesPerSec: Math.round(this.rate.mps), gamesPerHour: Math.round(this.rate.gph), unitsPerAlarm: this.units, unitsPerMs: Math.round(this.unitsPerMs), clock: this.clock, avgAlarmMs: Math.round(this.avgAlarmMs * 10) / 10 },
      budget: {
        fraction: b.fraction,
        share: b.share,
        ofAllowance: b.ofAllowance,
        used: b.used,
        caps: b.limits,
        alarmsToday: this.usage.alarms,
        apiRequestsToday: this.usage.apiRequests,
        othersKnown: this.usage.others !== null,
        intervalMs: Math.round(this.intervalMs),
        alarmsLeft: b.alarmsLeft,
        nextAlarmAt: this.nextAlarmAt,
      },
      browser: {
        uploading: this.upload ? { got: this.upload.got.size } : null,
        testing: this.cand ? { stage: this.mode, progress: this.candEval ? this.candEval.results.length / this.config.evalGames : 0 } : null,
        last: this.candResult,
      },
      events: this.events.slice(-12),
    };
  }

  private manifest(): Response {
    const s = this.slots;
    if (!s || s.champion === null || s.championGen === null) return Response.json({ ready: false });
    return Response.json({
      ready: true,
      gen: s.championGen,
      net: NETS[s.net],
      chunks: s.chunks,
      chunkFloats: CHUNK_FLOATS,
      fill: s.fill,
      record: this.championRec,
    });
  }

  private chunk(gen: number, i: number): Response {
    const s = this.slots;
    if (!s || s.championGen !== gen || s.champion === null) return new Response("stale generation", { status: 410 });
    const row = this.q("SELECT data FROM weights WHERE slot = ? AND chunk = ?", s.champion, i)[0];
    if (!row) return new Response("no such chunk", { status: 404 });
    return new Response(row.data as ArrayBuffer, {
      headers: { "content-type": "application/octet-stream", "cache-control": "public, max-age=31536000, immutable" },
    });
  }

  private async admin(action: string, req: Request): Promise<Response> {
    const body = req.headers.get("content-type")?.includes("json") ? ((await req.json()) as Record<string, unknown>) : {};
    switch (action) {
      case "pause":
        this.control.paused = true;
        break;
      case "resume":
        this.control.paused = false;
        this.nextAlarmAt = 0;
        await this.ensureAlarm();
        break;
      case "budget": {
        const f = Number(body.fraction);
        if (!(f > 0 && f <= 0.95)) return new Response("fraction must be in (0, 0.95]", { status: 400 });
        this.control.fraction = f;
        break;
      }
      case "reset": {
        const cfg = { ...DEFAULT_CONFIG, ...(body.config as Partial<RunConfig> | undefined) };
        if (!NETS[cfg.net]) return new Response("unknown net", { status: 400 });
        this.ctx.storage.transactionSync(() => {
          this.q("DELETE FROM weights");
          this.q("DELETE FROM gens");
          this.q("DELETE FROM kv WHERE k LIKE 'run:%' OR k = 'slots'");
          this.kvPut("config", cfg);
        });
        this.config = cfg;
        this.slots = null;
        this.championRec = null;
        this.run = null;
        this.weights = null;
        this.saving = null;
        this.mode = "boot";
        this.savedMoves = 0;
        this.log(`reset with ${JSON.stringify(cfg)}`);
        break;
      }
      case "save":
        if (this.mode === "ready" && this.run?.phase === "train") this.beginSave(true);
        break;
      case "lookahead": {
        const ms = Number(body.ms);
        if (!LOOKAHEAD_STEPS.includes(ms)) return new Response(`ms must be one of ${LOOKAHEAD_STEPS.join(", ")}`, { status: 400 });
        if (!this.run) return new Response("trainer is not running yet", { status: 409 });
        // Plateaus count from now, so the automatic raise waits a full patience
        // before it steps up from the value set here.
        const set = (s: RunState) => {
          s.lookaheadMs = ms;
          s.lookaheadFrom = this.run!.state.gen;
        };
        set(this.run.state);
        if (this.saving) set(this.saving.state);
        // Write it into the saved state too, so an eviction before the next save keeps it.
        const slot = this.slots?.latest;
        const saved = slot != null ? this.kvGet<RunState>(`run:${slot}`) : null;
        if (saved) {
          set(saved);
          this.kvPut(`run:${slot}`, saved);
        }
        this.log(`play lookahead set to ${ms} ms a move from the admin page`);
        break;
      }
      case "check":
        return Response.json({ ok: true, net: this.slots?.net ?? null, mode: this.mode, alpha: this.run?.state.alpha ?? null, lookahead: this.run?.lookaheadMs ?? null });
      case "upload/begin":
        return this.uploadBegin();
      case "upload/abort":
        if (this.upload) {
          this.upload = null;
          this.log("browser upload cancelled");
        }
        return Response.json({ ok: true });
      case "upload/commit":
        return this.uploadCommit(body);
      default: {
        const m = action.match(/^upload\/chunk\/(\d+)$/);
        if (m) return this.uploadChunk(Number(m[1]), req);
        return new Response("unknown action", { status: 404 });
      }
    }
    this.kvPut("control", this.control);
    return Response.json(this.status());
  }

  // ------------------------------------------------- weights from the admin page

  /**
   * Weights trained on the admin page arrive in a slot of their own, so the
   * trainer's own weights are never overwritten. After the upload the trainer
   * saves its progress, tests the uploaded weights on the same fixed games,
   * and keeps them only if they beat the champion. Otherwise it drops them and
   * carries on from its own weights.
   */
  private uploadBegin(): Response {
    const slots = this.slots;
    if (!slots || slots.champion === null) return new Response("the trainer has no champion yet", { status: 409 });
    if (this.cand) return new Response("an earlier upload is still being tested; try again in a few minutes", { status: 409 });
    const busy = new Set([slots.champion, slots.latest, this.saving?.slot].filter((x): x is number => x != null));
    const slot = [0, 1, 2].find((x) => !busy.has(x));
    if (slot === undefined) return new Response("the trainer is saving; try again in a minute", { status: 409 });
    this.upload = { slot, got: new Set(), startedAt: Date.now() };
    this.log("receiving weights trained in the browser");
    return Response.json({ ok: true, chunks: slots.chunks, chunkFloats: CHUNK_FLOATS, net: slots.net, championAvg: this.championRec?.eval.avg ?? null });
  }

  private async uploadChunk(i: number, req: Request): Promise<Response> {
    const u = this.upload;
    const slots = this.slots!;
    if (!u) return new Response("no upload in progress", { status: 409 });
    if (i >= slots.chunks) return new Response("chunk out of range", { status: 400 });
    const bytes = await req.arrayBuffer();
    // Check it decodes to the right length before storing it.
    const expect = Math.min(CHUNK_FLOATS, netSize(NETS[slots.net]) - i * CHUNK_FLOATS);
    try {
      const n = decodeChunk(bytes, new Float32Array(CHUNK_FLOATS), 0);
      if (n !== expect) throw new Error("wrong length");
    } catch {
      return new Response("bad chunk", { status: 400 });
    }
    this.q("INSERT OR REPLACE INTO weights (slot, chunk, data) VALUES (?, ?, ?)", u.slot, i, bytes);
    u.got.add(i);
    return Response.json({ ok: true, got: u.got.size });
  }

  private uploadCommit(body: Record<string, unknown>): Response {
    const u = this.upload;
    const slots = this.slots!;
    if (!u) return new Response("no upload in progress", { status: 409 });
    if (u.got.size !== slots.chunks) return new Response(`missing parts: have ${u.got.size} of ${slots.chunks}`, { status: 400 });
    const moves = Math.max(0, Math.floor(Number(body.moves) || 0));
    const games = Math.max(0, Math.floor(Number(body.games) || 0));
    this.cand = { slot: u.slot, moves, games };
    this.kvPut("candidate", this.cand);
    this.upload = null;
    this.log(`browser weights received (${moves.toLocaleString("en-US")} moves); testing them against the champion next`);
    return Response.json({ ok: true });
  }

  /** From ready: save the trainer's own progress, then load the candidate in place of it. */
  private candStart(): number {
    if (this.run && this.movedSinceSave() > 0) {
      this.beginSave(true);
      return 0;
    }
    // Two 67 MB nets do not fit in 128 MB, so drop the trainer's copy first; it is saved.
    this.run = null;
    this.weights = null;
    this.weights = new Float32Array(netSize(NETS[this.slots!.net]));
    this.cursor = 0;
    this.mode = "cand-load";
    return 0;
  }

  private candLoadStep(): number {
    const slots = this.slots!;
    const c = this.cand!;
    for (let k = 0; k < LOAD_PER_STEP && this.cursor < slots.chunks; k++, this.cursor++) {
      const row = this.q("SELECT data FROM weights WHERE slot = ? AND chunk = ?", c.slot, this.cursor)[0];
      if (!row) {
        this.candDrop("uploaded weights were incomplete; dropped them");
        return 0;
      }
      decodeChunk(row.data as ArrayBuffer, this.weights!, this.cursor);
    }
    if (this.cursor >= slots.chunks) {
      const net = new NTupleNet(NETS[slots.net], this.weights!);
      this.candEval = new Evaluator(net, evalSeeds(this.config));
      this.mode = "cand-eval";
      this.log("testing the browser weights on the 128 test games");
    }
    return 0;
  }

  private candEvalStep(): number {
    const ev = this.candEval!;
    const used = ev.step(this.units);
    this.usage.units += used;
    if (!ev.done) return used;
    const result = summarize(ev.results);
    const c = this.cand!;
    const slots = this.slots!;
    const champAvg = this.championRec?.eval.avg ?? 0;
    const state = this.kvGet<RunState>(`run:${slots.latest}`);
    if (!state) {
      this.candDrop("could not find the trainer's own state; dropped the browser weights");
      return used;
    }
    const run = new TrainingRun(state, this.weights!);
    const rec = run.adoptIfBetter(result, c);
    this.candResult = { at: Date.now(), avg: result.avg, champion: champAvg, kept: !!rec };
    this.kvPut("candidateResult", this.candResult);
    if (!rec) {
      this.candDrop(`browser weights scored ${Math.round(result.avg)}, not better than the champion's ${Math.round(champAvg)}; kept the trainer's own`);
      return used;
    }
    run.beginNextGeneration();
    this.ctx.storage.transactionSync(() => {
      this.kvPut(`run:${c.slot}`, run.state);
      this.q("INSERT OR REPLACE INTO gens (gen, rec) VALUES (?, ?)", rec.gen, JSON.stringify(rec));
      slots.latest = c.slot;
      slots.champion = c.slot;
      slots.championGen = rec.gen;
      this.kvPut("slots", slots);
      this.q("DELETE FROM kv WHERE k = 'candidate'");
    });
    this.championRec = rec;
    this.run = run;
    this.cand = null;
    this.candEval = null;
    this.savedMoves = run.state.totals.moves;
    this.lastSaveAt = Date.now();
    this.mode = "ready";
    this.log(`gen ${rec.gen}: browser weights scored ${Math.round(result.avg)}, beating ${Math.round(champAvg)} (new champion)`);
    return used;
  }

  /** Forget the candidate and reload the trainer's own weights. */
  private candDrop(msg: string): void {
    this.q("DELETE FROM kv WHERE k = 'candidate'");
    this.cand = null;
    this.candEval = null;
    this.run = null;
    this.weights = null;
    this.mode = "boot";
    this.log(msg);
  }
}
