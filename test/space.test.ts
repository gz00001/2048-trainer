// The web page where the bot plays (space/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import vm from "node:vm";
import { move as moveInCore } from "../src/core/board.ts";
import { Table } from "../space/endgame.ts";
import { type Part, turned } from "../space/network.ts";
import { Player, largest, move } from "../space/player.ts";
import { EARLY, Road, inFile, longest, roadOf, stageSize } from "../space/road.ts";
import { writePieces } from "../space/squeeze.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const original = process.env.ORIGINAL_2048 ?? join(homedir(), "trainer-2048", "official");
const work = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "space-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));

/** random numbers that are the same every time */
function numbers(seed: number) {
  return (below: number) => {
    seed = (Math.imul(seed, 0x5851f42d) + 0x14057b7f) >>> 0;
    return Math.floor((seed / 2 ** 32) * below);
  };
}

test("tiles move as in src/core", () => {
  const any = numbers(1), mine = new Uint8Array(16), theirs = new Uint8Array(16);
  for (let n = 0; n < 20_000; n++) {
    const high = 2 + any(16), board = Uint8Array.from({ length: 16 }, () => (any(3) ? any(high) : 0));
    for (let d = 0; d < 4; d++) {
      const points = move(board, d, mine), expected = moveInCore(board, d, theirs);
      assert.equal(points, expected, `${board} ${d}`);
      if (points >= 0) assert.deepEqual(mine, theirs, `${board} ${d}`);
    }
  }
});

test("the endgame tables hold the exact chances", () => {
  const SIX = [10, 11, 12, 13, 14, 15];
  // when the second row slides to the right, the six aren't in place in a mirror: the fifth and the sixth have swapped places
  const home = (b: Uint8Array) => SIX.every((tile, k) => b[k] === tile);
  /** the average over every tile that can come of the best that `worth` finds */
  const average = (b: Uint8Array, worth: (after: Uint8Array) => number) => {
    let sum = 0, empty = 0;
    for (let k = 0; k < 16; k++) {
      if (b[k]) continue;
      empty++;
      for (const [tile, share] of [[1, 0.9], [2, 0.1]] as const) {
        const next = b.slice(), after = new Uint8Array(16);
        next[k] = tile;
        let best = 0;
        for (let d = 0; d < 4; d++) if (move(next, d, after) >= 0) best = Math.max(best, worth(after.slice()));
        sum += share * best;
      }
    }
    return empty ? sum / empty : 0;
  };
  const packed = (b: Uint8Array, from: number) => b.subarray(from, from + 8).reduceRight((x, tile) => (x << 4) | tile, 0);

  for (const [T, rest] of [[8, [0, 4, 7, 0, 7, 4, 4, 6, 2, 1]], [8, [0, 6, 7, 4, 6, 6, 3, 0, 6, 1]], [9, [4, 5, 7, 8, 0, 0, 8, 5, 2, 0]], [9, [8, 0, 5, 0, 7, 6, 7, 7, 1, 3]], [8, [0, 0, 2, 1, 7, 6, 0, 7, 6, 5]]] as [number, number[]][]) {
    const known = new Map<string, number>();
    /** the second T is beside the first one, which is the sixth: the next move joins them */
    const beside = (b: Uint8Array) => b[6] === T || b[9] === T;
    const chance = (b: Uint8Array): number => {
      // a second T somewhere else has to get there with one more tile on the board
      if (b.subarray(6).includes(T)) return beside(b) ? 1 : average(b, (after) => (home(after) && beside(after) ? 1 : 0));
      const key = b.join();
      let c = known.get(key);
      if (c === undefined) {
        c = average(b, (after) => (home(after) ? chance(after) : average(after, (again) => (home(again) ? chance(again) : 0))));
        known.set(key, c);
      }
      return c;
    };
    const board = Uint8Array.from([...SIX, ...rest]), exact = chance(board);
    const table = new Table(T, new Uint32Array(3 * known.size + 10_000));
    table.make(packed(board, 0), packed(board, 8));
    assert.ok(known.size > 200 && exact > 0.01 && exact < 0.99, `${known.size} boards, ${exact}`);
    assert.ok(Math.abs(table.chance(packed(board, 0), packed(board, 8)) - exact) < 0.002);
    // the table leaves out boards beside a sure win: nobody has to know their chances
    let left = known.size - table.boards;
    for (const [key, c] of known) {
      const b = Uint8Array.from(key.split(","), Number), got = table.chance(packed(b, 0), packed(b, 8));
      if (got === 0 && c > 0.002) left--;
      else assert.ok(Math.abs(got - c) < 0.002, `${key}: ${got}, not ${c}`);
    }
    assert.ok(left >= 0, `${-left} boards that should be in the table aren't`);
  }
});

