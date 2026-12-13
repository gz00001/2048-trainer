/**
 * Temporal-difference learning of afterstate values, plus a greedy evaluator.
 *
 * Both are resumable state machines: step(budget) does at most about `budget`
 * work units and returns how many it used. One unit is one pass over the
 * network's features (one value() or update() call). This lets a Durable
 * Object run training in slices that fit inside a 10 ms CPU window.
 *
 * Learning follows the afterstate TD(0) scheme of Szubert & Jaskowski (2014),
 * applied backward over each finished game (as in Matsuzaki's backward TD),
 * with optimistic initial weights (Guei et al.) and optional restarts from
 * late positions of the last game, which spends more practice on the late game.
 */
import { maxExp, move, newGame, packHi, packLo, spawn, unpack } from "./board.ts";
import { NTupleNet, capped } from "./ntuple.ts";
import { Rng } from "./rng.ts";

export interface GameResult {
  score: number;
  maxTile: number; // exponent
  moves: number;
}

export interface LearnerOptions {
  /** Learning rate for the whole board value; each weight moves by alpha / F of the error. */
  alpha: number;
  /** How many times a game may be restarted from one of its own late positions. */
  restarts: number;
  /** Restart point is drawn from [restartFrom, restartTo) as a fraction of the game length. */
  restartFrom: number;
  restartTo: number;
  /** Games shorter than this are never restarted. */
  restartMinMoves: number;
}

export const DEFAULT_LEARNER: LearnerOptions = {
  alpha: 0.1,
  restarts: 0,
  restartFrom: 0.5,
  restartTo: 0.9,
  restartMinMoves: 1000,
};

const MAX_TRAJECTORY = 1 << 17;

/** Pick the move with the best reward + afterstate value. Writes the afterstate into `out`. */
export class GreedyPicker {
  private cands = [new Uint8Array(16), new Uint8Array(16), new Uint8Array(16), new Uint8Array(16)];
  private tmp = new Uint8Array(16);
  dir = -1;
  reward = 0;
  value = 0;
  /** Feature passes used by the last pick. */
  units = 0;

  pick(net: NTupleNet, board: Uint8Array, out: Uint8Array, big: boolean): boolean {
    let best = -Infinity;
    let bestD = -1;
    let bestR = 0;
    let bestV = 0;
    let units = 0;
    for (let d = 0; d < 4; d++) {
      const cand = this.cands[d];
      const r = move(board, d, cand);
      if (r < 0) continue;
      const v = net.value(big ? capped(cand, this.tmp) : cand);
      units++;
      if (r + v > best) {
        best = r + v;
        bestD = d;
        bestR = r;
        bestV = v;
      }
    }
    this.units = units + 1;
    this.dir = bestD;
    if (bestD < 0) return false;
    out.set(this.cands[bestD]);
    this.reward = bestR;
    this.value = bestV;
    return true;
  }
}

export class Learner {
  readonly net: NTupleNet;
  opts: LearnerOptions;
  rng: Rng;

  private board = new Uint8Array(16);
  private after = new Uint8Array(16);
  private scratch = new Uint8Array(16);
  private picker = new GreedyPicker();
  // Trajectory of the current game. Starts small and doubles as the game runs
  // long, so hundreds of learners can run side by side.
  private hi = new Int32Array(4096);
  private lo = new Int32Array(4096);
  private rew = new Float32Array(4096);

  private grow(): void {
    const n = Math.min(MAX_TRAJECTORY, this.hi.length * 2);
    const hi = new Int32Array(n);
    const lo = new Int32Array(n);
    const rew = new Float32Array(n);
    hi.set(this.hi);
    lo.set(this.lo);
    rew.set(this.rew);
    this.hi = hi;
    this.lo = lo;
    this.rew = rew;
  }
  private T = 0;

  /** 0 = playing, 1 = learning backward over the finished game. */
  private phase = 0;
  private cursor = 0;
  private nextTarget = 0;
  private big = false;

  private score = 0;
  private moves = 0;
  private maxTile = 0;
  private restartsLeft = 0;
  private restarted = false;

  // Lifetime counters (saved with checkpoints).
  totalMoves = 0;
  totalUpdates = 0;
  totalGames = 0;

  /** Called once per fresh (non-restarted) game when it ends. */
  onGame: ((g: GameResult) => void) | null = null;

  constructor(net: NTupleNet, opts: LearnerOptions, seed: number) {
    this.net = net;
    this.opts = opts;
    this.rng = new Rng(seed);
    this.startGame();
  }

  private startGame(): void {
    newGame(this.board, this.rng);
    this.T = 0;
    this.phase = 0;
    this.score = 0;
    this.moves = 0;
    this.maxTile = 0;
    this.big = false;
    this.restarted = false;
    this.restartsLeft = this.opts.restarts;
  }

