/**
 * A training run: generations of TD self-play, each followed by an evaluation
 * on fixed seeds. A generation becomes the new champion only if it beats the
 * current champion on those same seeds, so the published bot never gets worse.
 * When several generations in a row fail to beat the champion, the learning
 * rate is halved (down to a floor) so training can settle into finer detail.
 * After a longer plateau (lookaheadPatience generations with no new champion)
 * the bot also gets more lookahead time per move when it plays, stepping up
 * LOOKAHEAD_STEPS. Test games stay at no lookahead so generations compare fairly.
 *
 * Pure logic, no I/O: the Durable Object drives it with step(budget) and saves
 * weights when a generation completes.
 */
import { NTupleNet, NETS, type NetSpec } from "./ntuple.ts";
import { DEFAULT_LEARNER, Evaluator, Learner, summarize, type EvalSummary, type GameResult } from "./td.ts";
import { mixSeed } from "./rng.ts";

export interface RunConfig {
  net: string;
  /** Optimistic initial value of a whole board; each weight starts at oi / F. */
  oi: number;
  alpha: number;
  alphaMin: number;
  /** Generations without a new champion before the learning rate is halved. */
  patience: number;
  /** Generations without a new champion before the play lookahead time steps up. */
  lookaheadPatience: number;
  restarts: number;
  /** Minimum training moves per generation. Grows with game length (see genMoves). */
  genMovesMin: number;
  evalGames: number;
  seed: number;
}

export const DEFAULT_CONFIG: RunConfig = {
  net: "n5x8s2",
  oi: 0,
  alpha: 0.1,
  // Local tests from a strong champion kept gaining down to about 0.0015.
  alphaMin: 0.0015,
  patience: 4,
  lookaheadPatience: 10,
  restarts: 0,
  genMovesMin: 500_000,
  evalGames: 128,
  seed: 20481,
};

export interface TrainStats {
  games: number;
  avg: number;
  best: number;
  /** Count of training games per max-tile exponent. */
  tiles: Record<string, number>;
}

export interface GenRecord {
  gen: number;
  endedAt: number;
  /** Lifetime totals at the end of this generation. */
  totalGames: number;
  totalMoves: number;
  alpha: number;
  train: TrainStats;
  eval: EvalSummary;
  champion: boolean;
  /** Lookahead time per move when playing, after this generation. */
  lookaheadMs?: number;
  /** True if this generation's plateau raised the lookahead time. */
  lookaheadRaised?: boolean;
  /** "browser" if this champion was trained on the admin page, not by the trainer. */
  source?: "browser";
}

/** Training moves per test move in a generation. */
export const GEN_PER_EVAL = 8;

/** The fixed test games every generation plays. */
export function evalSeeds(config: RunConfig): number[] {
  return Array.from({ length: config.evalGames }, (_, i) => mixSeed(config.seed, 7, i));
}

/** Lookahead time per move (ms) the bot plays with, raised one step per plateau. */
export const LOOKAHEAD_STEPS = [25, 50, 100, 200, 400, 800];

/**
 * Call after generation s.gen fails to beat the champion. If the plateau has
 * lasted lookaheadPatience generations, step the play lookahead up and start
 * counting the next plateau from here. Returns true if it was raised.
 */
export function raiseLookahead(s: RunState): boolean {
  const patience = s.config.lookaheadPatience ?? DEFAULT_CONFIG.lookaheadPatience;
  const from = Math.max(s.champion?.gen ?? 0, s.lookaheadFrom ?? 0);
  const now = s.lookaheadMs ?? LOOKAHEAD_STEPS[0];
  const next = LOOKAHEAD_STEPS.find((ms) => ms > now);
  if (s.gen - from < patience || next === undefined) return false;
  s.lookaheadMs = next;
  s.lookaheadFrom = s.gen;
  return true;
}

/** Everything besides the weights needed to resume a run. */
export interface RunState {
  config: RunConfig;
  gen: number;
  genStartMoves: number;
  alpha: number;
  sinceChampion: number;
  champion: { gen: number; avg: number } | null;
  /** Lookahead time per move for play. Missing in older saves: LOOKAHEAD_STEPS[0]. */
  lookaheadMs?: number;
  /** Last generation that raised the lookahead; plateaus count from here or the champion. */
  lookaheadFrom?: number;
  lastEvalMoves: number;
  totals: { games: number; moves: number; updates: number };
  learnerSeed: number;
  train: TrainStats;
}

