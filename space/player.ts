/**
 * The bot, as in native/bot.c, for a web page: the endgame tables where they know a board, the network for the road to
 * a 32768 once it is on its way there (road.ts), and otherwise the general network, looking at every tile that can come
 * next.
 *
 * A board is 16 numbers from the top left on: 0 is empty, 1 is a 2, 16 is a 65536. Moves are 0 up, 1 right, 2 down and
 * 3 left.
 */
import { Table } from "./endgame.ts";
import { Network, turned } from "./network.ts";
import { GOAL, type Road } from "./road.ts";

const HALVE_FROM = 14; // a 16384
const FOLLOW = 0.1; // the least chance at which the tables' move is worth making
const OPTIMISM = 0.7; // what the network for the road to a 32768 hopes for, against what the tables know
const WON = 1e9; // a second 65536 beside the first

/** the cells of every row and column, in the order in which their tiles arrive, for each move */
const LANES = new Uint8Array(64);
for (let lane = 0; lane < 4; lane++)
  for (let i = 0; i < 4; i++) {
    LANES[4 * lane + i] = lane + 4 * i;
    LANES[16 + 4 * lane + i] = 4 * lane + 3 - i;
    LANES[32 + 4 * lane + i] = lane + 4 * (3 - i);
    LANES[48 + 4 * lane + i] = 4 * lane + i;
  }

/** Moves the tiles one way, as the game does. Returns the points, or -1 if nothing moves. */
export function move(from: Uint8Array, direction: number, to: Uint8Array): number {
  let points = 0, moved = false;
  for (let lane = 16 * direction, end = lane + 16; lane < end; lane += 4) {
    let n = 0, waiting = 0;
    for (let i = 0; i < 4; i++) {
      const tile = from[LANES[lane + i]!]!;
      if (!tile) continue;
      if (tile === waiting) {
        to[LANES[lane + n++]!] = tile + 1;
        points += 2 ** (tile + 1);
        waiting = 0;
        moved = true;
      } else {
        if (waiting) to[LANES[lane + n++]!] = waiting;
        waiting = tile;
      }
      if (n + (waiting ? 1 : 0) <= i) moved = true;
    }
    if (waiting) to[LANES[lane + n++]!] = waiting;
    while (n < 4) to[LANES[lane + n++]!] = 0;
  }
  return moved ? points : -1;
}

export const largest = (b: Uint8Array): number => {
  let top = 0;
  for (let k = 0; k < 16; k++) if (b[k]! > top) top = b[k]!;
  return top;
};

/**
 * 32768 16384 2048 looks like 16384 8192 2048, and like 8192 4096 2048: halving all tiles above a gap changes nothing
 * about which of them can be merged now. The network has practised most with an 8192, so from a 16384 on it gets to see
 * the board halved as often as that takes.
 */
function halve(b: Uint8Array, to: Uint8Array): void {
  to.set(b);
  for (let top; (top = largest(to)) >= HALVE_FROM; ) {
    let there = 0, gap = top - 1;
    for (let k = 0; k < 16; k++) there |= 1 << to[k]!;
    while (gap && (there >> gap) & 1) gap--;
    if (!gap) break; // every tile from 2 up: nothing to halve
    for (let k = 0; k < 16; k++) if (to[k]! > gap) to[k]!--;
  }
  for (let k = 0; k < 16; k++) if (to[k]! > 13) to[k] = 13;
}

const boards = (n: number) => Array.from({ length: n }, () => new Uint8Array(16));

export class Player {
  readonly network = new Network();
  readonly tables: Table[] = [];
  /** the network for the road to a 32768, once it is there */
  road: Road | undefined;
  /** did the last move come from a table? */
  byTable = false;

  // room to work in
  private readonly after = boards(4);
  private readonly points = [0, 0, 0, 0];
  private readonly next = new Uint8Array(16);
  private readonly nextAfter = new Uint8Array(16);
  private readonly small = new Uint8Array(16);
  private readonly smallAfter = new Uint8Array(16);

  /** How much of what the bot has learned is there: the network's three sets, and then the one for the road. */
  get parts(): number {
    return this.network.sets + (this.road ? 1 : 0);
  }
  /** How many of these parts it takes for a board, and for those that the next two moves can lead to. */
  static partsFor(b: Uint8Array): number {
    const top = largest(b);
    return top < 10 ? 1 : top < 11 ? 2 : top === GOAL - 1 ? 4 : 3;
  }

