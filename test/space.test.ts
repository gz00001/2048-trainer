// The web page where the bot plays (space/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import vm from "node:vm";
import { move as moveInCore } from "../src/core/board.ts";
import { Table } from "../space/endgame.ts";
import { PIECES } from "../space/network.ts";
import { Player, largest, move } from "../space/player.ts";
import { FROM, GOAL, LONGEST, ROAD_PIECES, Road, roadSize } from "../space/road.ts";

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
  /** the board as the tables see it if the six are in place, also in a mirror */
  const home = (b: Uint8Array): Uint8Array | null => {
    if (SIX.every((tile, k) => b[k] === tile)) return b;
    const m = b.map((_, k) => b[(k & 12) + 3 - (k & 3)]!);
    return m.subarray(0, 6).every((tile) => tile >= 10) ? Uint8Array.from([...SIX, ...m.subarray(6)]) : null;
  };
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

  for (const [T, rest] of [[8, [0, 4, 7, 0, 7, 4, 4, 6, 2, 1]], [8, [0, 6, 7, 4, 6, 6, 3, 0, 6, 1]], [9, [4, 5, 7, 8, 0, 0, 8, 5, 2, 0]], [9, [8, 0, 5, 0, 7, 6, 7, 7, 1, 3]]] as [number, number[]][]) {
    const known = new Map<string, number>();
    const chance = (b: Uint8Array): number => {
      if (b.subarray(6).includes(T)) return 1;
      const key = b.join();
      let c = known.get(key);
      if (c === undefined) {
        c = average(b, (after) => {
          const back = home(after);
          return back ? chance(back) : average(after, (again) => { const there = home(again); return there ? chance(there) : 0; });
        });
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
  // 128 and 128 side by side at the end: right or left makes a 256, though it takes the six out of place for a moment
  const board = [13, 12, 11, 10, 9, 8, 7, 7, 1, 2, 1, 2, 2, 1, 2, 1];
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
    assert.equal(after.filter((tile) => tile === 8).length, 2, `turn ${turn}: ${d}`);
    // without the table the network plays
    assert.ok(without.choose(b) >= 0 && !without.byTable);
  }
});

/** gives a player the network that pack.ts put in a folder */
function read(player: Player, folder: string) {
  const unzipped = (name: string, pieces: number) => new Uint8Array(gunzipSync(Buffer.concat(Array.from({ length: pieces }, (_, i) => readFileSync(join(folder, `${name}-${i}.bin`)))))).buffer;
  PIECES.forEach((n, s) => player.network.add(unzipped(`network-${s}`, n)));
  if (existsSync(join(folder, "road-0.bin"))) player.road = new Road(unzipped("road", ROAD_PIECES));
}

let packedNothing = "";
/** the files of a network that has learned nothing */
function nothing(): string {
  if (packedNothing) return packedNothing;
  const head = Buffer.alloc(76, 0);
  head.writeBigUInt64LE(0x3154454e38343032n, 0);
  [0, 12, 13, 14, 15].forEach((from, i) => head.writeInt32LE(from, 12 + 4 * i));
  head.writeUInt32LE(0xffffffff, 72);
  writeFileSync(join(work, "nothing.net"), head);
  // and the one for the road to a 32768, whose chances are all half of 0.02
  const road = Buffer.alloc(68, 0);
  [0x32414f52, GOAL, 0, 1].forEach((n, i) => road.writeUInt32LE(n, 4 * i));
  for (let w = 1; w <= LONGEST; w++) road.writeUInt32LE(road.readUInt32LE(8) + roadSize(w), 8);
  for (let w = 0; w < 13; w++) road.writeFloatLE(0.02, 16 + 4 * w);
  writeFileSync(join(work, "nothing.road"), road);
  for (const [script, file] of [["pack.ts", "nothing.net"], ["pack-road.ts", "nothing.road"]] as const) execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "space", script), join(work, file), join(work, "nothing")]);
  return (packedNothing = join(work, "nothing"));
}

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

  // on the way to a 32768 the bot needs the network for that. It is loaded once
  const put = (who: typeof visitor, tiles: number[]) => tiles.forEach((tile, k) => {
    const at = { x: k & 3, y: k >> 2 };
    who.game.grid.cells[at.x][at.y] = tile ? vm.runInContext(`new Tile({ x: ${at.x}, y: ${at.y} }, ${2 ** tile})`, who.context) : null;
  });
  const nearly = [14, 13, 12, 11, 10, 9, 8, 7, 1, 2, 0, 0, 0, 0, 0, 0];
  const roads = () => visitor.asked.filter((file) => file === "/bot/road-0.bin").length;
  await until("a new game", () => !visitor.game.over);
  assert.equal(roads(), 0);
  put(visitor, nearly);
  const stopped = visitor.moves();
  await until("playing on", () => visitor.moves() > stopped + 5);
  assert.equal(roads(), 1);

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
  // the network for the road can't be loaded, the bot plays without that too
  for (const kind of [{ fine: false, memory: undefined }, { memory: 4 }, { note: "making" }]) {
    const other = open(page, (file) => (/road/.test(file) ? new Response("", { status: 404 }) : new Response(readFileSync(file))), kind);
    put(other, nearly);
    for (const end = Date.now() + 30_000; other.moves() < 3 && Date.now() < end; await new Promise((done) => setImmediate(done))) other.frame();
    assert.ok(other.moves() >= 3, other.parts["bot-line"]!.textContent);
    assert.deepEqual(other.workers, ["bot/worker.js"], JSON.stringify(kind));
    assert.equal(other.asked.filter((file) => file === "/bot/road-0.bin").length, 1);
  }
});