export type StepEvent = "none" | "generation";

const emptyTrain = (): TrainStats => ({ games: 0, avg: 0, best: 0, tiles: {} });

export class TrainingRun {
  readonly spec: NetSpec;
  readonly net: NTupleNet;
  state: RunState;
  learner: Learner;
  evaluator: Evaluator | null = null;
  /** The record of the generation that just finished, until the caller saves it. */
  finished: GenRecord | null = null;
  /** Recent training games, newest last (not persisted). */
  recent: GameResult[] = [];

  constructor(state: RunState, weights?: Float32Array) {
    this.state = state;
    // Runs saved before the floor was lowered keep their old, higher floor otherwise.
    state.config.alphaMin = Math.min(state.config.alphaMin, DEFAULT_CONFIG.alphaMin);
    this.spec = NETS[state.config.net];
    if (!this.spec) throw new Error(`unknown net ${state.config.net}`);
    this.net = new NTupleNet(this.spec, weights);
    this.learner = this.makeLearner();
  }

  static fresh(config: RunConfig): RunState {
    return {
      config,
      gen: 1,
      genStartMoves: 0,
      alpha: config.alpha,
      sinceChampion: 0,
      champion: null,
      lastEvalMoves: 0,
      totals: { games: 0, moves: 0, updates: 0 },
      learnerSeed: mixSeed(config.seed, 1),
      train: emptyTrain(),
    };
  }

  /** Initial value for every weight. */
  static fill(config: RunConfig): number {
    const spec = NETS[config.net];
    return Math.fround(config.oi / (spec.tuples.length * 8));
  }

  private makeLearner(): Learner {
    const s = this.state;
    const l = new Learner(this.net, { ...DEFAULT_LEARNER, alpha: s.alpha, restarts: s.config.restarts }, s.learnerSeed);
    l.totalGames = s.totals.games;
    l.totalMoves = s.totals.moves;
    l.totalUpdates = s.totals.updates;
    l.onGame = (g) => this.onTrainGame(g);
    return l;
  }

  private onTrainGame(g: GameResult): void {
    const t = this.state.train;
    t.avg = (t.avg * t.games + g.score) / (t.games + 1);
    t.games++;
    if (g.score > t.best) t.best = g.score;
    t.tiles[g.maxTile] = (t.tiles[g.maxTile] ?? 0) + 1;
    this.recent.push(g);
    if (this.recent.length > 200) this.recent.splice(0, this.recent.length - 200);
  }

  /** Lookahead time per move the bot currently plays with. */
  get lookaheadMs(): number {
    return this.state.lookaheadMs ?? LOOKAHEAD_STEPS[0];
  }

  /** Finished generations since the last new champion or lookahead raise. */
  get stalled(): number {
    const s = this.state;
    const from = Math.max(s.champion?.gen ?? 0, s.lookaheadFrom ?? 0);
    return Math.max(0, (this.finished ? s.gen : s.gen - 1) - from);
  }

  get phase(): "train" | "eval" | "save" {
    if (this.finished) return "save";
    return this.evaluator ? "eval" : "train";
  }

  /** Training moves this generation should run before its evaluation. */
  genMoves(): number {
    // Keep evaluation near 1/12 of the work: an eval move costs ~4.5 units and
    // a training move ~6.5, so train ~8x as many moves as the evaluation plays.
    // (It was 5x, about 1/8 of the work; the free plan's daily cap on alarms
    // makes every unit spent on tests one not spent learning.)
    const evalMoves = this.state.config.evalGames * (this.state.lastEvalMoves || 300);
    return Math.max(this.state.config.genMovesMin, Math.round(evalMoves * GEN_PER_EVAL));
  }

  /** Progress of the current phase, 0..1. */
  progress(): number {
    if (this.evaluator) return this.evaluator.results.length / this.state.config.evalGames;
    return Math.min(1, (this.learner.totalMoves - this.state.genStartMoves) / this.genMoves());
  }

