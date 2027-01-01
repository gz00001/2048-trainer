/**
 * Plays the original 2048 (https://github.com/gabrielecirulli/2048, its own files, unchanged) in Firefox, game after
 * game, until one of them has made the goal tile. Every game starts from an empty board, every move is a key press that
 * the page can't tell from a real one, and there is no undo. A game that makes the milestone tile on the way is kept at
 * that point, and played on.
 *
 *   node official/play.ts GAME --bot native/bot --net best.net --keep DIR
 *
 * GAME        the folder with the original's index.html
 * --bot       the player (native/bot.c), and
 * --net       its network: one file has all of it
 * --keep DIR  where a game that made it is kept: its moves and when they were made (video.ts makes a video of them),
 *             the state the game saved, a picture, and the browser's storage, to open it again. It is checked first
 *             (proof.ts).
 * --goal      the tile (default 131072)
 * --milestone a tile on the way (default 65536): the game is kept there too, with its moves so far, the state and a
 *             picture, and when it ends, all its moves and its last state are added
 * --windows   how many to play at once (default 3)
 * --show      shows the first window instead of hiding it
 * --look      how many tiles the player looks ahead (default 2: about 1 ms a move)
 * --road-look N       the same on the last stretches to a 16384 or more (default: as far as --look)
 * --unlikely CHANCE   it looks no further from a board that is as unlikely as this or more (default: it looks everywhere)
 * --poor PART         on those stretches it only follows moves with at least this part of the best one's odds (default: all)
 * --tables    GB for the player's endgame tables (default: what they need)
 * --keep-tables FILE  keeps them there, so that a restart doesn't take a quarter of an hour
 * --work DIR  for the browsers' profiles, best in memory (default: a new folder in /dev/shm)
 * --port      where the page is served, on this computer only (default 8048)
 *
 * It ends with 0 once the goal is reached, and with 1 if it can't go on.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { Firefox } from "./firefox.ts";
import { pageOf } from "./page.ts";
import { check } from "./proof.ts";
import type { Times } from "./video.ts";

const { values: option, positionals: [game] } = parseArgs({
  allowPositionals: true,
  options: {
    bot: { type: "string" }, net: { type: "string" }, keep: { type: "string" }, tables: { type: "string" }, look: { type: "string", default: "2" }, work: { type: "string" },
    "keep-tables": { type: "string" }, "road-look": { type: "string" }, unlikely: { type: "string" }, poor: { type: "string" },
    goal: { type: "string", default: "131072" }, milestone: { type: "string", default: "65536" }, windows: { type: "string", default: "3" }, port: { type: "string", default: "8048" },
    show: { type: "boolean", default: false },
  },
});
if (!game || !option.bot || !option.net || !option.keep) {
  console.error("usage: node official/play.ts GAME --bot PROGRAM --net FILE --keep DIR [--goal 65536] [--windows 3] [--show]");
  process.exit(2);
}
if (!existsSync(join(game, "index.html"))) {
  console.error(`there is no game in ${game}`);
  process.exit(1);
}
const goal = Number(option.goal), milestone = Number(option.milestone), keep = option.keep;
const work = mkdtempSync(join(option.work ?? "/dev/shm", "2048-"));
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const say = (text: string) => console.log(text);

/* ---- the end: nothing stays behind ---- */

const open = new Set<Firefox>();
let ending = false;
function end(code: number, why?: string): never {
  ending = true;
  if (why) console.error(why);
  for (const firefox of open) firefox.stop();
  bot.kill();
  rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  process.exit(code);
}
process.on("SIGTERM", () => end(1, "stopped"));
process.on("SIGINT", () => end(1, "stopped"));

/* ---- the player ---- */

const socket = join(work, "bot.sock");
const more = ["--look", option.look, "--road-look", option["road-look"] ?? option.look, ...(option.unlikely ? ["--unlikely", option.unlikely] : []), ...(option.poor ? ["--poor", option.poor] : []), ...(option.tables ? ["--tables", option.tables] : []), ...(option["keep-tables"] ? ["--keep-tables", option["keep-tables"]] : [])];
const bot = spawn(option.bot, [option.net, "--socket", socket, ...more], { stdio: ["ignore", "pipe", "inherit"] });
bot.on("error", () => end(1, `can't start ${option.bot}`));
bot.on("exit", () => ending || end(1, "the player has stopped"));
await new Promise<void>((ready) => createInterface(bot.stdout).on("line", (line) => (line === "ready" ? ready() : say(line))));

