// The web page where the bot plays (space/). Needs what test/official.test.ts needs, but no Firefox.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const original = process.env.ORIGINAL_2048 ?? join(homedir(), "trainer-2048", "official");
const can = process.arch === "arm64" && process.platform === "linux" && spawnSync("gcc", ["--version"]).status === 0 && existsSync(join(original, "index.html"));
const work = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "space-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const compile = (to: string, name: string, ...more: string[]) => {
  execFileSync("gcc", ["-O3", "-mcpu=native", "-fno-strict-aliasing", "-Wall", "-Wextra", "-Werror", ...more, "-o", join(work, to), join(root, "native", `${name}.c`), "-lpthread", "-lm"]);
  return join(work, to);
};

/** The page's own scripts with only as much of a browser around them as they use. `frame` draws one picture. */
function open(page: string, url: string) {
  const element = () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, on: {} as Record<string, () => void>, addEventListener(name: string, f: () => void) { this.on[name] = f; }, textContent: "", value: "2", max: 0 });
  const parts: Record<string, ReturnType<typeof element>> = {};
  let now = 0, frames: ((now: number) => void)[] = [];
  const context: Record<string, any> = {
    console, crypto, Uint32Array, JSON,
    document: { getElementById: (id: string) => (parts[id] ??= element()), body: element() },
    performance: { now: () => now },
    fetch: (path: string, options: object) => fetch(new URL(path, url), options),
  };
  context.window = context;
  context.requestAnimationFrame = (f: (now: number) => void) => frames.push(f);
  vm.createContext(context);
  context.Input = class { events: Record<string, ((data?: unknown) => void)[]> = {}; on(name: string, f: () => void) { (this.events[name] ??= []).push(f); } emit(name: string, data?: unknown) { for (const f of this.events[name] ?? []) f(data); } };
  context.Screen = class { drawn = 0; actuate() { this.drawn++; } continueGame() {} };
  context.Store = class { best = 0; getGameState() { return null; } setGameState() {} clearGameState() {} getBestScore() { return this.best; } setBestScore(score: number) { this.best = score; } };
  for (const file of ["grid", "tile", "game_manager", "bot"]) vm.runInContext(readFileSync(join(page, "js", `${file}.js`), "utf8"), context);
  const game = vm.runInContext("new GameManager(4, Input, Screen, Store)", context);
  return {
    game, parts,
    count: () => context.bot.count() as { moves: number; apart: number },
    board: () => context.bot.board() as string,
    frame() { now += 1000 / 60; const due = frames; frames = []; for (const f of due) f(now); },
  };
}

test("the bot plays the original on the web page, and the page and the server agree on every tile", { skip: can ? false : "needs 64-bit Arm Linux, gcc and the original" }, async () => {
  // a network that has practised for a few seconds
  const trainer = spawn(compile("train", "train"), ["--dir", join(work, "data"), "--status", join(work, "status.json"), "--threads", "2", "--round", "0.5", "--test-games", "40", "--max-temp", "200"], { stdio: "ignore" });
  await new Promise((done) => (trainer.on("exit", done), setTimeout(() => trainer.kill("SIGTERM"), 8_000)));
  const net = join(work, "data", "best.net"), page = join(work, "page");
  execFileSync(process.execPath, [join(root, "space", "make-page.mjs"), original, page]);

  // both ways of adding up the network make the same moves
  const [arm, plain] = [compile("bot", "bot"), compile("plain", "bot", "-DPLAIN_C")].map((bot) => execFileSync(bot, [net, "--games", "20", "--tables", "0", "--look", "0"], { encoding: "utf8" }).split("\n").slice(1).join("\n"));
  assert.equal(plain, arm);

  const port = 20000 + (process.pid % 20000), url = `http://127.0.0.1:${port}/`;
  const server = spawn(process.execPath, [join(root, "space", "server.mjs"), "--page", page, "--bot", join(work, "plain"), "--net", net, "--tables", "0", "--port", String(port), "--socket", join(work, "bot.sock")], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise<void>((done) => server.stdout.on("data", (text) => String(text).includes("ready") && done()));
    const ask = (body: unknown) => fetch(url + "moves", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
    for (const wrong of ["", "{", "null", { board: "0", seed: 1, count: 1 }, { board: "z".repeat(16), seed: 1, count: 1 }, { board: "1".repeat(16), seed: -1, count: 1 }, { board: "1".repeat(16), seed: 1, count: 501 }, { board: "1".repeat(16), seed: 1.5, count: 1 }]) assert.equal((await ask(wrong)).status, 400, JSON.stringify(wrong));
    assert.deepEqual(await (await ask({ board: "1212212112122121", seed: 5, count: 20 })).json(), { board: "1212212112122121", seed: 5, moves: "" });
    assert.match(await (await fetch(url)).text(), /js\/bot\.js/);
    assert.equal((await fetch(url + "..%2fserver.mjs")).status, 404);

    const visitor = open(page, url);
    visitor.parts["bot-speed"].value = "5"; // 200 moves a second
    visitor.parts["bot-speed"].on.input();
    const play = async (enough: () => boolean) => { for (const end = Date.now() + 20_000; !enough(); await new Promise((done) => setTimeout(done, 1))) { assert.ok(Date.now() < end, JSON.stringify(visitor.count())); visitor.frame(); } };
    await play(() => visitor.count().moves >= 3000);
    assert.equal(visitor.count().apart, 0);
    assert.ok(visitor.game.actuator.drawn < visitor.count().moves, "one drawing for each picture at most");

    // the visitor takes over, and hands the game back
    const moves = visitor.count().moves;
    for (const key of [0, 1, 2, 3]) visitor.game.inputManager.emit("move", key);
    const board = visitor.board();
    for (let n = 0; n < 100; n++) visitor.frame();
    assert.deepEqual([visitor.board(), visitor.count().moves], [board, moves]);
    visitor.parts["bot-button"].on.click();
    await play(() => visitor.count().moves >= moves + 1000);
    assert.equal(visitor.count().apart, 0);
  } finally {
    server.kill();
  }
});
