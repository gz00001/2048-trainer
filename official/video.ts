/**
 * Makes a video of a kept game (see play.ts), at the speed it was played, from its first tile to the last one kept:
 *   node official/video.ts GAME DIR
 *
 * GAME    the folder with the original's index.html
 * DIR     the kept game. The video is DIR/game.mp4, 1920 x 1080.
 * --fps   pictures a second (default 60)
 * --hold  how long the last board stays, in seconds (default 5)
 * --work  for the browser's profile, best in memory (default: a new folder in /dev/shm)
 *
 * The game is played far faster than a screen can follow, in hidden windows, so nothing is filmed while it is played.
 * play.ts notes when every board was there, and here the original's own page draws the board of each moment again. Its
 * slides and pops are left out: they take 100 ms and more, and the next move comes after 3. Between two pictures there
 * are several moves, so not every board is seen. The game is checked first (proof.ts).
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Firefox } from "./firefox.ts";
import { pageOf } from "./page.ts";
import { check, press, tiles } from "./proof.ts";

/** When every board of the game was there, in ms from the first: one for each line of moves.txt, and one for the end.
 *  `best` is the best score that the page showed when the game began. */
export interface Times {
  best: number;
  ms: number[];
}

/** For every picture of the video, which board was on the screen. The first and the last picture show the first and the
 *  last board, whatever the speed. */
export function pictures(ms: number[], fps: number, hold: number): number[] {
  const last = ms.length - 1, shown: number[] = [];
  for (let picture = 0, board = 0; picture <= Math.ceil(((ms[last] - ms[0]) / 1000) * fps + hold * fps); picture++) {
    while (board < last && ms[board + 1] - ms[0] <= (picture * 1000) / fps) board++;
    shown.push(board);
  }
  return shown;
}

const WIDTH = 1920, HEIGHT = 1080;

/* Runs in the page once. The original's own drawing code is used from here on, without the wait for the screen, and
   everything from the heading to the board is made as large as fits. */
const PREPARE = `
const [width, height, done] = arguments, page = window.wrappedJSObject ?? window, until = Date.now() + 15000;
const ready = async () => {
  if (!localStorage.gameState) return Date.now() > until ? done("there is no game in the page") : setTimeout(ready, 20);
  await document.fonts.ready;
  const style = document.createElement("style");
  style.textContent = "html { overflow: hidden } .tile, .tile-inner { transition: none !important; animation: none !important } .score-addition { display: none }";
  document.head.append(style);
  const script = document.createElement("script");
  script.textContent = "window.requestAnimationFrame = (draw) => draw(); window.screenOf2048 = new HTMLActuator();" +
    "window.show = (cells, score, bestScore) => screenOf2048.actuate({ cells: JSON.parse(cells) }, { score, bestScore });";
  document.head.append(script);
  const place = () => [document.querySelector(".heading").getBoundingClientRect().top, document.querySelector(".game-container").getBoundingClientRect().bottom];
  const [from, to] = place(), larger = height / (to - from + 40);
  document.documentElement.style.zoom = larger;
  const [top, bottom] = place();
  document.body.style.marginTop = parseFloat(getComputedStyle(document.body).marginTop) + ((height - bottom - top) / 2) / larger + "px";
  done(innerWidth === width && innerHeight === height ? "" : "the window is " + innerWidth + " x " + innerHeight);
};
ready();`;

/** Draws the kept game in `dir` and gives back how many pictures the video has. */
async function video(game: string, dir: string, fps: number, hold: number, work: string): Promise<number> {
  check(dir);
  const lines = readFileSync(join(dir, "moves.txt"), "utf8").trim().split("\n");
  const { best, ms }: Times = JSON.parse(readFileSync(join(dir, "times.json"), "utf8"));
  if (ms.length !== lines.length + 1 || ms.some((at, i) => i && at < ms[i - 1])) throw new Error(`${ms.length} times for ${lines.length} moves`);
  const boards = lines.map((line) => tiles(line.slice(0, 16))), scores = [0];
  lines.forEach((line, i) => scores.push(scores[i] + press(boards[i], line[17]).points));
  const end = Array<number>(16).fill(0);
  for (const tile of JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).grid.cells.flat()) if (tile) end[4 * tile.position.y + tile.position.x] = tile.value;
  boards.push(end);

  const web = pageOf(game), part = join(dir, "game.part.mp4");
  await new Promise<void>((ready) => web.listen(0, "127.0.0.1", ready));
  let firefox: Firefox | undefined;
  const encoder = spawn("ffmpeg", ["-v", "error", "-y", "-f", "image2pipe", "-c:v", "png", "-framerate", `${fps}`, "-i", "-",
    "-vf", "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
    "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-movflags", "+faststart", part], { stdio: ["pipe", "inherit", "inherit"] });
  const encoded = new Promise<void>((done, failed) => {
    encoder.on("error", failed);
    encoder.on("exit", (code) => (code === 0 ? done() : failed(new Error(`ffmpeg ended with ${code}`))));
  });
  encoded.catch(() => {}); // it is awaited below
  encoder.stdin.on("error", () => {});
  try {
    firefox = await Firefox.start(join(work, "video"), false, { "layout.frame_rate": 60 }, { MOZ_HEADLESS_WIDTH: `${WIDTH}`, MOZ_HEADLESS_HEIGHT: `${HEIGHT}` });
    await firefox.call("WebDriver:FullscreenWindow");
    await firefox.open(`http://127.0.0.1:${(web.address() as AddressInfo).port}/`);
    const wrong = await firefox.run(PREPARE, WIDTH, HEIGHT);
    if (wrong) throw new Error(wrong);
    const shown = pictures(ms, fps, hold);
    let drawn = -1, picture: Buffer = Buffer.alloc(0);
    for (const board of shown) {
      if (board !== drawn) {
        const cells = [0, 1, 2, 3].map((x) => [0, 1, 2, 3].map((y) => (boards[board][4 * y + x] ? { x, y, value: boards[board][4 * y + x] } : null)));
        await firefox.run("const [cells, score, best, done] = arguments; (window.wrappedJSObject ?? window).show(cells, score, best); done()", JSON.stringify(cells), scores[board], Math.max(best, scores[board]));
        picture = await firefox.screenshot();
        drawn = board;
      }
      if (encoder.exitCode !== null) break; // `encoded` says why
      if (!encoder.stdin.write(picture)) await Promise.race([new Promise((ready) => encoder.stdin.once("drain", ready)), encoded]);
    }
    encoder.stdin.end();
    await encoded;
    renameSync(part, join(dir, "game.mp4"));
    return shown.length;
  } finally {
    firefox?.stop();
    encoder.kill();
    web.close();
    rmSync(part, { force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) { // also through a link
  const { values: option, positionals: [game, dir] } = parseArgs({
    allowPositionals: true,
    options: { fps: { type: "string", default: "60" }, hold: { type: "string", default: "5" }, work: { type: "string" } },
  });
  if (!game || !dir) {
    console.error("usage: node official/video.ts GAME DIR [--fps 60] [--hold 5]");
    process.exit(2);
  }
  const work = mkdtempSync(join(option.work ?? "/dev/shm", "2048-video-")), began = Date.now();
  let code = 0;
  try {
    const made = await video(game, dir, Number(option.fps), Number(option.hold), work);
    console.log(`${join(dir, "game.mp4")}: ${made} pictures, ${(made / Number(option.fps)).toFixed(1)} s, made in ${Math.round((Date.now() - began) / 1000)} s`);
  } catch (error) {
    console.error(`no video of ${dir}: ${(error as Error).message}`);
    code = 1;
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  process.exit(code);
}
