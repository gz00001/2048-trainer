// Playing the original 2048 (official/). Needs a 64-bit Arm computer with Linux and gcc, Firefox, and the original's
// files: git clone https://github.com/gabrielecirulli/2048, with ORIGINAL_2048 set to that folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { check, press, tiles } from "../official/proof.ts";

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

test("plays the original in Firefox until the goal, and keeps the game", { skip: firefox ? false : "needs 64-bit Arm Linux, gcc, the original and Firefox" }, async () => {
  // a network that has practised for a few seconds is good enough for a 4096
  const net = join(work, "data", "best.net"), trainer = spawn(build("train"), ["--dir", join(work, "data"), "--status", join(work, "status.json"), "--threads", "2", "--round", "0.5", "--test-games", "40", "--max-temp", "200"], { stdio: "ignore" });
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
  if (process.env.KEEP_TEST_GAME) cpSync(dir, process.env.KEEP_TEST_GAME, { recursive: true });
  // nothing stays behind
  assert.ok(!readdirSync(work).some((name) => name.startsWith("2048-")), "its working folder is gone");

  // a player that stops ends it all
  const broken = spawnSync(process.execPath, [join(root, "official", "play.ts"), original, "--bot", "/bin/false", "--net", net, "--keep", kept, "--port", "0", "--work", work], { encoding: "utf8", timeout: 20_000 });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /the player has stopped/);
});
