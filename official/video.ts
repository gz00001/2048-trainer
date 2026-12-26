/**
 * Makes a video of a kept game (see play.ts), from its first tile to the last one kept, with every move:
 *   node official/video.ts GAME DIR
 *
 * GAME    the folder with the original's index.html
 * DIR     the kept game. The video is DIR/game.mp4, 1920 x 1080.
 * --speed moves a second (default 10, about what very quick fingers do; the game itself was played far faster)
 * --fps   pictures a second (default 60)
 * --hold  how long the last board stays, in seconds (default 5)
 * --work  for the browser's profile, best in memory (default: a new folder in /dev/shm)
 *
 * Nothing is filmed while the game is played: that happens in hidden windows, 300 moves a second and more. Here the
 * original's own page draws every tile, every digit and the empty board once, in a browser, and the pictures are put
 * together from those. A few of them are compared with what the page draws itself. The game is checked first (proof.ts).
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Firefox } from "./firefox.ts";
import { pageOf } from "./page.ts";
import { LANE, check, press, tiles } from "./proof.ts";

/** What play.ts notes about a game: when every board was there, in ms from the first one, and the best score that the
 *  page showed when the game began. */
export interface Times {
  best: number;
  ms: number[];
}

/* ---- what there is to see, and when ---- */

const START = 1; // how long the first board stays, in seconds
const SLIDE = 2 / 3; // the part of a move in which the tiles slide, or less to leave a picture for the new board

/** What a picture shows: the tiles on their way in a move, from 0 (the board before it) to 1 (the board after it). */
export function momentOf(picture: number, moves: number, fps: number, speed: number): { move: number; part: number } {
  const at = Math.max(0, (picture / fps - START) * speed), move = Math.floor(at + 1e-6);
  if (move >= moves) return { move: moves - 1, part: 1 };
  const slide = Math.min(SLIDE, 1 - speed / fps), slid = at - move < 1e-5 ? 0 : slide > 0 ? (at - move) / slide : 1;
  return { move, part: slid > 0.999 ? 1 : slid * slid * (3 - 2 * slid) }; // it starts and stops gently, as in the game
}

export const lengthOf = (moves: number, fps: number, speed: number, hold: number) => Math.ceil((START + moves / speed + hold) * fps - 1e-6);

/** Where every tile goes when a key is pressed. Two that go to the same cell become one there. */
export function slides(board: number[], key: string): { tile: number; from: number; to: number }[] {
  const all: { tile: number; from: number; to: number }[] = [];
  for (let lane = 0; lane < 4; lane++) {
    let stop = -1, last = 0; // the tile that stopped last, 0 if it is one of two already
    for (let i = 0; i < 4; i++) {
      const from = LANE[key](lane, i), tile = board[from];
      if (!tile) continue;
      if (tile === last) last = 0;
      else stop++, (last = tile);
      all.push({ tile, from, to: LANE[key](lane, stop) });
    }
  }
  return all.sort((a, b) => (a.from % 4) - (b.from % 4) || a.from - b.from); // column by column, as the page draws them
}

/* ---- the page, and what is cut out of its pictures ---- */

const WIDTH = 1920, HEIGHT = 1080, ROW = 3 * WIDTH;
const GLOW = 66; // how far the light of a yellow tile reaches

/* Runs in the page once. The original's own drawing code is used from here on, without the wait for the screen. The
   digits of the scores all get the width of the widest one: a 1 is narrower, and with it the boxes would jump about at
   every move. The boxes themselves get narrower edges for scores in the millions, which else don't fit beside the title
   and push the whole board down. Everything from the heading to the board is made as large as fits, so that from one
   cell to the next it is a whole number of pixels: every tile looks the same in every cell. Gives back where the first
   cell is, and that number. */
