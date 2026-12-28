/**
 * Exact endgame tables, as in native/endgame.h, for a web page: the chance of joining another tile T with F while the six
 * largest tiles stay where they are, F being the smallest of them:
 *
 *   A B C D
 *   E F . .
 *   . . . .
 *   . . . .
 *
 * It counts once the new T is beside F: the next move joins them, and after that the rest falls together. A T made
 * anywhere else counts for the chance that it gets there with one more tile on the board.
 *
 * A move may shift one of them if the next move puts it back. Every board that can come up from an empty start is worked
 * out once and kept. Each new tile adds to the sum, so no board can come back and a plain depth-first walk is enough.
 *
 * A board is two whole numbers with 4 bits for each cell: the upper two rows and the lower two, the top left one lowest.
 */

/** How many boards a table has, for each T: 256 is the last step to a 16384, and 512 the one to a 32768. */
const BOARDS: Record<number, number> = { 8: 34e6, 9: 69e6 };
/** room for them, and some to spare, or finding one takes too long */
const ROOM: Record<number, number> = { 8: 41e6, 9: 82e6 };
const OVER = 8192; // at the end, for boards that have to go further than the last place

const IN_PLACE = 0xffffff, STAND_IN = 0xfedcba; // the six, and what they are while a table is made

const rowLeft = new Uint16Array(65536), rowRight = new Uint16Array(65536);
// a column that slides up or down, as it lies in the upper rows and in the lower ones
const upHigh = new Int32Array(65536), upLow = new Int32Array(65536), downHigh = new Int32Array(65536), downLow = new Int32Array(65536);
const mirrorRow = (v: number) => ((v & 15) << 12) | ((v & 0xf0) << 4) | ((v & 0xf00) >> 4) | (v >> 12);
for (let v = 0; v < 65536; v++) {
  const out = [0, 0, 0, 0];
  let n = 0, waiting = 0;
  for (let k = 0; k < 16; k += 4) {
    const tile = (v >> k) & 15;
    if (!tile) continue;
    if (waiting === tile) {
      out[n++] = Math.min(tile + 1, 15);
      waiting = 0;
    } else {
      if (waiting) out[n++] = waiting;
      waiting = tile;
    }
  }
  if (waiting) out[n] = waiting;
  const to = out[0]! | (out[1]! << 4) | (out[2]! << 8) | (out[3]! << 12);
  rowLeft[v] = to;
  rowRight[mirrorRow(v)] = mirrorRow(to);
}
for (let v = 0; v < 65536; v++) {
  const up = rowLeft[v]!, down = rowRight[v]!;
  upHigh[v] = (up & 15) | ((up & 0xf0) << 12);
  upLow[v] = ((up >> 8) & 15) | ((up >> 12) << 16);
  downHigh[v] = (down & 15) | ((down & 0xf0) << 12);
  downLow[v] = ((down >> 8) & 15) | ((down >> 12) << 16);
}
const column = (high: number, low: number, x: number) => ((high >>> x) & 15) | ((high >>> (12 + x)) & 0xf0) | (((low >>> x) & 15) << 8) | (((low >>> (16 + x)) & 15) << 12);

/** the boards after the four moves, as pairs: up, right, down, left. One that doesn't change can't be made. */
const after = new Int32Array(8), moves = new Int32Array(8);
function allMoves(high: number, low: number): void {
  const a = column(high, low, 0), b = column(high, low, 4), c = column(high, low, 8), d = column(high, low, 12);
  after[0] = upHigh[a]! | (upHigh[b]! << 4) | (upHigh[c]! << 8) | (upHigh[d]! << 12);
  after[1] = upLow[a]! | (upLow[b]! << 4) | (upLow[c]! << 8) | (upLow[d]! << 12);
  after[2] = rowRight[high & 0xffff]! | (rowRight[high >>> 16]! << 16);
  after[3] = rowRight[low & 0xffff]! | (rowRight[low >>> 16]! << 16);
  after[4] = downHigh[a]! | (downHigh[b]! << 4) | (downHigh[c]! << 8) | (downHigh[d]! << 12);
  after[5] = downLow[a]! | (downLow[b]! << 4) | (downLow[c]! << 8) | (downLow[d]! << 12);
  after[6] = rowLeft[high & 0xffff]! | (rowLeft[high >>> 16]! << 16);
  after[7] = rowLeft[low & 0xffff]! | (rowLeft[low >>> 16]! << 16);
}