test("the player makes the move that the tables like best, in every turn of the board", () => {
  const player = new Player(), table = new Table(8, new Uint32Array(3e6));
  read(player, nothing());
  player.tables.push(table);
  // 128 and 128 side by side below the 256: only left makes another one beside it
  const board = [13, 12, 11, 10, 9, 8, 1, 2, 2, 7, 7, 1, 1, 2, 1, 2];
  const after = new Uint8Array(16), without = new Player();
  read(without, nothing());
  for (let turn = 0; turn < 8; turn++) {
    const b = new Uint8Array(16);
    for (let k = 0; k < 16; k++) {
      let row = k >> 2, column = k & 3;
      if (turn & 1) row = 3 - row;
      if (turn & 2) column = 3 - column;
      b[turn & 4 ? 4 * column + row : 4 * row + column] = board[k]!;
    }
    const d = player.choose(b);
    assert.ok(player.byTable, `turn ${turn}`);
    move(b, d, after);
    const [one, two] = [after.indexOf(8), after.lastIndexOf(8)];
    assert.ok(two - one === 4 || (two - one === 1 && two % 4 > 0), `turn ${turn}: ${d} puts them at ${one} and ${two}`);
    // without the table the network plays
    assert.ok(without.choose(b) >= 0 && !without.byTable);
  }
});

const pack = (file: string, folder: string) => execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "space", "pack.ts"), file, folder]);
const joined = (folder: string, name: string, pieces: number) => gunzipSync(Buffer.concat(Array.from({ length: pieces }, (_, i) => readFileSync(join(folder, `${name}-${i}.bin`)))));

/** gives a player the network that pack.ts put in a folder */
function read(player: Player, folder: string) {
  const parts: Part[] = JSON.parse(readFileSync(join(folder, "network.json"), "utf8"));
  parts.forEach(({ pieces, goal }, p) => {
    const data = new Uint8Array(joined(folder, `network-${p}`, pieces)).buffer;
    if (goal) player.roads[goal] = new Road(data);
    else player.network.add(data);
  });
}

type RoadInFile = { goal: number; first?: number; from?: number; rest?: number; weights?: [number, number][] };
/** A file as in native/net.h, with a network that knows nothing but some weights of its roads, in 1/2048. `null`: one from before the roads. */
function networkFile(name: string, roads: RoadInFile[] | null): string {
  const head = Buffer.alloc(76), parts = [head], end = Buffer.alloc(4, 0xff);
  head.write(roads ? "2048NET2" : "2048NET1", "latin1");
  [0, 12, 13, 14, 15].forEach((from, i) => head.writeInt32LE(from, 12 + 4 * i));
  end.copy(head, 72);
  if (roads) parts.push(Buffer.from(Uint32Array.of(roads.length).buffer));
  for (const { goal, first = EARLY, from = first, rest = 0, weights = [] } of roads ?? []) {
    const road = Buffer.alloc(116);
    [goal, first, from, 0].forEach((n, i) => road.writeInt32LE(n, 4 * i));
    for (let w = first; w <= longest(goal); w++) road.writeUInt32LE(road.readUInt32LE(12) + stageSize(goal, w), 12);
    for (let w = 0; w < 12; w++) {
      road.writeFloatLE(0.02, 16 + 4 * w); // the best chance that a board can have
      road.writeFloatLE(rest, 64 + 4 * w);
    }
    road.writeFloatLE(0.6, 112);
    parts.push(road);
    for (const [cell, steps] of weights) {
      const block = Buffer.alloc(4 + 512 + 4), at = cell % 4096;
      block.writeUInt32LE(Math.floor(cell / 4096), 0);
      block[4 + (at >> 3)] = 1 << (at & 7);
      block.writeInt16LE(steps, 516);
      parts.push(block);
    }
    parts.push(end);
  }
  writeFileSync(join(work, name), Buffer.concat([...parts, Buffer.alloc(8)]));
  return join(work, name);
}