  /** The move for a board, or -1 if there is none. */
  choose(b: Uint8Array): number {
    const { after, points } = this;
    let wall = -1, walls = 0, some = false;
    this.byTable = false;
    for (let k = 0; k < 16; k++) if (b[k]! >= 16) walls++, (wall = k);
    for (let d = 0; d < 4; d++) points[d] = move(b, d, after[d]!);
    // a 65536 stays where it is, as a wall, until a second one joins it
    if (walls < 2) for (let d = 0; d < 4; d++) some ||= this.allowed(d, wall);
    if (!some) {
      let best = -1;
      for (let d = 0; d < 4; d++) if (points[d]! >= 0 && (best < 0 || points[d]! > points[best]!)) best = d;
      return best;
    }
    const along = this.road && largest(b) === GOAL - 1 ? this.road.choose(b, this.tables) : -1;
    const known = this.tableMove(b, wall, along < 0 ? FOLLOW : Math.max(OPTIMISM * this.road!.chance, Number.MIN_VALUE));
    if (known >= 0) {
      this.byTable = true;
      return known;
    }
    return along < 0 ? this.networkMove(b, wall) : along;
  }
  private allowed(d: number, wall: number): boolean {
    return this.points[d]! >= 0 && (wall < 0 || this.after[d]![wall]! >= 16);
  }

  private networkMove(b: Uint8Array, wall: number): number {
    const { after, points, small, smallAfter } = this;
    const worth = [0, 0, 0, 0];
    let best = -1;
    halve(b, small);
    for (let d = 0; d < 4; d++) {
      if (!this.allowed(d, wall)) continue;
      worth[d] = wall >= 0 && points[d]! >= 65536 ? WON : move(small, d, smallAfter);
    }
    for (let d = 0; d < 4; d++) {
      if (!this.allowed(d, wall)) continue;
      if (worth[d]! < WON) worth[d]! += this.expected(after[d]!, wall);
      if (best < 0 || worth[d]! > worth[best]!) best = d;
    }
    return best;
  }

  /** what a board after a move is worth: the average over every tile that can come */
  private expected(b: Uint8Array, wall: number): number {
    const { next, nextAfter, small, smallAfter, network } = this;
    let sum = 0, empty = 0;
    next.set(b);
    for (let k = 0; k < 16; k++) {
      if (b[k]) continue;
      empty++;
      for (let tile = 1; tile <= 2; tile++) {
        let top = 0, any = false;
        next[k] = tile;
        halve(next, small);
        for (let d = 0; d < 4; d++) {
          const points = move(next, d, nextAfter);
          if (points < 0 || (wall >= 0 && nextAfter[wall]! < 16)) continue;
          let v = WON;
          if (wall < 0 || points < 65536) {
            v = move(small, d, smallAfter);
            halve(nextAfter, smallAfter);
            v += network.value(smallAfter);
          }
          if (!any || v > top) top = v;
          any = true;
        }
        sum += top * (tile === 1 ? 0.9 : 0.1);
      }
      next[k] = 0;
    }
    return sum / empty;
  }

  /**
   * The best move by the tables, or -1: to a board with the six largest tiles in place in one of its turns, all
   * different, and the smallest where another can get to it. Or away from one, if the next move can put them back. Its
   * chance has to be at least `least`.
   */
  private tableMove(b: Uint8Array, wall: number, least: number): number {
    const count = new Uint8Array(18);
    let v = 16, n = 0, big = 0;
    for (let k = 0; k < 16; k++) count[b[k]!]!++;
    for (; v && n < 6 && count[v]! < 2; v--)
      if (count[v]) {
        n++;
        big |= 1 << v;
      }
    const T = v + 1, table = n === 6 ? this.tables.find((table) => table.T === T) : undefined;
    if (!table) return -1;
    let best = -1, chance = 0;
    for (let turn = 0; turn < 8; turn++) {
      const now = inPlace(b, turn, T, big);
      for (let d = 0; d < 4; d++) {
        if (!this.allowed(d, wall)) continue;
        const a = this.after[d]!;
        let c = 0;
        if (inPlace(a, turn, T, big)) c = table.chance(packed(a, turn, 0), packed(a, turn, 8));
        else if (now) {
          // the large tiles become stand-ins before the move, so that another T made by it isn't taken for one of the six
          const standIns = b.slice(), shifted = new Uint8Array(16);
          for (let i = 0; i < 6; i++) standIns[turned(i, turn)] = 10 + i;
          move(standIns, d, shifted);
          c = table.trip(packed(shifted, turn, 0), packed(shifted, turn, 8));
        }
        if (c >= least && c > chance) {
          chance = c;
          best = d;
        }
      }
    }
    return best;
  }
}

/** eight cells of a board in one of its turns, 4 bits each */
function packed(b: Uint8Array, turn: number, from: number): number {
  let x = 0;
  for (let k = 7; k >= 0; k--) x = (x << 4) | (b[turned(from + k, turn)]! & 15);
  return x;
}
function inPlace(b: Uint8Array, turn: number, smallest: number, big: number): boolean {
  let seen = 0, reached = false;
  for (let i = 0; i < 6; i++) {
    const tile = b[turned(i, turn)]!;
    seen |= 1 << tile;
    reached ||= tile === smallest && i >= 2; // the cells before are walled in by the others
  }
  return reached && seen === big;
}