const PREPARE = `
const [width, height, done] = arguments, until = Date.now() + 15000;
const ready = async () => {
  if (!localStorage.gameState) return Date.now() > until ? done("there is no game in the page") : setTimeout(ready, 20);
  await document.fonts.ready;
  const style = document.createElement("style"), script = document.createElement("script");
  style.textContent = "html { overflow: hidden } .tile, .tile-inner { transition: none !important; animation: none !important } .score-addition { display: none }" +
    ".alone, .alone body { background: black !important } .alone.light, .alone.light body { background: white !important } .alone * { visibility: hidden } .alone .tile, .alone .tile-inner { visibility: visible } .digit { display: inline-block; text-align: center } .long > * { padding-left: 15px !important; padding-right: 15px !important }";
  script.textContent = "window.requestAnimationFrame = (draw) => draw(); window.screenOf2048 = new HTMLActuator();" +
    "window.show = (cells, score, bestScore, look) => { document.documentElement.className = look; screenOf2048.actuate({ cells: JSON.parse(cells) }, { score, bestScore });" +
    "for (const [css, number] of [['.score-container', score], ['.best-container', bestScore]]) document.querySelector(css).replaceChildren(...Array.from(number, (digit) => Object.assign(document.createElement('span'), { className: 'digit', textContent: digit })));" +
    "document.querySelector('.scores-container').classList.toggle('long', score.length + bestScore.length > 12); };";
  document.head.append(style, script);
  show("[]", "0123456789", "0", "");
  style.textContent += ".digit { width: " + Math.max(...Array.from(document.querySelectorAll(".digit"), (digit) => digit.getBoundingClientRect().width)) + "px }";
  const heading = document.querySelector(".heading"), board = document.querySelector(".game-container");
  const larger = Math.floor((121 * height) / (board.getBoundingClientRect().bottom - heading.getBoundingClientRect().top + 40)) / 121;
  document.documentElement.style.zoom = larger;
  const top = heading.getBoundingClientRect().top, bottom = board.getBoundingClientRect().bottom;
  document.body.style.marginTop = parseFloat(getComputedStyle(document.body).marginTop) + (height - bottom - top) / 2 / larger + "px";
  if (innerWidth !== width || innerHeight !== height) return done("the window is " + innerWidth + " x " + innerHeight);
  const cell = document.querySelector(".tile-container").getBoundingClientRect();
  done({ x: cell.left, y: cell.top, step: 121 * larger });
};
ready();`;

/* Shows a board, and gives back where the scores are and where each of their digits begins and ends. */
const SHOW = `
const [cells, score, best, look, done] = arguments;
window.show(cells, score, best, look);
const digits = (css) => Array.from(document.querySelector(css).children, (digit) => { const { left, right } = digit.getBoundingClientRect(); return [left, right]; });
const { top, bottom } = document.querySelector(".scores-container").getBoundingClientRect();
done({ top, bottom, score: digits(".score-container"), best: digits(".best-container") });`;

interface Digits { top: number; bottom: number; score: [number, number][]; best: [number, number][] }