const packed = new Map<string, string>();
/** the packed parts of a network that has learned nothing, with these roads */
function nothing(goals: number[] | null = [14, 15, 16]): string {
  const name = `nothing-${goals}`;
  if (!packed.has(name)) {
    const folder = join(work, name);
    pack(networkFile(`${name}.net`, goals && goals.map((goal) => ({ goal }))), folder);
    // in two pieces each: the parts of a real network are that large
    const parts: Part[] = JSON.parse(readFileSync(join(folder, "network.json"), "utf8"));
    parts.forEach((part, p) => {
      const data = readFileSync(join(folder, `network-${p}-0.bin`));
      assert.equal(part.pieces, 1);
      part.pieces = 2;
      [data.subarray(0, 40), data.subarray(40)].forEach((piece, i) => writeFileSync(join(folder, `network-${p}-${i}.bin`), piece));
    });
    writeFileSync(join(folder, "network.json"), JSON.stringify(parts));
    packed.set(name, folder);
  }
  return packed.get(name)!;
}

test("no file of the packed network is too large to upload, and together they are the whole of it", () => {
  const data = randomBytes(21e6), { pieces, bytes } = writePieces(work, "large", data);
  const sizes = Array.from({ length: pieces }, (_, i) => statSync(join(work, `large-${i}.bin`)).size);
  assert.ok(pieces === 3 && sizes.every((size) => size > 0 && size <= 10e6), sizes.join());
  assert.equal(sizes.reduce((sum, size) => sum + size), bytes);
  assert.ok(joined(work, "large", pieces).equals(data));
});

