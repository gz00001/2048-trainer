/**
 * Several threads training one network at once. The weights sit in shared
 * memory and every thread plays its own games and learns from them directly,
 * without locks: two threads rarely touch the same weight at the same moment,
 * and when they do, one small step is lost and nothing breaks ("Hogwild").
 *
 * For the test games the weights stand still and the threads share out the
 * fixed list of games, so a test gives exactly the same scores however many
 * threads play it.
 *
 * Needs Node (worker_threads), so it lives here and not in src/core.
 */
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { NETS, NTupleNet, netSize } from "../src/core/ntuple.ts";
import { DEFAULT_LEARNER, Evaluator, Learner, type GameResult } from "../src/core/td.ts";

/** Places in the shared control array. */
const GO = 0;
const NEXT = 1;
/** Work units between looks at GO: about 0.15 s on a Raspberry Pi 5. */
const SLICE = 60_000;

interface Setup {
  crew: true;
  net: string;
  weights: SharedArrayBuffer;
  control: SharedArrayBuffer;
  seed: number;
}
type Order = { do: "train"; alpha: number } | { do: "test"; seeds: number[] };
type Report =
  | { is: "played"; moves: number; updates: number; games: GameResult[] }
  | { is: "tested"; game: number; result: GameResult }
  | { is: "idle" };

export interface Played {
  moves: number;
  updates: number;
  games: GameResult[];
}

/** Room for a network's weights that every thread can see. */
export function sharedWeights(net: string): Float32Array {
  return new Float32Array(new SharedArrayBuffer(netSize(NETS[net]) * 4));
}

export class Crew {
  /** Called with what a thread has played since its last report. */
  onPlayed: (p: Played) => void = () => {};
  private workers: Worker[];
  private control = new Int32Array(new SharedArrayBuffer(8));
  private busy = 0;
  private idle: (() => void)[] = [];
  private seeds: number[] | null = null;
  private results: (GameResult | undefined)[] = [];
  /** Test games finished so far. */
  tested = 0;

  /** `seeds`: one per thread. A thread that fails calls `onError`. */
  constructor(net: string, w: Float32Array, seeds: number[], onError: (e: Error) => void) {
    this.workers = seeds.map((seed) => {
      const data: Setup = { crew: true, net, weights: w.buffer as SharedArrayBuffer, control: this.control.buffer as SharedArrayBuffer, seed };
      const worker = new Worker(new URL(import.meta.url), { workerData: data });
      worker.on("message", (r: Report) => this.report(r));
      worker.on("error", onError);
      return worker;
    });
  }

  private report(r: Report): void {
    if (r.is === "played") this.onPlayed(r);
    else if (r.is === "tested") {
      this.results[r.game] = r.result;
      this.tested++;
    } else if (--this.busy === 0) this.idle.splice(0).forEach((f) => f());
  }

  private order(o: Order): void {
    if (this.busy) throw new Error("the threads are still working");
    Atomics.store(this.control, GO, 1);
    this.busy = this.workers.length;
    for (const w of this.workers) w.postMessage(o);
  }

  get working(): boolean {
    return this.busy > 0;
  }

  /** Play and learn until halt(). */
  train(alpha: number): void {
    this.order({ do: "train", alpha });
  }

  /** Play the test games, or carry on with them after a halt(). */
  test(seeds: number[]): void {
    if (!this.seeds) {
      this.seeds = seeds;
      this.results = new Array(seeds.length);
      this.tested = 0;
      Atomics.store(this.control, NEXT, 0);
    }
    this.order({ do: "test", seeds: this.seeds });
  }

  /** Every test score, in the order of the seeds, once all are in. Ends the test. */
  takeResults(): GameResult[] {
    if (!this.seeds || this.busy || this.tested < this.seeds.length) throw new Error("the test isn't finished");
    this.seeds = null;
    return this.results as GameResult[];
  }

  /** Stop at the next chance; the weights stand still once this resolves. Games in progress are kept. */
  halt(): Promise<void> {
    Atomics.store(this.control, GO, 0);
    return this.busy ? new Promise((r) => this.idle.push(r)) : Promise.resolve();
  }

  async close(): Promise<void> {
    await this.halt();
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
}

function work(setup: Setup): void {
  const port = parentPort!;
  const say = (r: Report) => port.postMessage(r);
  const control = new Int32Array(setup.control);
  const net = new NTupleNet(NETS[setup.net], new Float32Array(setup.weights));
  const learner = new Learner(net, { ...DEFAULT_LEARNER }, setup.seed);
  let games: GameResult[] = [];
  learner.onGame = (g) => games.push(g);
  let test: { game: number; ev: Evaluator } | null = null;

  port.on("message", (o: Order) => {
    if (o.do === "train") {
      learner.opts = { ...learner.opts, alpha: o.alpha };
      while (Atomics.load(control, GO)) {
        const { totalMoves, totalUpdates } = learner;
        learner.step(SLICE);
        say({ is: "played", moves: learner.totalMoves - totalMoves, updates: learner.totalUpdates - totalUpdates, games });
        games = [];
      }
    } else {
      while (Atomics.load(control, GO)) {
        if (!test) {
          const game = Atomics.add(control, NEXT, 1);
          if (game >= o.seeds.length) break;
          test = { game, ev: new Evaluator(net, [o.seeds[game]]) };
        }
        test.ev.step(SLICE);
        if (test.ev.done) {
          say({ is: "tested", game: test.game, result: test.ev.results[0] });
          test = null;
        }
      }
    }
    say({ is: "idle" });
  });
}

if (!isMainThread && (workerData as Setup | null)?.crew) work(workerData as Setup);