/** A picture as it is stored: red, green and blue of every pixel. */
function raw(png: Buffer): Buffer {
  const { stdout, stderr } = spawnSync("ffmpeg", ["-v", "error", "-f", "png_pipe", "-i", "-", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { input: png, maxBuffer: 1 << 26 });
  if (stdout?.length !== ROW * HEIGHT) throw new Error(`ffmpeg can't read a picture of the page: ${stderr}`);
  return stdout;
}

const cellsOf = (board: number[]) => JSON.stringify([0, 1, 2, 3].map((x) => [0, 1, 2, 3].map((y) => (board[4 * y + x] ? { x, y, value: board[4 * y + x] } : null))));
const NONE = Array<number>(16).fill(0);

/** A tile cut out: for every pixel what it adds, and how much of what is behind it is still seen (0 to 255). */
interface Cut { left: number; top: number; width: number; height: number; adds: Uint8Array; through: Uint8Array }

/** Draws the game from pieces of the original's page. */
export class Painter {
  readonly picture = Buffer.alloc(ROW * HEIGHT);
  readonly #empty: Buffer;
  readonly #cuts = new Map<number, Cut>();
  readonly #numbers = new Map<string, { digits: Digits; strips: Buffer[] }>();
  readonly #place: { x: number; y: number; step: number };

  private constructor(empty: Buffer, place: { x: number; y: number; step: number }) {
    this.#empty = empty;
    this.#place = place;
  }

  /** Everything that a game with these tiles and scores needs. */
  static async from(firefox: Firefox, all: Set<number>, scores: number[], bests: number[]): Promise<Painter> {
    const place = await firefox.run(PREPARE, WIDTH, HEIGHT);
    if (typeof place === "string") throw new Error(place);
    if (Math.abs(place.step - Math.round(place.step)) > 0.01) throw new Error(`the cells are ${place.step} pixels apart`);
    const show = (board: number[], score: string, best: string, look = ""): Promise<Digits> => firefox.run(SHOW, cellsOf(board), score, best, look);
    const see = async () => raw(await firefox.screenshot());

    await show(NONE, "0", "0");
    const painter = new Painter(await see(), { x: Math.round(place.x), y: Math.round(place.y), step: Math.round(place.step) });

    // alone on black it is what it adds, and what more there is on white comes through it
    const left = Math.round(place.x) - GLOW, top = Math.round(place.y) - GLOW, size = Math.round(place.step) + 2 * GLOW;
    for (const tile of all) {
      const board = NONE.with(0, tile);
      await show(board, "0", "0", "alone");
      const dark = await see();
      await show(board, "0", "0", "alone light");
      const light = await see(), seen = (x: number, y: number) => light[ROW * y + 3 * x + 1] - dark[ROW * y + 3 * x + 1] < 255;
      const there = Array.from({ length: size }, (_, i) => i), xs = there.filter((x) => there.some((y) => seen(left + x, top + y))), ys = there.filter((y) => there.some((x) => seen(left + x, top + y)));
      const width = xs.at(-1)! - xs[0] + 1, height = ys.at(-1)! - ys[0] + 1, adds = new Uint8Array(3 * width * height), through = new Uint8Array(3 * width * height);
      for (let y = 0; y < height; y++)
        for (let x = 0, at = ROW * (top + ys[0] + y) + 3 * (left + xs[0]); x < 3 * width; x++, at++) {
          adds[3 * width * y + x] = dark[at];
          through[3 * width * y + x] = Math.max(0, light[at] - dark[at]);
        }
      painter.#cuts.set(tile, { left: xs[0] - GLOW, top: ys[0] - GLOW, width, height, adds, through });
    }

    // every digit in every place, for every length that the two scores have
    for (const length of new Set(scores.map((score, i) => `${`${score}`.length} ${`${bests[i]}`.length}`))) {
      const [score, best] = length.split(" ").map(Number), strips: Buffer[] = [];
      let digits!: Digits;
      for (const digit of "0123456789") {
        digits = await show(NONE, digit.repeat(score), digit.repeat(best));
        strips.push(Buffer.from((await see()).subarray(ROW * Math.floor(digits.top), ROW * Math.ceil(digits.bottom))));
      }
      painter.#numbers.set(length, { digits, strips });
    }
    return painter;
  }

  /** How far its picture of a board is from what the page draws itself: the largest difference in a colour, of 255. */
  async off(firefox: Firefox, board: number[], score: number, best: number): Promise<number> {
    await firefox.run(SHOW, cellsOf(board), `${score}`, `${best}`, "");
    const right = raw(await firefox.screenshot()), mine = this.paint(still(board), score, best);
    let off = 0;
    for (let i = 0; i < right.length; i++) off = Math.max(off, Math.abs(right[i] - mine[i]));
    return off;
  }

  /** `x` and `y`: how far from the first cell, in cells to the right and down. */
  paint(all: { tile: number; x: number; y: number }[], score: number, best: number): Buffer {
    const { picture } = this, { x, y, step } = this.#place;
    this.#empty.copy(picture);
    const { digits, strips } = this.#numbers.get(`${`${score}`.length} ${`${best}`.length}`)!, top = Math.floor(digits.top);
    strips[0].copy(picture, ROW * top);
    for (const [number, places] of [[score, digits.score], [best, digits.best]] as const)
      places.forEach(([from, to], i) => {
        const strip = strips[Number(`${number}`[i])], start = 3 * Math.round(from), end = 3 * Math.round(to);
        for (let row = 0; row < strip.length; row += ROW) strip.copy(picture, ROW * top + row + start, row + start, row + end);
      });
    for (const one of all) {
      const { left, top, width, height, adds, through } = this.#cuts.get(one.tile)!;
      let at = 0, to = ROW * (y + top + Math.round(one.y * step)) + 3 * (x + left + Math.round(one.x * step));
      for (let row = 0; row < height; row++, to += ROW)
        for (let i = 0; i < 3 * width; i++, at++) {
          const behind = through[at];
          picture[to + i] = behind === 0 ? adds[at] : behind === 255 ? picture[to + i] : adds[at] + ((picture[to + i] * behind + 127) / 255 | 0);
        }
    }
    return picture;
  }
}

const still = (board: number[]) => slides(board, "l").map(({ tile, from }) => ({ tile, x: from % 4, y: from >> 2 }));

/** Opens the original's page in a browser as large as the video. */
export async function atThePage<T>(game: string, work: string, use: (firefox: Firefox) => Promise<T>): Promise<T> {
  const web = pageOf(game);
  await new Promise<void>((ready) => web.listen(0, "127.0.0.1", ready));
  let firefox: Firefox | undefined;
  try {
    firefox = await Firefox.start(join(work, "video"), false, { "layout.frame_rate": 60 }, { MOZ_HEADLESS_WIDTH: `${WIDTH}`, MOZ_HEADLESS_HEIGHT: `${HEIGHT}` });
    await firefox.call("WebDriver:FullscreenWindow");
    await firefox.open(`http://127.0.0.1:${(web.address() as AddressInfo).port}/`);
    return await use(firefox);
  } finally {
    firefox?.stop();
    web.close();
  }
}

/* ---- the video ---- */

/** Draws the kept game in `dir` and gives back how many pictures the video has. */
async function video(game: string, dir: string, speed: number, fps: number, hold: number, work: string): Promise<number> {
  check(dir);
  const lines = readFileSync(join(dir, "moves.txt"), "utf8").trim().split("\n"), keys = lines.map((line) => line[17]);
  const boards = lines.map((line) => tiles(line.slice(0, 16))), scores = [0];
  keys.forEach((key, i) => scores.push(scores[i] + press(boards[i], key).points));
  const end = [...NONE];
  for (const tile of JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).grid.cells.flat()) if (tile) end[4 * tile.position.y + tile.position.x] = tile.value;
  boards.push(end);
  const { best }: Times = JSON.parse(readFileSync(join(dir, "times.json"), "utf8")), bests = scores.map((score) => Math.max(best, score));

  const painter = await atThePage(game, work, async (firefox) => {
    const painter = await Painter.from(firefox, new Set(boards.flat().filter(Boolean)), scores, bests);
    for (const i of [0, 0.3, 0.6, 0.9, 1].map((part) => Math.round(part * keys.length))) {
      const off = await painter.off(firefox, boards[i], scores[i], bests[i]);
      if (off > 8) throw new Error(`board ${i} isn't what the page draws: ${off} of 255 off`);
    }
    return painter;
  });

  const part = join(dir, "game.part.mp4"), pictures = lengthOf(keys.length, fps, speed, hold);
  const encoder = spawn("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-video_size", `${WIDTH}x${HEIGHT}`, "-framerate", `${fps}`, "-i", "-",
    "-vf", "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-movflags", "+faststart", part], { stdio: ["pipe", "inherit", "inherit"] });
  const encoded = new Promise<void>((done, failed) => {
    encoder.on("error", failed);
    encoder.on("exit", (code) => (code === 0 ? done() : failed(new Error(`ffmpeg ended with ${code}`))));
  });
  encoded.catch(() => {}); // it is awaited below
  encoder.stdin.on("error", () => {});
  try {
    for (let n = 0, drawn = ""; n < pictures; n++) {
      const { move, part } = momentOf(n, keys.length, fps, speed), i = part ? move + 1 : move, now = part % 1 ? `${n}` : `board ${i}`;
      if (now !== drawn) {
        const all = part % 1 ? slides(boards[move], keys[move]).map(({ tile, from, to }) => ({ tile, x: (from % 4) * (1 - part) + (to % 4) * part, y: (from >> 2) * (1 - part) + (to >> 2) * part })) : still(boards[i]);
        painter.paint(all, scores[i], bests[i]);
        drawn = now;
      }
      const failed = await new Promise((done) => encoder.stdin.write(painter.picture, done)); // then it can be painted over
      if (failed) break; // `encoded` says why
    }
    encoder.stdin.end();
    await encoded;
    renameSync(part, join(dir, "game.mp4"));
    return pictures;
  } finally {
    encoder.kill();
    rmSync(part, { force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) { // also through a link
  const { values: option, positionals: [game, dir] } = parseArgs({
    allowPositionals: true,
    options: { speed: { type: "string", default: "10" }, fps: { type: "string", default: "60" }, hold: { type: "string", default: "5" }, work: { type: "string" } },
  });
  if (!game || !dir) {
    console.error("usage: node official/video.ts GAME DIR [--speed 10] [--fps 60] [--hold 5]");
    process.exit(2);
  }
  const work = mkdtempSync(join(option.work ?? "/dev/shm", "2048-video-")), began = Date.now();
  let code = 0;
  try {
    const made = await video(game, dir, Number(option.speed), Number(option.fps), Number(option.hold), work);
    console.log(`${join(dir, "game.mp4")}: ${made} pictures, ${(made / Number(option.fps)).toFixed(1)} s, made in ${Math.round((Date.now() - began) / 1000)} s`);
  } catch (error) {
    console.error(`no video of ${dir}: ${(error as Error).message}`);
    code = 1;
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  process.exit(code);
}