test("a road counts its weights as in the file, also those that nobody has learned", () => {
  const chance = (x: number) => 0.02 / (1 + Math.exp(-x));
  // the road to a 1024 has only one length of the chain: a 512, 256, 128 and 64
  const board = Uint8Array.from([9, 8, 7, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  const player = (road: RoadInFile) => {
    const folder = join(work, `road-${JSON.stringify(road).replace(/\W+/g, "-")}`), one = new Player();
    pack(networkFile("road.net", [road]), folder);
    read(one, folder);
    return one;
  };
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-7, `${a}, not ${b}`);
  // 0.01 is 20.48 steps of 1/2048, and the player in C rounds that. There are 104 of them
  for (const [rest, steps] of [[0, 0], [0.01, 20], [-0.3, -614]] as const) {
    const road = player({ goal: 10, rest }).roads[10]!;
    assert.ok(road.choose(board, []) >= 0);
    near(road.chance, chance((104 * steps) / 2048));
  }
  // the first weight of all is for six empty cells in the shape of the first pattern
  const coded = Uint8Array.from([15, 15, 14, 13, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const places = [0, 1, 2, 3, 4, 5, 6, 7].filter((turn) => [0, 1, 2, 3, 4, 5].every((k) => !coded[turned(k, turn)])).length;
  assert.ok(places > 0);
  for (const steps of [20 + 80, 20 - 8 * 300]) {
    const road = player({ goal: 10, rest: 0.01, weights: [[0, steps]] }).roads[10] as unknown as { worth(b: Uint8Array, length: number): number };
    near(road.worth(coded, 4), chance(((104 - places) * 20 + places * steps) / 2048));
  }

  // a road whose first stage hasn't started yet leaves those boards to the rest of the network
  const late = player({ goal: 11, from: 5 }), starts = Uint8Array.from([10, 9, 8, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.equal(late.roads[11]!.choose(starts, []), -1);
  assert.ok(late.choose(starts) >= 0);
  starts[7] = 6;
  assert.ok(late.roads[11]!.choose(starts, []) >= 0);
  near(late.roads[11]!.chance, chance(0));

  // A road that starts with its first tile. In the file the first three lengths come last, the longest of them first.
  assert.deepEqual([inFile(11, 4), inFile(11, 1), inFile(10, 2)], [[4, 5], [4, 5, 3, 2, 1], [4, 3, 2]]);
  const size = (...lengths: number[]) => lengths.reduce((sum, w) => sum + stageSize(11, w), 0);
  // the first weight of each length: six empty cells once more
  const firsts = [4, 5, 3, 2, 1].map((w, i): [number, number] => [size(...[4, 5, 3, 2, 1].slice(0, i)), 20 + 80 * w]);
  for (const from of [1, 2, 4]) {
    const early = player({ goal: 11, first: 1, from, rest: 0.01, weights: firsts }), road = early.roads[11] as unknown as { worth(b: Uint8Array, length: number): number; from: number };
    assert.equal(road.from, from);
    // one, two, three, four and five large tiles, with the first of them as 15, 14 and 13, and any others as 15
    for (const [w, tiles] of [[1, [15]], [2, [15, 14]], [3, [15, 14, 13]], [4, [15, 15, 14, 13]], [5, [15, 15, 15, 14, 13]]] as [number, number[]][]) {
      if (w < from) continue;
      const b = Uint8Array.from([...tiles, 1, ...Array(15 - tiles.length).fill(0)]);
      const places = [0, 1, 2, 3, 4, 5, 6, 7].filter((turn) => [0, 1, 2, 3, 4, 5].every((k) => !b[turned(k, turn)])).length;
      assert.ok(places > 0);
      near(road.worth(b, w), chance(((104 - places) * 20 + places * (20 + 80 * w)) / 2048));
    }
    const one = Uint8Array.from([10, 3, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    assert.equal(early.roads[11]!.choose(one, []) >= 0, from === 1);
    // network.json says it too, for the page before it has the road
    const parts: Part[] = JSON.parse(readFileSync(join(work, `road-${JSON.stringify({ goal: 11, first: 1, from, rest: 0.01, weights: firsts }).replace(/\W+/g, "-")}`, "network.json"), "utf8"));
    assert.equal(parts.at(-1)!.from, from);
  }

  // a road also helps on the way to larger tiles. The same boards as in native/check.c, with roads to a 1024 and a 32768
  const seen = new Uint8Array(16), cells = (digits: string) => Uint8Array.from(digits, (digit) => parseInt(digit, 17));
  for (const [there, goal, as = there] of [
    ["edcb010203000000", 15],
    ["fdcb010203000000", 15, "edcb010203000000"],
    ["fecb010203000000", 15, "edcb010203000000"],
    ["fedb010203000000", 15, "edcb010203000000"],
    ["fecba10203000000", 15, "edcba10203000000"],
    ["fed0a10203000000", 10, "9870610203000000"],
    ["eecb010203000000", 0],
    ["fddb010203000000", 0],
    ["fdcbb10203000000", 0],
    ["9876010203000000", 10],
    ["f987610203000000", 10, "9876510203000000"],
    ["a876010203000000", 10, "9876010203000000"],
    ["b876010203000000", 10, "9876010203000000"],
    ["gdcb010203000000", 15, "edcb010203000000"], // with a 65536
    ["0000000000000021", 0],
  ] as [string, number, string?][]) {
    assert.equal(roadOf(cells(there), (to) => (to === 10 || to === 15 ? EARLY : undefined), seen), goal, there);
    if (goal) assert.deepEqual(seen, cells(as), there);
  }
});

/** The page's own scripts with only as much of a browser around them as they use. `frame` draws one picture. */
function open(page: string, download: (file: string) => Response, { fine = true, memory = 8 as number | undefined, note = null as string | null } = {}) {
  const element = () => ({ style: { set: {} as Record<string, string>, setProperty(name: string, to: string) { this.set[name] = to; } }, classes: new Set<string>(), get classList() { const { classes } = this; return { add() {}, remove() {}, toggle: (name: string, on: boolean) => void (on ? classes.add(name) : classes.delete(name)) }; }, className: "", childNodes: [] as unknown[], appendChild(one: unknown) { this.childNodes.push(one); }, removeChild(one: unknown) { this.childNodes.splice(this.childNodes.indexOf(one), 1); }, on: {} as Record<string, () => void>, addEventListener(name: string, f: () => void) { this.on[name] = f; }, textContent: "", value: "2", max: 0, checked: false, disabled: false });
  const parts: Record<string, ReturnType<typeof element>> = {}, asked: string[] = [], quiet: string[] = [], workers: string[] = [];
  const makers: Record<number, Worker> = {}, stored: Record<string, string> = note === null ? {} : { "bot-table": note };
  let now = 0, frames: ((now: number) => void)[] = [];
  /** the bot's worker, with the real script. For one that makes a table, the test says what it does. */
  class Worker {
    onmessage: (event: { data: unknown }) => void = () => {};
    onerror: () => void = () => {};
    terminate() {}
    inside: Record<string, any> = {};
    constructor(script: string) {
      workers.push(script);
      if (script === "bot/tables.js") {
        this.inside = { onmessage: ({ data }: { data: number }) => (makers[data] = this) };
        return;
      }
      const pass = (data: unknown) => setImmediate(() => this.onmessage({ data: structuredClone(data) }));
      this.inside = { console: { error: (e: unknown) => quiet.push(String(e)) }, URL, Response, Blob, DecompressionStream, setTimeout, location: { href: `http://page/${script}` }, postMessage: pass, fetch: async (url: URL) => (asked.push(url.pathname), download(join(page, url.pathname))) };
      this.inside.self = this.inside;
      vm.runInNewContext(readFileSync(join(page, script), "utf8"), this.inside);
    }
    postMessage(data: unknown) { setImmediate(() => this.inside.onmessage({ data: structuredClone(data) })); }
  }
  const context: Record<string, any> = { console, Worker, navigator: { deviceMemory: memory }, matchMedia: () => ({ matches: fine }), addEventListener() {}, sessionStorage: { setItem: (name: string, text: string) => (stored[name] = text), getItem: (name: string) => stored[name] ?? null }, document: { getElementById: (id: string) => (parts[id] ??= element()), querySelector: (what: string) => (parts[what] ??= element()), createElement: element, body: (parts.body = element()) }, performance: { now: () => now } };
  context.window = context;
  context.requestAnimationFrame = (f: (now: number) => void) => frames.push(f);
  vm.createContext(context);
  context.Input = class { events: Record<string, ((data?: unknown) => void)[]> = {}; on(name: string, f: () => void) { (this.events[name] ??= []).push(f); } emit(name: string, data?: unknown) { for (const f of this.events[name] ?? []) f(data); } };
  context.Screen = class { drawn = 0; wins = 0; actuate(_grid: unknown, state: { terminated: boolean; won: boolean; over: boolean }) { this.drawn++; if (state.terminated && !state.over) this.wins++; } continueGame() {} };
  context.Store = class { best = 0; getGameState() { return null; } setGameState() {} clearGameState() {} getBestScore() { return this.best; } setBestScore(score: number) { this.best = score; } };
  for (const file of ["js/grid.js", "js/tile.js", "js/game_manager.js", "bot/bot.js"]) vm.runInContext(readFileSync(join(page, file), "utf8"), context);
  const game = vm.runInContext("new GameManager(4, Input, Screen, Store)", context);
  return {
    game, context, document: element, parts, asked, quiet, workers, makers, stored,
    moves: () => context.bot.moves() as number,
    board: () => context.bot.board() as string,
    frame() { now += 1000 / 60; const due = frames; frames = []; for (const f of due) f(now); },
  };
}

test("the bot plays the original on the web page, and the visitor can take over", { skip: existsSync(join(original, "index.html")) && existsSync(join(root, "node_modules", "esbuild")) ? false : "needs the original 2048 and npm install" }, async () => {
  const page = join(work, "page");
  execFileSync(process.execPath, [join(root, "space", "make-page.mjs"), original, nothing(), page]);
  const html = readFileSync(join(page, "index.html"), "utf8");
  assert.match(html, /It downloads \d+ MB to start with, and \d+ MB more once the tiles get large\. If it makes a 32768, that takes another \d+ MB\. On a computer/);
  for (const [, file] of html.matchAll(/(?:src|href)="(?!http)([^"]+)"/g)) assert.ok(existsSync(join(page, file!)), file);
  for (const file of ["js/game_manager.js", "js/grid.js", "js/tile.js", "style/main.css"]) assert.deepEqual(readFileSync(join(page, file)), readFileSync(join(original, file)), file);

  let failing = true;
  const visitor = open(page, (file) => (failing ? new Response("", { status: 503 }) : new Response(readFileSync(file))));
  const line = () => visitor.parts["bot-line"]!.textContent;
  const until = async (what: string, there: () => boolean) => {
    for (const end = Date.now() + 30_000; !there(); await new Promise((done) => setImmediate(done))) {
      assert.ok(Date.now() < end, `${what}: ${visitor.moves()} moves, "${line()}"`);
      visitor.frame();
    }
  };
  // the download fails at first, and it tries again by itself
  await until("trouble", () => /Trying again/.test(line()));
  assert.equal(visitor.moves(), 0);
  failing = false;
  await until("the first move", () => visitor.moves() > 0);
  assert.match(line(), /The bot is playing/);
  assert.match(visitor.quiet.join(), /503/);

  // tiles slide and pop up between two moves, and the visitor can switch that off
  const motion = () => [visitor.parts.body!.classes.has("bot-still"), visitor.parts.body!.style.set["--bot-slide"], visitor.parts.body!.style.set["--bot-pop"]];
  visitor.parts["bot-animations"]!.checked = true;
  for (const [step, slide, pop] of [["0", 100, 200], ["2", 50, 33], ["3", 23, 0]] as const) {
    visitor.parts["bot-speed"]!.value = step;
    visitor.parts["bot-speed"]!.on.input!();
    const [still, a, b] = motion();
    assert.deepEqual([still, Math.round(parseFloat(String(a))), Math.round(parseFloat(String(b)))], [false, slide, pop]);
  }
  visitor.parts["bot-animations"]!.checked = false;
  visitor.parts["bot-animations"]!.on.change!();
  assert.equal(motion()[0], true);
  visitor.parts["bot-animations"]!.checked = true;

  visitor.parts["bot-speed"]!.value = "7";
  visitor.parts["bot-speed"]!.on.input!();
  assert.equal(visitor.parts["bot-speed-text"]!.textContent, "1000 moves a second");
  assert.equal(motion()[0], true); // too fast for that
  // the switch: as fast as it goes, whatever the slider says, and the page shows how fast that is
  visitor.parts["bot-speed"]!.value = "0";
  visitor.parts["bot-speed"]!.on.input!();
  visitor.parts["bot-full-speed"]!.checked = true;
  visitor.parts["bot-full-speed"]!.on.change!();
  assert.equal(visitor.parts["bot-speed"]!.disabled, true);
  await until("its real speed", () => +visitor.parts["bot-speed-text"]!.textContent.split(" ")[0]! > 20);
  let over = 0, won = false;
  const end = visitor.game.actuate;
  visitor.game.actuate = function () { if (this.over) over++; won ||= this.won; end.call(this); };
  await until("several games", () => over >= 3 && visitor.moves() >= 1500);
  assert.ok(visitor.game.actuator.drawn > 100);
  assert.deepEqual(visitor.workers, ["bot/worker.js", "bot/tables.js"].slice(0, won ? 2 : 1)); // the table has to wait for a 2048

  // a 2048: the bot plays on, the game never says "You win!", and the endgame table is worked out
  await until("a new game", () => !visitor.game.over);
  visitor.game.grid.eachCell((_x: number, _y: number, tile: { value: number } | null) => { if (tile) tile.value = 1024; });
  await until("a 2048", () => visitor.game.won);
  assert.equal(visitor.game.keepPlaying, true);
  await until("the table's worker", () => visitor.makers[9] !== undefined);
  // the ring around it stays until its animation is over
  const rings = visitor.parts[".game-container"]!.childNodes[0] as ReturnType<typeof visitor.document>;
  assert.match(rings.childNodes.map((one: any) => one.className).join(), /tile-position-\d-\d bot-largest/);
  assert.ok(rings.childNodes.length <= 21);
  assert.equal(visitor.game.actuator.wins, 0);
  assert.deepEqual(visitor.workers, ["bot/worker.js", "bot/tables.js"]);
  assert.deepEqual(Object.keys(visitor.makers), ["9"]);
  assert.equal(visitor.stored["bot-table"], "making");
  assert.deepEqual(visitor.asked.slice(0, 4), ["/bot/network-0-0.bin", "/bot/network-0-1.bin", "/bot/network-0-0.bin", "/bot/network-0-1.bin"]);

  // the visitor takes over, and hands the game back
  await until("a new game", () => !visitor.game.over);
  const moves = visitor.moves();
  for (const key of [0, 1, 2, 3]) visitor.game.inputManager.emit("move", key);
  const board = visitor.board();
  for (let n = 0; n < 200; n++) { visitor.frame(); await new Promise((done) => setImmediate(done)); }
  assert.deepEqual([visitor.board(), visitor.moves()], [board, moves]);
  assert.match(line(), /your turn/);
  visitor.parts["bot-button"]!.on.click!();
  await until("carrying on", () => visitor.moves() >= moves + 200);

  // on the way to a 32768 the bot needs the part of the network for that. It is loaded once
  const put = (who: typeof visitor, tiles: number[]) => tiles.forEach((tile, k) => {
    const at = { x: k & 3, y: k >> 2 };
    who.game.grid.cells[at.x][at.y] = tile ? vm.runInContext(`new Tile({ x: ${at.x}, y: ${at.y} }, ${2 ** tile})`, who.context) : null;
  });
  const nearly = [14, 13, 12, 11, 10, 9, 8, 7, 1, 2, 0, 0, 0, 0, 0, 0], nearly65536 = [15, 14, 13, 12, 11, 10, 9, 8, 1, 2, 0, 0, 0, 0, 0, 0];
  /** how often the parts for the roads to a 16384, a 32768 and a 65536 have been downloaded */
  const roads = (who = visitor) => [3, 4, 5].map((p) => who.asked.filter((file) => file === `/bot/network-${p}-0.bin`).length);
  const playFrom = async (tiles: number[]) => {
    await until("a new game", () => !visitor.game.over);
    put(visitor, tiles);
    const stopped = visitor.moves();
    await until("playing on", () => visitor.moves() > stopped + 5);
  };
  await until("a new game", () => !visitor.game.over);
  assert.deepEqual(roads(), [0, 0, 0]);
  await playFrom(nearly);
  assert.deepEqual(roads(), [1, 1, 0]);
  // the one to a 65536 only once there is a 32768. All of them at once would take too much memory, but going back to the
  // other two takes no download
  await playFrom(nearly65536);
  assert.deepEqual(roads(), [1, 1, 1]);
  await playFrom(nearly);
  await playFrom(nearly65536);
  assert.deepEqual(roads(), [1, 1, 1]);

  // meanwhile the page says how far the table is, and then plays with it
  visitor.makers[9]!.onmessage({ data: { share: 0.43 } });
  assert.match(line(), /The bot is playing.*working out its endgame: 43%/);
  const table = new Table(9, new Uint32Array(9000));
  visitor.makers[9]!.onmessage({ data: { T: 9, places: table.places } });
  assert.doesNotMatch(line(), /endgame/);
  assert.equal(visitor.stored["bot-table"], "");
  const before = visitor.moves();
  await until("playing on with the table", () => visitor.moves() > before + 5);

  // a phone, a computer with little memory, and one where the page crashed the last time play without the table. And if
  // the parts for the roads can't be loaded, the bot plays without those too
  const start = async (page: string, tiles: number[], kind: Parameters<typeof open>[2], download = (file: string) => new Response(readFileSync(file))) => {
    const other = open(page, download, kind);
    put(other, tiles);
    for (const end = Date.now() + 30_000; other.moves() < 3 && Date.now() < end; await new Promise((done) => setImmediate(done))) other.frame();
    assert.ok(other.moves() >= 3, other.parts["bot-line"]!.textContent);
    assert.deepEqual(other.workers, ["bot/worker.js"], JSON.stringify(kind));
    return roads(other);
  };
  for (const kind of [{ fine: false, memory: undefined }, { memory: 4 }, { note: "making" }])
    assert.deepEqual(await start(page, nearly, kind, (file) => (/network-[34]/.test(file) ? new Response("", { status: 404 }) : new Response(readFileSync(file)))), [1, 1, 0]);

  // a page from a network with only the road to a 32768, or without any, never asks for what isn't there
  for (const [goals, downloaded] of [[[15], [1, 0, 0]], [null, [0, 0, 0]]] as const) {
    const less = join(work, `page-${goals}`), phone = { fine: false };
    execFileSync(process.execPath, [join(root, "space", "make-page.mjs"), original, nothing(goals && [...goals]), less]);
    assert.doesNotMatch(readFileSync(join(less, "index.html"), "utf8"), /If it makes a 32768/);
    assert.deepEqual(await start(less, nearly, phone), downloaded);
    assert.deepEqual(await start(less, nearly65536, phone), downloaded);
  }
});

const native = process.arch === "arm64" && process.platform === "linux" && spawnSync("gcc", ["--version"]).status === 0;
test("the small network makes the same moves as the program in C", { skip: native ? false : "needs 64-bit Arm Linux and gcc" }, async (t) => {
  const compile = (name: string) => {
    execFileSync("gcc", ["-O3", "-mcpu=native", "-fno-strict-aliasing", "-Wall", "-Wextra", "-Werror", "-o", join(work, name), join(root, "native", `${name}.c`), "-lpthread", "-lm"]);
    return join(work, name);
  };
  // a network that has practised for a few seconds, with its weights rounded as pack.ts does. In C, one of
  // exactly 0 would be one that nobody has learned.
  const trainer = spawn(compile("train"), ["--dir", join(work, "data"), "--status", join(work, "status.json"), "--roads", "10,11:1", "--head-start", "0.2", "--tables", "0", "--round", "3", "--test-games", "200", "--threads", "2", "--max-temp", "200"]);
  const ended = new Promise((done) => trainer.on("exit", done));
  let said = "";
  trainer.stdout.on("data", (text) => (said += text));
  // until both roads have learned from their first stage on
  const both = () => [1024, 2048].every((goal) => new RegExp(`road to a ${goal}: [\\d.]+% get there`).test(said));
  for (const end = Date.now() + 120_000; !both() && Date.now() < end; ) await new Promise((done) => setTimeout(done, 100));
  trainer.kill("SIGTERM");
  await ended;
  assert.ok(both(), said);
  const net = join(work, "data", "latest.net"), file = readFileSync(net);
  let at = 72 + file.readInt32LE(36) * 112;
  /** goes through a list of learned weights: `round` gets each one's number and place in the file. Returns how many there are. */
  const eachWeight = (size: number, round: (cell: number) => void): number => {
    let learned = 0;
    for (let block; (block = file.readUInt32LE(at)) !== 0xffffffff; ) {
      const which = file.subarray(at + 4, at + 4 + 512);
      at += 4 + 512;
      for (let i = 0; i < 4096; i++) if ((which[i >> 3]! >> (i & 7)) & 1) round(block * 4096 + i), (at += size), learned++;
    }
    at += 4;
    return learned;
  };
  assert.ok(eachWeight(6, () => file.writeFloatLE(Math.round(file.readFloatLE(at) / 8) * 8 || 0.001, at)) > 10_000);
  assert.equal(file.readUInt32LE(at), 2);
  at += 4;
  for (const goal of [10, 11]) {
    const first = goal === 11 ? 1 : EARLY, lengths = inFile(goal, first);
    assert.deepEqual([0, 4, 8].map((from) => file.readInt32LE(at + from)), [goal, first, first]);
    // what an unlearned weight counts as, for each length of the chain, and where the weights of each start
    const rest = at + 64, starts = [0];
    for (const w of lengths) starts.push(starts.at(-1)! + stageSize(goal, w));
    at += 116;
    const learned = eachWeight(4, (cell) => {
      const steps = Math.round(file.readFloatLE(rest + 4 * lengths[starts.findLastIndex((start) => start <= cell)]!) * 2048);
      file.writeInt16LE(steps + 8 * Math.round((file.readInt16LE(at) - steps) / 8), at);
    });
    assert.ok(learned > 10_000, `${learned} on the road to a ${2 ** goal}`);
  }
  assert.equal(at, file.length - 8);
  // the checksum at the end, as in native/net.h
  let sum = 0n;
  const u64 = (n: bigint) => BigInt.asUintN(64, n);
  for (let from = 0, end = file.length - 8; from < end; from += 1 << 22) {
    const to = Math.min(from + (1 << 22), end);
    let i = from;
    for (; i + 8 <= to; i += 8) (sum = u64((sum ^ file.readBigUInt64LE(i)) * 0x9e3779b97f4a7c15n)), (sum ^= sum >> 32n);
    for (; i < to; i++) sum = u64((sum ^ BigInt(file[i]!)) * 0x100000001b3n);
  }
  file.writeBigUInt64LE(sum, file.length - 8);
  writeFileSync(net, file);
  pack(net, join(work, "small"));
  const player = new Player();
  read(player, join(work, "small"));

  let same = 0, all = 0, top = 0;
  const seen = new Uint8Array(16);
  const along: Record<number, { all: number; same: number }> = { 10: { all: 0, same: 0 }, 11: { all: 0, same: 0 } };
  // games from an empty board, from large tiles, and several from where the two roads begin
  const games = ["", "", "1".padStart(16, "0"), "dcb9000000000012", "edca100000000000", "edcb000000000100", "bcde010000000000", "e000d000c0001b00"];
  for (let n = 0; n < 4; n++) games.push("9876000000000012", "6789000000000100", "a987000000000100", "789a010000000000");
  games.push("a876000000000012", "b987600000000100", "6789000b00000100"); // the shorter road helps on the way to larger tiles
  const plan = games.map((board, i) => {
    writeFileSync(join(work, `start-${i}.txt`), board + "\n");
    return `--games 1 --seed ${i + 1}${board && ` --start ${join(work, `start-${i}.txt`)}`}\n`;
  });
  writeFileSync(join(work, "plan.txt"), plan.join(""));
  const { stderr } = spawnSync(compile("bot"), [net, "--plan", join(work, "plan.txt"), "--tables", "0", "--threads", "1"], { encoding: "utf8", env: { ...process.env, TRACE: "1" }, maxBuffer: 1 << 28 });
  // every line has which move of the game it is, the move, and the board after it, bottom right first
  const lines = [...stderr.matchAll(/^ *(\d+) ([urdl]) .*?([0-9a-g]{16})$/gm)];
  assert.equal(lines.filter(([, n]) => n === "1").length, games.length);
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]![1] === "1") continue;
    const board = Uint8Array.from({ length: 16 }, (_, k) => parseInt(lines[i - 1]![3]![15 - k]!, 17));
    top = Math.max(top, largest(board));
    all++;
    const agree = +("urdl"[player.choose(board)] === lines[i]![2]), goal = roadOf(board, (to) => player.roads[to]?.from, seen);
    if (goal) along[goal]!.all++, (along[goal]!.same += agree);
    same += agree;
  }
  const result = `${same} of ${all} moves, up to a ${2 ** top}, and on the roads ${JSON.stringify(along)}`;
  t.diagnostic(result);
  assert.ok(all > 300 && top >= 14 && same / all > 0.99, result);
  for (const road of Object.values(along)) assert.ok(road.all > 100 && road.same / road.all > 0.99, result);
});