// a chance is kept in 11 bits as 1 + 2046 times its square root: the chances of the last tiles need fine steps
const DECODED = Float64Array.from({ length: 2048 }, (_, c) => (c ? ((c - 1) / 2046) ** 2 : 0));
const encoded = (chance: number) => 1 + Math.floor(Math.sqrt(chance) * 2046 + 0.5);

const DEEPEST = 1300; // new tiles in a row: more than ten cells can take
const MOVES = 80; // ten free cells, two tiles, four moves

export class Table {
  readonly T: number;
  /** 21 bits to tell boards apart and 11 for the chance. A board's place follows from the rest of its number. */
  readonly places: Uint32Array;
  boards = 0;
  /** hears now and then how much of the table is there, from 0 to 1 */
  progress = (_share: number): void => {};
  private readonly scale: number;
  private readonly pairs: Int32Array; // cells as one number: two of them, and four
  private readonly fours: Int32Array;
  private readonly step2: number;
  private readonly step6: number;
  private making = false;

  /** An empty table, or with `places` one that has been made already. */
  constructor(T: number, places?: Uint32Array) {
    this.T = T;
    this.places = places ?? new Uint32Array(ROOM[T]! + OVER);
    this.scale = (this.places.length - OVER) / 2 ** 32;
    this.fours = Int32Array.from({ length: 65536 }, (_, v) => (v & 15) + T * (((v >> 4) & 15) + T * (((v >> 8) & 15) + T * (v >> 12))));
    this.pairs = this.fours.slice(0, 256);
    this.step2 = T * T;
    this.step6 = T ** 6;
  }

  /** a number of its own for every board, well mixed: each step can be undone */
  private number(high: number, low: number): number {
    let n = (this.pairs[high >>> 24]! + this.step2 * this.fours[low & 0xffff]! + Math.imul(this.step6, this.fours[low >>> 16]!)) | 0;
    n = Math.imul(n ^ (n >>> 16), 0x85ebca6b);
    n = Math.imul(n ^ (n >>> 13), 0xc2b2ae35);
    return n ^ (n >>> 16);
  }
  private find(n: number): number {
    const places = this.places, tag = n << 11;
    for (let i = Math.floor((n >>> 0) * this.scale); ; i++) {
      const place = places[i]!;
      if (place === 0) return 0;
      if ((place ^ tag) >>> 11 === 0) return place & 2047;
    }
  }
  private keep(n: number, chance: number): void {
    const places = this.places;
    let i = Math.floor((n >>> 0) * this.scale);
    while (places[i] !== 0) if (++i >= places.length - 1) throw new Error("no room in the table");
    places[i] = (n << 11) | encoded(chance);
    if (++this.boards % 500_000 === 0) this.progress(Math.min(this.boards / BOARDS[this.T]!, 1));
  }
  /** is there a T outside the six? */
  private made(high: number, low: number): boolean {
    return this.T === 8 ? ((high & 0x88000000) | (low & 0x88888888)) !== 0 : (((high >>> 3) & high & 0x11000000) | ((low >>> 3) & low & 0x11111111)) !== 0;
  }

  /** There is a T outside the six. Does it get beside the one in F? */
  private finish(high: number, low: number): number {
    if (this.beside(high, low)) return 1;
    const six = high & IN_PLACE;
    let sum = 0, empty = 0;
    for (let k = 6; k < 16; k++) {
      const shift = (k & 7) * 4;
      if (((k < 8 ? high : low) >>> shift) & 15) continue;
      empty++;
      for (let tile = 1; tile <= 2; tile++) {
        allMoves(k < 8 ? high | (tile << shift) : high, k < 8 ? low : low | (tile << shift));
        for (let d = 0; d < 8; d += 2)
          if ((after[d]! & IN_PLACE) === six && this.beside(after[d]!, after[d + 1]!)) {
            sum += tile === 1 ? 0.9 : 0.1;
            break;
          }
      }
    }
    return empty ? sum / empty : 0;
  }
  /** is there a T to the right of F or below it? */
  private beside(high: number, low: number): boolean {
    return ((high >>> 24) & 15) >= this.T || ((low >>> 4) & 15) >= this.T;
  }

  /** The chance for a board after a move, with its six in place. A board that isn't in a finished table has none. */
  chance(high: number, low: number, depth = 0): number {
    if (this.made(high, low)) return this.finish(high, low);
    const n = this.number(high, low), c = this.find(n);
    return c ? DECODED[c]! : this.making ? this.workOut((high & ~IN_PLACE) | STAND_IN, low, n, depth) : 0;
  }