const native = process.arch === "arm64" && process.platform === "linux" && spawnSync("gcc", ["--version"]).status === 0;
test("the small network makes the same moves as the program in C", { skip: native ? false : "needs 64-bit Arm Linux and gcc" }, async () => {
  const compile = (name: string) => {
    execFileSync("gcc", ["-O3", "-mcpu=native", "-fno-strict-aliasing", "-Wall", "-Wextra", "-Werror", "-o", join(work, name), join(root, "native", `${name}.c`), "-lpthread", "-lm"]);
    return join(work, name);
  };
  // a network that has practised for a few seconds, with its weights rounded as pack.ts does. In C, one of
  // exactly 0 would be one that nobody has learned.
  const trainer = spawn(compile("train"), ["--dir", join(work, "data"), "--status", join(work, "status.json"), "--threads", "2", "--round", "0.5", "--test-games", "40", "--max-temp", "200"], { stdio: "ignore" });
  await new Promise((done) => (trainer.on("exit", done), setTimeout(() => trainer.kill("SIGTERM"), 8_000)));
  const net = join(work, "data", "best.net"), file = readFileSync(net);
  let at = 72 + file.readInt32LE(36) * 112, learned = 0;
  while (file.readUInt32LE(at) !== 0xffffffff) {
    const which = file.subarray(at + 4, at + 4 + 512);
    at += 4 + 512;
    for (let i = 0; i < 4096; i++) if ((which[i >> 3]! >> (i & 7)) & 1) file.writeFloatLE(Math.round(file.readFloatLE(at) / 8) * 8 || 0.001, at), (at += 6), learned++;
  }
  assert.ok(learned > 10_000);
  // the checksum at the end, as in native/net.h
  let sum = 0n;
  const u64 = (n: bigint) => BigInt.asUintN(64, n);
  for (let from = 0, end = at + 4; from < end; from += 1 << 22) {
    const to = Math.min(from + (1 << 22), end);
    let i = from;
    for (; i + 8 <= to; i += 8) (sum = u64((sum ^ file.readBigUInt64LE(i)) * 0x9e3779b97f4a7c15n)), (sum ^= sum >> 32n);
    for (; i < to; i++) sum = u64((sum ^ BigInt(file[i]!)) * 0x100000001b3n);
  }
  file.writeBigUInt64LE(sum, at + 4);
  writeFileSync(net, file);
  execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "space", "pack.ts"), net, join(work, "small")]);
  // and one for the road to a 32768, which starts from what the first one knows
  const road = join(work, "32768.road"), roadStarts = join(work, "road.txt");
  writeFileSync(roadStarts, Array.from({ length: 400 }, (_, i) => `edcb${"0".repeat(i % 7)}1${"0".repeat(i % 5)}`.padEnd(16, "0")).join("\n") + "\n");
  execFileSync(compile("chain"), [road, "--goal", "15", "--starts", roadStarts, "--from", String(FROM), "--tables", "0", "--teacher", net, "--minutes", "0.3", "--every", "8", "--head-start", "0.2"]);
  execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "space", "pack-road.ts"), road, join(work, "small")]);
  const player = new Player();
  read(player, join(work, "small"));

  let same = 0, all = 0, top = 0, along = 0;
  const bot = compile("bot");
  for (const start of ["", "1".padStart(16, "0"), "dcb9000000000012", "edca100000000000", "edcb000000000100", "bcde010000000000", "e000d000c0001b00"]) {
    const starts = join(work, "start.txt");
    writeFileSync(starts, start + "\n");
    const { stderr } = spawnSync(bot, [net, "--road", road, "--games", "1", "--tables", "0", ...(start ? ["--start", starts] : [])], { encoding: "utf8", env: { ...process.env, TRACE: "1" }, maxBuffer: 1 << 28 });
    // every line has a move and the board after it, bottom right first
    const lines = [...stderr.matchAll(/^ *\d+ ([urdl]) .*?([0-9a-g]{16})$/gm)];
    for (let i = 1; i < lines.length; i++) {
      const board = Uint8Array.from({ length: 16 }, (_, k) => parseInt(lines[i - 1]![2]![15 - k]!, 17));
      top = Math.max(top, largest(board));
      all++;
      along += +(largest(board) === 14 && player.road!.choose(board, []) >= 0);
      same += +("urdl"[player.choose(board)] === lines[i]![1]);
    }
  }
  assert.ok(all > 300 && top >= 14 && along > 100, `${all} moves, up to ${2 ** top}, ${along} on the road to a 32768`);
  assert.ok(same / all > 0.99, `${same} of ${all}`);
});