/* ---- the page, and a line from each window to the player ---- */

/** Every board of the game that a window is playing, with the key that was pressed on it. */
const played: string[][] = Array.from({ length: Number(option.windows) }, () => []);

/** And when each board was there: the first one when it is seen, and every other one with the key that made it. */
const times: Times[] = played.map(() => ({ best: 0, ms: [] }));
const now = () => Math.round(performance.now() * 100) / 100;

const web = pageOf(game);

/* A WebSocket, as far as it is needed here: a board of 16 digits in base 32 comes in, one character goes back. */
web.on("upgrade", (request, line) => {
  const id = Number(request.url!.slice(1)), moves = played[id], { ms } = times[id], player = connect(socket);
  const accept = createHash("sha1").update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  line.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  for (const [one, other] of [[line, player], [player, line]]) {
    one.on("error", () => {});
    one.on("close", () => other.destroy());
  }
  player.on("data", (answer) => {
    moves.push(`${moves.pop()} ${"urdl-"[(answer[0] - 48) & 7]}`);
    ms.push(now());
    line.write(Buffer.from([0x81, 1, answer[0]]));
  });
  let got = Buffer.alloc(0);
  line.on("data", (data) => {
    got = Buffer.concat([got, data]);
    while (got.length >= 6) {
      const length = got[1] & 127, mask = got.subarray(2, 6);
      if (got.length < 6 + length) return;
      if ((got[0] & 15) === 8) return void line.destroy();
      const board = got.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i & 3]).toString();
      got = got.subarray(6 + length);
      if (!moves.length) ms.push(now());
      moves.push(board);
      player.write(Buffer.from(Array.from(board, (digit) => parseInt(digit, 32)).reverse()));
    }
  });
});
await new Promise<void>((ready) => web.on("error", (error) => end(1, error.message)).listen(Number(option.port), "127.0.0.1", ready));
const { port } = web.address() as AddressInfo;

/* ---- one stretch of play ---- */

/* Runs beside the page: it reads the state that the game itself saves after every move, asks the player, and presses
   the key. It stops when the game is over, at the goal, at the milestone if it is still to come (0 if not), and at
   "You win!", where a click is needed to keep going. */
const PLAY = `
const [port, id, goal, milestone, kept, done] = arguments, page = window, store = page.localStorage;
const input = Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
if (!input.beginInputTransactionForTests(page)) throw new Error("can't press keys");
const keys = [["ArrowUp", 38], ["ArrowRight", 39], ["ArrowDown", 40], ["ArrowLeft", 37]]
  .map(([key, keyCode]) => new page.KeyboardEvent("", { key, code: key, keyCode }));
const line = new page.WebSocket("ws://127.0.0.1:" + port + "/" + id);
let moves = 0, byTable = 0, last = null, before = "", same = 0, ended = false;
const end = (why) => {
  if (ended) return;
  ended = true;
  line.close();
  done({ why, moves, byTable, last });
};
const next = () => {
  const text = store.getItem("gameState");
  if (!text) return end("over"); // the game forgets its state when nothing can move any more
  const state = JSON.parse(last = text);
  if (state.won && !state.keepPlaying && !(kept && !moves)) return end("won"); // it saves the click with the next move
  let board = "";
  for (let i = 15; i >= 0; i--) {
    const tile = state.grid.cells[i % 4][i >> 2];
    if (tile && tile.value >= goal) return end("goal");
    if (tile && milestone && tile.value >= milestone) return end("milestone");
    board += (tile ? Math.log2(tile.value) : 0).toString(32);
  }
  same = board === before ? same + 1 : 0;
  if (same > 20) return end("the keys do nothing");
  line.send(before = board);
};
line.onmessage = ({ data }) => {
  const answer = data.charCodeAt(0) - 48, key = keys[answer & 7];
  if (!key) return end("the player knows no move");
  if (answer & 8) byTable++;
  input.keydown(key);
  input.keyup(key);
  moves++;
  next();
};
line.onerror = line.onclose = () => end("the line to the player is cut");
line.onopen = () => {
  // the game makes its first board when the window is drawn for the first time
  const until = Date.now() + 15000, wait = () => store.getItem("gameState") ? next() : Date.now() > until ? end("there is no game") : page.setTimeout(wait, 20);
  wait();
};`;

/* ---- the games ---- */

const began = Date.now(), reached = new Map<number, number>();
let games = 0, moves = 0;

