/**
 * A training run: generations of TD self-play, each followed by an evaluation
 * on fixed seeds. A generation becomes the new champion only if it beats the
 * current champion on those same seeds, so the published bot never gets worse.
 * When several generations in a row fail to beat the champion, the learning
 * rate is halved (down to a floor) so training can settle into finer detail.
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
  restarts: number;
  /** Minimum training moves per generation. Grows with game length (see genMoves). */
  genMovesMin: number;
  evalGames: number;
  seed: number;
}

export const DEFAULT_CONFIG: RunConfig = {
  net: "n5x8",
  oi: 0,
  alpha: 0.1,
  alphaMin: 0.0125,
  patience: 4,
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
}

/** Everything besides the weights needed to resume a run. */
export interface RunState {
  config: RunConfig;
  gen: number;
  genStartMoves: number;
  alpha: number;
  sinceChampion: number;
  champion: { gen: number; avg: number } | null;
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

  get phase(): "train" | "eval" | "save" {
    if (this.finished) return "save";
    return this.evaluator ? "eval" : "train";
  }

  /** Training moves this generation should run before its evaluation. */
  genMoves(): number {
    // Keep evaluation near 1/8 of the work: an eval move costs ~4.5 units and a
    // training move ~6.5, so train ~5x as many moves as the evaluation plays.
    const evalMoves = this.state.config.evalGames * (this.state.lastEvalMoves || 300);
    return Math.max(this.state.config.genMovesMin, Math.round(evalMoves * 5));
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
        const seeds = Array.from({ length: this.state.config.evalGames }, (_, i) => mixSeed(this.state.config.seed, 7, i));
        this.evaluator = new Evaluator(this.net, seeds);
      }
      return { used, event: "none" };
    }
    used += this.evaluator.step(budget);
    if (!this.evaluator.done) return { used, event: "none" };
    this.finishGeneration();
    return { used, event: "generation" };
  }

  private syncTotals(): void {
    const s = this.state;
    s.totals.games = this.learner.totalGames;
    s.totals.moves = this.learner.totalMoves;
    s.totals.updates = this.learner.totalUpdates;
    s.learnerSeed = this.learner.rng.s;
  }

  private finishGeneration(): void {
    const s = this.state;
    const ev = summarize(this.evaluator!.results);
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
    }
    this.finished = rec;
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
