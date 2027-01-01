// Playing the original 2048 (official/). Needs a 64-bit Arm computer with Linux and gcc, Firefox, and the original's
// files: git clone https://github.com/gabrielecirulli/2048, with ORIGINAL_2048 set to that folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { check, press, tiles } from "../official/proof.ts";
import { Painter, atThePage, lengthOf, momentOf, slides } from "../official/video.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const original = process.env.ORIGINAL_2048 ?? join(homedir(), "trainer-2048", "official");
const can = process.arch === "arm64" && process.platform === "linux" && spawnSync("gcc", ["--version"]).status === 0 && existsSync(join(original, "index.html"));
const firefox = can && spawnSync("firefox", ["--version"]).status === 0;
const work = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "official-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const build = (name: string) => {
  execFileSync("gcc", ["-O3", "-mcpu=native", "-fno-strict-aliasing", "-Wall", "-Wextra", "-Werror", "-o", join(work, name), join(root, "native", `${name}.c`), "-lpthread", "-lm"]);
  return join(work, name);
};

test("a kept game is checked from the first tile to the last", () => {
  const dir = join(work, "kept");
  mkdirSync(dir, { recursive: true });
  const keep = (moves: string[], end: number[], score: number) => {
    const cells = [0, 1, 2, 3].map((x) => [0, 1, 2, 3].map((y) => (end[4 * y + x] ? { position: { x, y }, value: end[4 * y + x] } : null)));
    writeFileSync(join(dir, "moves.txt"), moves.join("\n") + "\n");
    writeFileSync(join(dir, "state.json"), JSON.stringify({ grid: { size: 4, cells }, score }));
  };
  // a 2 in the first two cells; left makes a 4, and a 2 comes below it; up moves nothing, right moves both
  const moves = ["0000000000000011 l", "0000000000010002 r"], end = [0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0, 0, 4, 0, 0, 0];
  keep(moves, end, 4);
  assert.deepEqual(check(dir), { moves: 2, score: 4, largest: 4, fours: 0.5 });
  const wrong = (why: RegExp, moves: string[], end: number[], score = 4) => (keep(moves, end, score), assert.throws(() => check(dir), why));
  wrong(/8 points|says 8/, moves, end, 8);
  wrong(/move 2 doesn't lead/, moves, end.with(12, 8));
  wrong(/move 2 doesn't lead/, moves, end.with(13, 2));
  wrong(/move 2 doesn't lead/, moves, end.with(12, 0));
  wrong(/move 1 doesn't lead/, ["0000000000000011 l", "0000000000010003 r"], end);
  wrong(/move 2 moves nothing/, ["0000000000000011 l", "0000000000010002 u"], end);
  wrong(/began with 4, 2, 2/, ["0000000000000112 l", "0000000000010002 r"], end);
  wrong(/began with 8, 2/, ["0000000000000013 l", "0000000000010002 r"], end);
  wrong(/move 2 is not a board/, ["0000000000000011 l", "0000000000010002"], end);

  // the tiles beyond 32768
  assert.deepEqual(tiles("hg00000000000000").slice(14), [65536, 131072]);
  assert.deepEqual(press(tiles("00000000000000ff"), "l"), { after: [65536, ...Array(15).fill(0)], points: 65536 });
  assert.equal(press(tiles("0000000000000gg0"), "r").points, 131072);
});

test("a kept game can be checked through a link to this folder", { skip: process.platform === "win32" ? "links need more rights on Windows" : false }, () => {
  // on the Pi a link points to the version in use
  const dir = join(work, "linked"), through = join(work, "current");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "moves.txt"), "0000000000000011 l\n");
  writeFileSync(join(dir, "state.json"), JSON.stringify({ grid: { cells: [[{ position: { x: 0, y: 0 }, value: 4 }, { position: { x: 0, y: 1 }, value: 2 }]] }, score: 4 }));
  symlinkSync(root, through);
  assert.match(execFileSync(process.execPath, [join(through, "official", "proof.ts"), dir], { encoding: "utf8" }), /^right: 1 moves/);
  assert.equal(spawnSync(process.execPath, [join(through, "official", "video.ts")]).status, 2, "it says how it is used");
});

test("the player gets its network, and is told about its endgame tables", () => {
  // a player that only writes down what it is asked for
  const game = join(work, "game"), player = join(work, "player.mjs"), asked = join(work, "asked.json");
  mkdirSync(game, { recursive: true });
  writeFileSync(join(game, "index.html"), "");
  writeFileSync(player, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(asked)}, JSON.stringify(process.argv.slice(1)));`);
  const options = (...more: string[]) => {
    const run = spawnSync(process.execPath, [join(root, "official", "play.ts"), game, "--bot", process.execPath, "--net", player, "--keep", join(work, "nothing"), "--work", work, ...more], { encoding: "utf8", timeout: 20_000 });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /the player has stopped/);
    const [net, socket, , ...rest] = JSON.parse(readFileSync(asked, "utf8"));
    assert.deepEqual([net, socket], [player, "--socket"]);
    return rest;
  };
  const two = ["--look", "2", "--road-look", "2"];
  assert.deepEqual(options(), two, "it knows itself how large its tables are");
  assert.deepEqual(options("--look", "1", "--tables", "0"), ["--look", "1", "--road-look", "1", "--tables", "0"]);
  assert.deepEqual(options("--look", "4", "--unlikely", "0.002"), ["--look", "4", "--road-look", "4", "--unlikely", "0.002"]);
  assert.deepEqual(options("--look", "2", "--road-look", "5", "--poor", "0.3"), ["--look", "2", "--road-look", "5", "--poor", "0.3"]);
  assert.deepEqual(options("--tables", "3.6", "--keep-tables", "tables.bin"), [...two, "--tables", "3.6", "--keep-tables", "tables.bin"]);
});

/** Makes a video of a kept game and looks at some of its pictures: do they show the board of that moment? */
function checkVideo(dir: string) {
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return;
  const made = spawnSync(process.execPath, [join(root, "official", "video.ts"), original, dir, "--fps", "10", "--speed", "160", "--hold", "0.5", "--work", work], { encoding: "utf8", timeout: 150_000 });
  assert.equal(made.status, 0, made.stderr);
  const file = join(dir, "game.mp4"), boards = readFileSync(join(dir, "moves.txt"), "utf8").trim().split("\n").map((line) => tiles(line.slice(0, 16)));
  const pictures = lengthOf(boards.length, 10, 160, 0.5);
  const about = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height,r_frame_rate,nb_frames", "-of", "csv=p=0", file], { encoding: "utf8" }).trim();
  assert.equal(about, `h264,3840,2160,10/1,${pictures}`);
  // the colour of an empty cell, of a 2 to a 2048, and of everything after it; any two of them are 17 apart or more
  const COLOURS = [[205, 193, 180], [238, 228, 218], [237, 224, 200], [242, 177, 121], [245, 149, 99], [246, 124, 95], [246, 94, 59], [237, 207, 114], [237, 204, 97], [237, 200, 80], [237, 197, 63], [237, 194, 46], [60, 58, 50]];
  const look = [0, 1, 2, 3, 4, 5].map((i) => Math.floor((i * (pictures - 8)) / 5)); // before the last board, which moves.txt doesn't have
  const size = 3840 * 2160 * 3, seen = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `select=${look.map((n) => `eq(n\\,${n})`).join("+")},scale=flags=accurate_rnd+full_chroma_int,format=rgb24`, "-fps_mode", "passthrough", "-f", "rawvideo", "-"], { maxBuffer: size * 7 });
  assert.equal(seen.length, size * look.length);
  look.forEach((n, i) => {
    const { move, part } = momentOf(n, boards.length, 10, 160);
    assert.ok(part === 0 || part === 1, "at this speed no picture is in the middle of a slide");
    boards[move + part].forEach((tile, cell) => { // just above its number; the yellow ones light up what is beside them a little
      const at = size * i + 3 * (3840 * (762 + 354 * (cell >> 2)) + 1388 + 354 * (cell % 4));
      const right = COLOURS[tile ? Math.min(Math.log2(tile), 12) : 0], off = Math.hypot(...right.map((part, k) => part - seen[at + k]));
      assert.ok(off < 14, `picture ${n}, move ${move}: cell ${cell} should be a ${tile} and is ${off} off`);
    });
  });
}

test("a video shows every move, and slides every tile to where it goes", () => {
  // 10 moves a second in 60 pictures: a second of the first board, then 6 pictures for a move, and the last board stays
  const shown = (picture: number, moves = 3) => { const { move, part } = momentOf(picture, moves, 60, 10); return [move, Math.round(part * 100) / 100]; };
  assert.deepEqual([0, 59, 60].map((n) => shown(n)), [[0, 0], [0, 0], [0, 0]]);
  assert.deepEqual([61, 62, 63, 64, 65, 66].map((n) => shown(n)), [[0, 0.16], [0, 0.5], [0, 0.84], [0, 1], [0, 1], [1, 0]]);
  assert.deepEqual([77, 78, 500].map((n) => shown(n)), [[2, 1], [2, 1], [2, 1]]);
  assert.equal(lengthOf(3, 60, 10, 5), 60 + 18 + 300);
  for (const speed of [3, 7, 10, 25, 60]) { // no move is left out up to one for each picture
    const moves = new Set(Array.from({ length: lengthOf(500, 60, speed, 1) }, (_, n) => momentOf(n, 500, 60, speed)).filter(({ part }) => part === 1 || part === 0).map(({ move, part }) => move + part));
    assert.equal(moves.size, 501, `${speed} moves a second`);
  }

  const row = (...cells: number[]) => [...cells, ...Array(12).fill(0)];
  assert.deepEqual(slides(row(2, 2, 2, 2), "l"), [{ tile: 2, from: 0, to: 0 }, { tile: 2, from: 1, to: 0 }, { tile: 2, from: 2, to: 1 }, { tile: 2, from: 3, to: 1 }]);
  assert.deepEqual(slides(row(4, 0, 2, 2), "r"), [{ tile: 4, from: 0, to: 2 }, { tile: 2, from: 2, to: 3 }, { tile: 2, from: 3, to: 3 }]);
  for (let n = 0; n < 2000; n++) { // where they stop, they make the board that the key makes
    const board = Array.from({ length: 16 }, () => (Math.random() < 0.3 ? 0 : 2 ** (1 + Math.floor(Math.random() * 4)))), key = "urdl"[n % 4], made = Array<number>(16).fill(0);
    for (const { tile, from, to } of slides(board, key)) assert.equal(board[from], tile), (made[to] += tile);
    assert.deepEqual(made, press(board, key).after, `${board} ${key}`);
  }
});

test("the fast copy of the game behaves like the original", { skip: can ? false : "needs 64-bit Arm Linux, gcc and the original" }, () => {
  // the original's own files, without a browser around them
  const context: Record<string, unknown> = { window: {} };
  vm.createContext(context);
  for (const file of ["grid", "tile", "game_manager"]) vm.runInContext(readFileSync(join(original, "js", `${file}.js`), "utf8"), context);
  type Cells = ({ position: { x: number; y: number }; value: number } | null)[][];
  let given: object | null = null;
  context.Input = class { on() {} };
  context.Screen = class { actuate() {} continueGame() {} };
  context.Store = class { getGameState() { return given; } setGameState() {} clearGameState() {} getBestScore() { return 0; } setBestScore() {} };
  const start = (cells: Cells | null) => {
    given = cells && { grid: { size: 4, cells }, score: 0, over: false, won: true, keepPlaying: true };
    const game = vm.runInContext("new GameManager(4, Input, Screen, Store)", context);
    game.keepPlaying = true;
    return game;
  };
  const board = (game: any) => Array.from({ length: 16 }, (_, i) => Math.log2(game.grid.cells[(15 - i) % 4][(15 - i) >> 2]?.value ?? 1).toString(16)).join("");

  const seen: { before: string; key: number; after: string; gain: number }[] = [];
  const press = (game: any, key: number) => {
    const before = board(game), score = game.score;
    game.move(key);
    seen.push({ before, key, after: board(game), gain: game.score - score });
  };
  for (let n = 0; n < 40; n++) {
    const game = start(null);
    assert.match(board(game).replaceAll("0", ""), /^[12]{2}$/, "it begins with two tiles");
    while (!game.over) press(game, Math.floor(Math.random() * 4));
    for (const key of [0, 1, 2, 3]) press(game, key);
  }
  for (let n = 0; n < 40_000; n++) { // and boards with tiles up to 32768
    const top = 2 + Math.floor(Math.random() * 14);
    press(start([0, 1, 2, 3].map((x) => [0, 1, 2, 3].map((y) => (Math.random() < 0.25 ? null : { position: { x, y }, value: 2 ** (1 + Math.floor(Math.random() * top)) })))), n % 4);
  }

  const answers = execFileSync(build("rules"), { input: seen.map(({ before }) => before).join("\n"), maxBuffer: 1 << 28, encoding: "utf8" }).trim().split("\n");
  let fours = 0, compared = 0;
  seen.forEach(({ before, key, after, gain }, i) => {
    const mine = answers[i].split(" "), next = mine[2 * key], reward = Number(mine[2 * key + 1]), where = `${before}, key ${key}: ${after}, and the copy says ${next}`;
    if (reward < 0) return assert.ok(after === before && gain === 0, where);
    if (after.length > 16) return; // a 65536 has no digit
    const changed = [...after].flatMap((digit, k) => (digit === next[k] ? [] : [k]));
    assert.ok(changed.length === 1 && next[changed[0]] === "0" && "12".includes(after[changed[0]]) && gain === reward, where);
    if (after[changed[0]] === "2") fours++;
    compared++;
  });
  assert.ok(compared > 30_000 && Math.abs(fours / compared - 0.1) < 0.01, `${compared} moves, ${fours} fours`);
});

test("a video draws every tile and every score as the page does", { skip: firefox ? false : "needs 64-bit Arm Linux, gcc, the original and Firefox" }, async () => {
  const all = Array.from({ length: 17 }, (_, i) => 2 ** (i + 1)), turned = (n: number) => [...all.slice(n), ...all.slice(0, n)].slice(0, 16);
  // each tile beside others; the score of a 131072 has 7 digits, and the page must not move when it gets there
  const boards: [number[], number, number][] = [
    [turned(1), 2181736, 2181736], [turned(9), 999999, 3932156], [turned(4).with(5, 0), 1111111, 1111111],
    [turned(12), 884432, 884432], [turned(7).with(0, 0), 36, 1004], [Array<number>(16).fill(0).with(6, 2), 0, 0],
  ];
  await atThePage(original, work, async (firefox) => {
    const painter = await Painter.from(firefox, new Set(all), boards.map(([, score]) => score), boards.map(([, , best]) => best));
    for (const [board, score, best] of boards) {
      const off = await painter.off(firefox, board, score, best);
      assert.ok(off <= 8, `${board}, ${score}, ${best}: ${off} of 255 off`);
    }
  });
});

test("plays the original in Firefox until the goal, and keeps the game", { skip: firefox ? false : "needs 64-bit Arm Linux, gcc, the original and Firefox" }, async () => {
  // a network that has practised for a few seconds is good enough for a 4096
  const net = join(work, "data", "best.net"), trainer = spawn(build("train"), ["--dir", join(work, "data"), "--status", join(work, "status.json"), "--threads", "2", "--round", "0.5", "--test-games", "40", "--tables", "0", "--max-temp", "200"], { stdio: "ignore" });
  await new Promise((done) => (trainer.on("exit", done), setTimeout(() => trainer.kill("SIGTERM"), 12_000)));
  const bot = build("bot"), kept = join(work, "games"), files = () => execFileSync("git", ["-C", original, "status", "--short"], { encoding: "utf8" });
  const player = spawn(process.execPath, [join(root, "official", "play.ts"), original, "--bot", bot, "--net", net, "--tables", "0", "--keep", kept, "--milestone", "2048", "--goal", "4096", "--windows", "1", "--port", "0", "--work", work]);
  let said = "";
  for (const from of [player.stdout, player.stderr]) from.on("data", (text) => (said += text));
  const late = setTimeout(() => player.kill("SIGTERM"), 100_000);
  const code = await new Promise((done) => player.on("exit", done));
  clearTimeout(late);
  assert.equal(code, 0, said);
  assert.match(said, /2048 REACHED[^\n]*Playing on/);
  assert.match(said, /4096 REACHED/);
  // kept at 2048 and played on in the same window; an earlier game may have made a 2048 and then lost
  const dirs = readdirSync(kept).sort(), at2048 = dirs.filter((name) => name.startsWith("2048-")), at4096 = dirs.filter((name) => name.startsWith("4096-"));
  assert.ok(at2048.length >= 1 && at4096.length === 1, dirs.join(", "));
  const early = check(join(kept, at2048.at(-1)!));
  assert.equal(early.largest, 2048);
  const dir = join(kept, at4096[0]), proof = check(dir);
  assert.ok(proof.moves > early.moves);
  assert.ok(proof.largest === 4096 && proof.moves > 1000 && Math.abs(proof.fours - 0.1) < 0.04, JSON.stringify(proof));
  assert.ok(statSync(join(dir, "screen.png")).size > 5000);
  assert.ok(readdirSync(join(dir, "storage")).some((name) => name.startsWith("http+++127.0.0.1")), "the browser's storage is kept");
  assert.equal(files(), "", "the original's files are unchanged");
  checkVideo(dir);
  if (process.env.KEEP_TEST_GAME) cpSync(dir, process.env.KEEP_TEST_GAME, { recursive: true });
  // nothing stays behind
  assert.ok(!readdirSync(work).some((name) => name.startsWith("2048-")), "its working folder is gone");

  // a player that stops ends it all
  const broken = spawnSync(process.execPath, [join(root, "official", "play.ts"), original, "--bot", "/bin/false", "--net", net, "--keep", kept, "--port", "0", "--work", work], { encoding: "utf8", timeout: 20_000 });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /the player has stopped/);
});