  /** Continue from one of the finished game's own positions. */
  private restartFrom(j: number): void {
    unpack(this.hi[j], this.lo[j], this.board);
    spawn(this.board, this.rng);
    this.T = 0;
    this.phase = 0;
    this.big = maxExp(this.board) >= 15;
    this.restarted = true;
    this.restartsLeft--;
  }

  step(budget: number): number {
    let used = 0;
    const net = this.net;
    const alphaF = this.opts.alpha / net.F;
    const alpha = this.opts.alpha;
    while (used < budget) {
      if (this.phase === 0) {
        if (!this.picker.pick(net, this.board, this.after, this.big) || this.T >= MAX_TRAJECTORY) {
          used += this.picker.units;
          this.phase = 1;
          this.cursor = this.T - 1;
          this.nextTarget = 0;
          continue;
        }
        used += this.picker.units;
        const t = this.T++;
        if (t >= this.hi.length) this.grow();
        this.hi[t] = packHi(this.after);
        this.lo[t] = packLo(this.after);
        this.rew[t] = this.picker.reward;
        this.score += this.picker.reward;
        this.moves++;
        this.totalMoves++;
        this.board.set(this.after);
        spawn(this.board, this.rng);
        if (!this.big && this.picker.reward >= 32768) this.big = maxExp(this.board) >= 15;
      } else {
        const t = this.cursor;
        if (t < 0) {
          this.finishGame();
          continue;
        }
        unpack(this.hi[t], this.lo[t], this.scratch);
        const v = net.value(this.scratch);
        const delta = this.nextTarget - v;
        net.update(this.scratch, alphaF * delta);
        this.totalUpdates++;
        used += 2;
        this.nextTarget = this.rew[t] + v + alpha * delta;
        this.cursor = t - 1;
      }
    }
    return used;
  }

  private finishGame(): void {
    const T = this.T;
    if (!this.restarted) {
      // Tiles only ever grow, so the biggest tile of the game is on the final board.
      this.maxTile = maxExp(this.board);
      this.totalGames++;
      this.onGame?.({ score: this.score, maxTile: this.maxTile, moves: this.moves });
    }
    const o = this.opts;
    if (this.restartsLeft > 0 && T >= o.restartMinMoves) {
      const j = Math.floor(T * (o.restartFrom + (o.restartTo - o.restartFrom) * this.rng.float()));
      this.restartFrom(Math.min(T - 1, j));
    } else {
      this.startGame();
    }
  }
}

/**
 * Plays greedy games with frozen weights on fixed seeds, so successive
 * generations are compared on the same random tile sequences.
 */
export class Evaluator {
  readonly net: NTupleNet;
  readonly seeds: number[];
  results: GameResult[] = [];
  private rng = new Rng(0);
  private board = new Uint8Array(16);
  private after = new Uint8Array(16);
  private picker = new GreedyPicker();
  private game = -1;
  private score = 0;
  private moves = 0;
  private big = false;

  constructor(net: NTupleNet, seeds: number[]) {
    this.net = net;
    this.seeds = seeds;
    this.nextGame();
  }

  get done(): boolean {
    return this.game >= this.seeds.length;
  }

  private nextGame(): void {
    this.game++;
    if (this.done) return;
    this.rng = new Rng(this.seeds[this.game]);
    newGame(this.board, this.rng);
    this.score = 0;
    this.moves = 0;
    this.big = false;
  }

  step(budget: number): number {
    let used = 0;
    while (used < budget && !this.done) {
      const ok = this.picker.pick(this.net, this.board, this.after, this.big);
      used += this.picker.units;
      if (!ok) {
        this.results.push({ score: this.score, maxTile: maxExp(this.board), moves: this.moves });
        this.nextGame();
        continue;
      }
      this.score += this.picker.reward;
      this.moves++;
      this.board.set(this.after);
      spawn(this.board, this.rng);
      if (!this.big && this.picker.reward >= 32768) this.big = maxExp(this.board) >= 15;
    }
    return used;
  }
}

export interface EvalSummary {
  games: number;
  avg: number;
  median: number;
  max: number;
  /** reach[e] = fraction of games whose max tile was at least 2^e, for e = 10..17. */
  reach: Record<string, number>;
  avgMoves: number;
}

export function summarize(results: GameResult[]): EvalSummary {
  const n = results.length;
  const scores = results.map((r) => r.score).sort((a, b) => a - b);
  const reach: Record<string, number> = {};
  for (let e = 10; e <= 17; e++) {
    const k = results.filter((r) => r.maxTile >= e).length;
    if (k > 0 || e <= 12) reach[String(2 ** e)] = n ? k / n : 0;
  }
  return {
    games: n,
    avg: n ? scores.reduce((a, b) => a + b, 0) / n : 0,
    median: n ? (n % 2 ? scores[(n - 1) / 2] : (scores[n / 2 - 1] + scores[n / 2]) / 2) : 0,
    max: n ? scores[n - 1] : 0,
    reach,
    avgMoves: n ? results.reduce((a, r) => a + r.moves, 0) / n : 0,
  };
}