function report(id: number, state: string) {
  const { score, grid } = JSON.parse(state), all: number[] = grid.cells.flat().map((tile: { value: number } | null) => tile?.value ?? 0);
  const largest = Math.max(...all), total = all.reduce((sum, tile) => sum + tile, 0);
  games++;
  for (let tile = 8192; tile <= largest; tile *= 2) reached.set(tile, (reached.get(tile) ?? 0) + 1);
  const often = [...reached].sort(([a], [b]) => a - b).map(([tile, n]) => `${tile} in ${n}`).join(", ");
  say(`window ${id + 1}: over, largest tile ${largest}, a total of ${total}, ${score} points, ${played[id].length} moves | ${games} games, ${Math.round((moves / (Date.now() - began)) * 1000)} moves a second, ${often || "no 8192 yet"}`);
}

/** Keeps a game that has made `tile`: at the goal it ends there, at the milestone it is played on. */
async function keepGame(firefox: Firefox, id: number, state: string, tile: number): Promise<string> {
  const name = `${tile}-${new Date().toISOString().slice(0, 19).replaceAll(":", "")}`, dir = join(keep, `${name}-window-${id + 1}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.json"), state);
  writeFileSync(join(dir, "moves.txt"), played[id].join("\n") + "\n");
  const { best, ms } = times[id];
  writeFileSync(join(dir, "times.json"), JSON.stringify({ best, ms: ms.map((at) => Math.round((at - ms[0]) * 100) / 100) }));
  const onlyKeys = await firefox.run("arguments[0](!window.notARealKey)");
  await firefox.call("WebDriver:SetWindowRect", { width: 700, height: 1000 }); // the score and the whole board
  await firefox.run("scrollTo(0, 0); setTimeout(arguments[0], 3000)"); // until it is drawn
  writeFileSync(join(dir, "screen.png"), await firefox.screenshot());
  if (tile === goal) {
    await firefox.quit();
    cpSync(join(firefox.profile, "storage", "default"), join(dir, "storage"), { recursive: true });
  }
  try {
    if (!onlyKeys) throw new Error("not all key presses were real ones");
    const proof = check(dir);
    say(`window ${id + 1}: ${tile} REACHED in ${proof.moves} moves, ${proof.score} points. Checked, and kept in ${dir}${tile === goal ? "" : ". Playing on."}`);
    return dir;
  } catch (error) {
    renameSync(dir, `${dir}-not-right`);
    throw error;
  }
}

/** Another game begins in this window. */
async function begin(firefox: Firefox, id: number): Promise<void> {
  played[id].length = times[id].ms.length = 0;
  times[id].best = await firefox.run("arguments[0](Number(localStorage.bestScore ?? 0))");
}

/** Plays in one window until the goal is reached there. */
async function play(id: number): Promise<void> {
  for (;;) {
    let firefox: Firefox | undefined;
    try {
      firefox = await Firefox.start(join(work, `window-${id + 1}`), option.show && id === 0);
      open.add(firefox);
      await firefox.open(`http://127.0.0.1:${port}/`);
      await firefox.run("document.addEventListener('keydown', (key) => { if (!key.isTrusted) window.notARealKey = true; }); arguments[0]()");
      await begin(firefox, id);
      let passed = ""; // where this game was kept at the milestone
      for (let kept = false; ; ) {
        const stretch = await firefox.runAsBrowser(PLAY, port, id, goal, passed ? 0 : milestone, kept);
        moves += stretch.moves;
        if (stretch.why !== "milestone") kept = stretch.why === "won"; // the click on "Keep going" is saved with the next move
        if (stretch.why === "won") await firefox.click(".keep-playing-button");
        else if (stretch.why === "goal") return void (await keepGame(firefox, id, stretch.last, goal));
        else if (stretch.why === "milestone") passed = await keepGame(firefox, id, stretch.last, milestone);
        else if (stretch.why === "over") {
          report(id, stretch.last);
          if (passed) { // what became of it
            writeFileSync(join(passed, "all-moves.txt"), played[id].join("\n") + "\n");
            writeFileSync(join(passed, "last-state.json"), stretch.last);
            passed = "";
          }
          await begin(firefox, id);
          await firefox.click(".retry-button");
        } else throw new Error(stretch.why);
      }
    } catch (error) {
      say(`window ${id + 1}: ${(error as Error).message}. Starting it again.`);
      await sleep(3000);
    } finally {
      if (firefox) open.delete(firefox), firefox.stop();
    }
  }
}

say(`playing in ${played.length} windows until one makes a ${goal}, keeping every ${milestone} on the way`);
await Promise.race(played.map((_, id) => play(id)));
end(0);
