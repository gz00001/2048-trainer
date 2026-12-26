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
import { Player, WAIT, largest, move } from "../space/player.ts";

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
  const after = new Uint8Array(16), waiting = new Player();
  read(waiting, nothing());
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

    // without the table the network plays. While the table is being worked out, the player waits for it, but for no other
    waiting.awaited = [8, 9];
    assert.deepEqual([waiting.choose(b), waiting.needed], [WAIT, 8]);
    waiting.awaited = [9];
    assert.ok(waiting.choose(b) >= 0 && !waiting.byTable);
  }
  waiting.awaited = [8, 9];
  assert.ok(waiting.choose(Uint8Array.from([13, 12, 11, 10, 9, 8, 6, 5, 1, 2, 1, 2, 0, 0, 0, 0].reverse())) === WAIT);
  assert.ok(waiting.choose(Uint8Array.from([13, 1, 12, 2, 11, 5, 10, 6, 1, 9, 1, 8, 0, 0, 0, 0])) >= 0); // not in place
});

/** gives a player the network that pack.ts put in a folder */
function read(player: Player, folder: string) {
  PIECES.forEach((n, s) => player.network.add(new Uint8Array(gunzipSync(Buffer.concat(Array.from({ length: n }, (_, i) => readFileSync(join(folder, `network-${s}-${i}.bin`)))))).buffer));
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
  execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "space", "pack.ts"), join(work, "nothing.net"), join(work, "nothing")]);
  return (packedNothing = join(work, "nothing"));
}