  /** After a move that shifted some of the six, now stand-ins: the chance if the next move puts them back. */
  trip(high: number, low: number, depth = 0): number {
    let sum = 0, empty = 0;
    for (let k = 0; k < 16; k++) {
      const shift = (k & 7) * 4;
      if (((k < 8 ? high : low) >>> shift) & 15) continue;
      empty++;
      for (let tile = 1; tile <= 2; tile++) {
        const h = k < 8 ? high | (tile << shift) : high, l = k < 8 ? low : low | (tile << shift);
        allMoves(h, l);
        const a0 = after[0]!, a1 = after[1]!, a2 = after[2]!, a3 = after[3]!, a4 = after[4]!, a5 = after[5]!, a6 = after[6]!, a7 = after[7]!;
        let best = this.home(a0, a1, depth);
        if (best < 1) best = Math.max(best, this.home(a2, a3, depth));
        if (best < 1) best = Math.max(best, this.home(a4, a5, depth));
        if (best < 1) best = Math.max(best, this.home(a6, a7, depth));
        sum += best * (tile === 1 ? 0.9 : 0.1);
      }
    }
    return empty ? sum / empty : 0;
  }
  /** its chance if the six are back in place */
  private home(high: number, low: number, depth: number): number {
    return (high & IN_PLACE) === STAND_IN ? this.chance(high, low, depth) : 0;
  }

  // what each depth of the walk is still busy with
  private best!: Float64Array;
  private todo!: Int32Array; // the board in two parts, its number and which new tile it belongs to
  private out!: Int32Array; // the same without the number

  /** Works out every board that can come up, from one with only the six. Takes minutes. */
  make(high = STAND_IN, low = 0): void {
    this.best = new Float64Array(DEEPEST * 20);
    this.todo = new Int32Array(DEEPEST * MOVES * 4);
    this.out = new Int32Array(DEEPEST * MOVES * 3);
    this.making = true;
    this.chance(high, low);
    this.making = false;
    this.best = this.todo = this.out = undefined!;
  }

  private workOut(high: number, low: number, number: number, depth: number): number {
    const { best, todo, out } = this;
    const b = depth * 20, t = depth * MOVES * 4, o = depth * MOVES * 3;
    let left = 0, away = 0, tiles = 0;
    for (let k = 6; k < 16; k++) {
      const shift = (k & 7) * 4;
      if (((k < 8 ? high : low) >>> shift) & 15) continue;
      for (let tile = 1; tile <= 2; tile++, tiles++) {
        const h = k < 8 ? high | (tile << shift) : high, l = k < 8 ? low : low | (tile << shift);
        let top = 0;
        allMoves(h, l);
        moves.set(after); // finish() needs `after` too
        for (let d = 0; d < 8; d += 2) {
          const ah = moves[d]!, al = moves[d + 1]!;
          if (ah === h && al === l) continue;
          if ((ah & IN_PLACE) !== STAND_IN) {
            const i = o + 3 * away++;
            out[i] = ah;
            out[i + 1] = al;
            out[i + 2] = tiles;
            continue;
          }
          if (this.made(ah, al)) {
            if (top < 1) top = Math.max(top, this.finish(ah, al));
            continue;
          }
          const n = this.number(ah, al), c = this.find(n);
          if (c) {
            if (DECODED[c]! > top) top = DECODED[c]!;
          } else {
            const i = t + 4 * left++;
            todo[i] = ah;
            todo[i + 1] = al;
            todo[i + 2] = n;
            todo[i + 3] = tiles;
          }
        }
        best[b + tiles] = top;
      }
    }
    for (let i = t, end = t + 4 * left; i < end; i += 4) {
      const which = b + todo[i + 3]!;
      if (best[which]! >= 1) continue;
      const c = this.find(todo[i + 2]!);
      const v = c ? DECODED[c]! : this.workOut(todo[i]!, todo[i + 1]!, todo[i + 2]!, depth + 1);
      if (v > best[which]!) best[which] = v;
    }
    for (let i = o, end = o + 3 * away; i < end; i += 3) {
      const which = b + out[i + 2]!;
      if (best[which]! >= 1) continue;
      const v = this.trip(out[i]!, out[i + 1]!, depth + 1);
      if (v > best[which]!) best[which] = v;
    }
    let sum = 0;
    for (let i = 0; i < tiles; i += 2) sum += best[b + i]! * 0.9 + best[b + i + 1]! * 0.1;
    if (tiles) sum *= 2 / tiles;
    this.keep(number, sum);
    return DECODED[encoded(sum)]!;
  }
}