  step(budget: number): { used: number; event: StepEvent } {
    if (this.finished) return { used: 0, event: "none" };
    let used = 0;
    if (!this.evaluator) {
      const target = this.state.genStartMoves + this.genMoves();
      // Small sub-steps so the generation boundary lands close to its target.
      while (used < budget && this.learner.totalMoves < target) {
        used += this.learner.step(Math.min(budget - used, 4000));
      }
      this.syncTotals();
      if (this.learner.totalMoves >= target) {
        const seeds = evalSeeds(this.state.config);
        this.evaluator = new Evaluator(this.net, seeds);
      }
      return { used, event: "none" };
    }
    used += this.evaluator.step(budget);
    if (!this.evaluator.done) return { used, event: "none" };
    this.finishGeneration(this.evaluator.results);
    return { used, event: "generation" };
  }

  /** Training games played elsewhere, on this run's own weights (scripts/crew.ts). */
  addPlayed(p: { moves: number; updates: number; games: GameResult[] }): void {
    this.learner.totalMoves += p.moves;
    this.learner.totalUpdates += p.updates;
    this.learner.totalGames += p.games.length;
    for (const g of p.games) this.onTrainGame(g);
    this.syncTotals();
  }

  /** The generation's test games were played elsewhere: end it with their scores. */
  finishTest(results: GameResult[]): GenRecord {
    this.finishGeneration(results);
    return this.finished!;
  }

  private syncTotals(): void {
    const s = this.state;
    s.totals.games = this.learner.totalGames;
    s.totals.moves = this.learner.totalMoves;
    s.totals.updates = this.learner.totalUpdates;
    s.learnerSeed = this.learner.rng.s;
  }

  private finishGeneration(results: GameResult[]): void {
    const s = this.state;
    const ev = summarize(results);
    this.evaluator = null;
    const isChampion = !s.champion || ev.avg > s.champion.avg;
    this.syncTotals();
    const rec: GenRecord = {
      gen: s.gen,
      endedAt: Date.now(),
      totalGames: s.totals.games,
      totalMoves: s.totals.moves,
      alpha: s.alpha,
      train: s.train,
      eval: ev,
      champion: isChampion,
    };
    s.lastEvalMoves = ev.avgMoves;
    if (isChampion) {
      s.champion = { gen: s.gen, avg: ev.avg };
      s.sinceChampion = 0;
    } else {
      s.sinceChampion++;
      if (s.sinceChampion >= s.config.patience && s.alpha > s.config.alphaMin) {
        s.alpha = Math.max(s.config.alphaMin, s.alpha / 2);
        s.sinceChampion = 0;
        this.learner.opts = { ...this.learner.opts, alpha: s.alpha };
      }
      if (raiseLookahead(s)) rec.lookaheadRaised = true;
    }
    rec.lookaheadMs = this.lookaheadMs;
    this.finished = rec;
  }

  /**
   * Weights trained elsewhere (the admin page) now sit in this run's net and
   * scored `ev` on the fixed test games. If that beats the champion, they end
   * the current generation as its champion and training continues from them.
   * Returns the record, or null if they lost (the caller then drops them).
   */
  adoptIfBetter(ev: EvalSummary, extra: { moves: number; games: number }): GenRecord | null {
    const s = this.state;
    if (s.champion && !(ev.avg > s.champion.avg)) return null;
    s.totals.moves += extra.moves;
    s.totals.games += extra.games;
    this.learner.totalMoves = s.totals.moves;
    this.learner.totalGames = s.totals.games;
    const rec: GenRecord = {
      gen: s.gen,
      endedAt: Date.now(),
      totalGames: s.totals.games,
      totalMoves: s.totals.moves,
      alpha: s.alpha,
      train: s.train,
      eval: ev,
      champion: true,
      lookaheadMs: this.lookaheadMs,
      source: "browser",
    };
    s.champion = { gen: s.gen, avg: ev.avg };
    s.sinceChampion = 0;
    s.lastEvalMoves = ev.avgMoves;
    this.evaluator = null;
    this.finished = rec;
    return rec;
  }

  /** Call after the finished generation's weights and record are saved. */
  beginNextGeneration(): void {
    const s = this.state;
    s.gen++;
    s.genStartMoves = this.learner.totalMoves;
    s.train = emptyTrain();
    this.finished = null;
  }
}