/** The page's own scripts with only as much of a browser around them as they use. `frame` draws one picture. */
function open(page: string, download: (file: string) => Response, { fine = true, memory = 8 as number | undefined, note = null as string | null } = {}) {
  const element = () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, on: {} as Record<string, () => void>, addEventListener(name: string, f: () => void) { this.on[name] = f; }, textContent: "", value: "2", max: 0 });
  const parts: Record<string, ReturnType<typeof element>> = {}, asked: string[] = [], quiet: string[] = [], workers: string[] = [];
  const makers: Record<number, Worker> = {}, stored: Record<string, string> = note === null ? {} : { "bot-tables": note };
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
  const context: Record<string, any> = { console, Worker, navigator: { deviceMemory: memory }, matchMedia: () => ({ matches: fine }), addEventListener() {}, sessionStorage: { setItem: (name: string, text: string) => (stored[name] = text), getItem: (name: string) => stored[name] ?? null }, document: { getElementById: (id: string) => (parts[id] ??= element()), body: element() }, performance: { now: () => now } };
  context.window = context;
  context.requestAnimationFrame = (f: (now: number) => void) => frames.push(f);
  vm.createContext(context);
  context.Input = class { events: Record<string, ((data?: unknown) => void)[]> = {}; on(name: string, f: () => void) { (this.events[name] ??= []).push(f); } emit(name: string, data?: unknown) { for (const f of this.events[name] ?? []) f(data); } };
  context.Screen = class { drawn = 0; wins = 0; actuate(_grid: unknown, state: { terminated: boolean; won: boolean; over: boolean }) { this.drawn++; if (state.terminated && !state.over) this.wins++; } continueGame() {} };
  context.Store = class { best = 0; getGameState() { return null; } setGameState() {} clearGameState() {} getBestScore() { return this.best; } setBestScore(score: number) { this.best = score; } };
  for (const file of ["js/grid.js", "js/tile.js", "js/game_manager.js", "bot/bot.js"]) vm.runInContext(readFileSync(join(page, file), "utf8"), context);
  const game = vm.runInContext("new GameManager(4, Input, Screen, Store)", context);
  return {
    game, context, parts, asked, quiet, workers, makers, stored,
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

  visitor.parts["bot-speed"]!.value = "5"; // 200 moves a second
  visitor.parts["bot-speed"]!.on.input!();
  let over = 0;
  const end = visitor.game.actuate;
  visitor.game.actuate = function () { if (this.over) over++; end.call(this); };
  await until("several games", () => over >= 3 && visitor.moves() >= 1500);
  assert.ok(visitor.game.actuator.drawn > 100);
  assert.deepEqual(visitor.workers, ["bot/worker.js"]); // no game got to a 2048, and the tables have to wait for that

  // a 2048: the bot plays on, the game never says "You win!", and the tables are worked out
  await until("a new game", () => !visitor.game.over);
  visitor.game.grid.eachCell((_x: number, _y: number, tile: { value: number } | null) => { if (tile) tile.value = 1024; });
  await until("a 2048", () => visitor.game.won);
  assert.equal(visitor.game.keepPlaying, true);
  await until("playing on", () => visitor.moves() % 10 === 0);
  assert.equal(visitor.game.actuator.wins, 0);
  assert.deepEqual(visitor.workers, ["bot/worker.js", "bot/tables.js", "bot/tables.js"]);
  assert.deepEqual(Object.keys(visitor.makers), ["8", "9"]);
  assert.equal(visitor.stored["bot-tables"], "making");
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

  // the last 512 before a 32768: the bot waits for that table and says how far it is, and the visitor can still play
  const put = (tiles: number[]) => tiles.forEach((tile, k) => {
    const at = { x: k & 3, y: k >> 2 };
    visitor.game.grid.cells[at.x][at.y] = tile ? vm.runInContext(`new Tile({ x: ${at.x}, y: ${at.y} }, ${2 ** tile})`, visitor.context) : null;
  });
  const nearly = [14, 13, 12, 11, 10, 9, 8, 7, 1, 2, 0, 0, 0, 0, 0, 0];
  await until("a new game", () => !visitor.game.over);
  visitor.makers[9]!.onmessage({ data: { share: 0.43 } });
  put(nearly);
  await until("waiting", () => /working out its endgame first: 43%/.test(line()));
  const stopped = visitor.moves();
  for (let n = 0; n < 100; n++) { visitor.frame(); await new Promise((done) => setImmediate(done)); }
  assert.equal(visitor.moves(), stopped);
  visitor.game.inputManager.emit("move", 2);
  assert.match(line(), /your turn/);
  visitor.parts["bot-button"]!.on.click!();
  put(nearly);
  await until("waiting again", () => /endgame first: 43%/.test(line()));
  const table = new Table(9, new Uint32Array(9000));
  visitor.makers[9]!.onmessage({ data: { T: 9, places: table.places } });
  await until("playing on with the table", () => visitor.moves() > stopped + 5);
  assert.doesNotMatch(line(), /first/);
  // there was no room for the other one: the bot plays without it
  await until("a new game", () => !visitor.game.over);
  put(nearly.map((tile) => tile && Math.max(tile - 1, 1)));
  await until("waiting for the other", () => /endgame first: 0%/.test(line()));
  const before = visitor.moves();
  visitor.makers[8]!.onerror();
  await until("playing on without", () => visitor.moves() > before + 5);
  assert.equal(visitor.stored["bot-tables"], "");
  assert.doesNotMatch(line(), /endgame/);

  // a phone makes only the more important one, and none if the page didn't survive it the last time
  for (const [kind, tables] of [[{ fine: false, memory: undefined }, ["9"]], [{ fine: false, memory: 2 }, []], [{ memory: 4 }, ["9"]], [{ note: "making" }, []]] as const) {
    const other = open(page, (file) => new Response(readFileSync(file)), kind);
    other.game.grid.eachCell((_x: number, _y: number, tile: { value: number } | null) => { if (tile) tile.value = 2048; });
    for (const end = Date.now() + 30_000; other.moves() < 3 && Date.now() < end; await new Promise((done) => setImmediate(done))) other.frame();
    assert.ok(other.moves() >= 3);
    assert.deepEqual(Object.keys(other.makers), tables, JSON.stringify(kind));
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
  const player = new Player();
  read(player, join(work, "small"));

  let same = 0, all = 0, top = 0;
  const bot = compile("bot");
  for (const start of ["", "1".padStart(16, "0"), "edca100000000000", "dcb9000000000012"]) {
    const starts = join(work, "start.txt");
    writeFileSync(starts, start + "\n");
    const { stderr } = spawnSync(bot, [net, "--games", "1", "--tables", "0", ...(start ? ["--start", starts] : [])], { encoding: "utf8", env: { ...process.env, TRACE: "1" }, maxBuffer: 1 << 28 });
    // every line has a move and the board after it, bottom right first
    const lines = [...stderr.matchAll(/^ *\d+ ([urdl]) .*?([0-9a-g]{16})$/gm)];
    for (let i = 1; i < lines.length; i++) {
      const board = Uint8Array.from({ length: 16 }, (_, k) => parseInt(lines[i - 1]![2]![15 - k]!, 17));
      top = Math.max(top, largest(board));
      all++;
      same += +("urdl"[player.choose(board)] === lines[i]![1]);
    }
  }
  assert.ok(all > 300 && top >= 14, `${all} moves, up to ${2 ** top}`);
  assert.ok(same / all > 0.99, `${same} of ${all}`);
});
