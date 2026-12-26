// The trainer in C (native/). It needs a 64-bit Arm computer with Linux and gcc, such as a Raspberry Pi 5.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const can = process.arch === "arm64" && process.platform === "linux" && spawnSync("gcc", ["--version"]).status === 0;
const src = join(dirname(fileURLToPath(import.meta.url)), "..", "native");
const flags = ["-mcpu=native", "-fno-strict-aliasing", "-Wall", "-Wextra", "-Werror"];
const opts = { skip: can ? false : "needs 64-bit Arm, Linux and gcc" };

const work = can ? mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "native-")) : "";
process.on("exit", () => work && rmSync(work, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(what: string, ready: () => boolean, ms = 20_000) {
  for (const end = Date.now() + ms; !ready(); await sleep(50)) assert.ok(Date.now() < end, `waited too long: ${what}`);
}

test("the engine agrees with src/core, the network survives being saved, and the endgame tables are exact", opts, () => {
  const check = join(work, "check");
  execFileSync("gcc", ["-O2", ...flags, "-o", check, join(src, "check.c"), "-lpthread", "-lm"]);
  assert.match(execFileSync(check, { cwd: work, encoding: "utf8" }), /all good/);
});

test("the player for the largest tiles halves boards and follows the endgame tables", opts, () => {
  const check = join(work, "check_bot");
  execFileSync("gcc", ["-O2", ...flags, "-o", check, join(src, "check_bot.c"), "-lpthread", "-lm"]);
  const run = spawnSync(check, { cwd: work, encoding: "utf8" });
  assert.match(run.stdout, /all good/, run.stdout + run.stderr);
});

test("a network for the road to one tile learns it, and what it learned survives being saved", opts, () => {
  const program = join(work, "chain"), road = join(work, "512.road"), starts = join(work, "starts.txt");
  execFileSync("gcc", ["-O3", ...flags, "-o", program, join(src, "chain.c"), "-lpthread", "-lm"]);
  // a 256 and a few small tiles, on the way to a 512
  writeFileSync(starts, Array.from({ length: 400 }, (_, i) => `8${"0".repeat(i % 7)}1${"0".repeat(i % 5)}2`.padEnd(16, "0")).join("\n") + "\n");
  const run = (...more: string[]) => execFileSync(program, [road, "--goal", "9", "--starts", starts, "--from", "1", "--tables", "0", ...more], { encoding: "utf8" });
  const report = run("--minutes", "0.3", "--every", "3", "--head-start", "0.2", "--settle", "0.1");
  const learned = [...report.matchAll(/test ([\d.]+)%/g)].map((m) => Number(m[1]));
  // more and more gently at the end
  const strength = [...report.matchAll(/settling \(([\d.]+)\)/g)].map((m) => Number(m[1]));
  assert.ok(strength[0] === 1 && strength.length > 1 && strength.at(-1)! < 0.7, `it settled at ${strength.join(", ")}`);
  assert.ok(learned.at(-1)! > 90, `gets there in ${learned.join("%, ")}% of games`);
  const again = Number(/([\d.]+)% of 2000 games/.exec(run("--test", "2000"))![1]);
  assert.ok(Math.abs(again - learned.at(-1)!) < 0.01, `${again}% after reading it again, not ${learned.at(-1)}%`);
});

test("the trainer trains, reports, pauses, saves and carries on", opts, async () => {
  const program = join(work, "train");
  const dir = join(work, "data"), run = join(work, "run");
  execFileSync("gcc", ["-O3", ...flags, "-o", program, join(src, "train.c"), "-lpthread", "-lm"]);
  mkdirSync(run);
  const statusFile = join(run, "status.json"), latest = join(dir, "latest.net"), best = join(dir, "best.net");
  const status = () => JSON.parse(readFileSync(statusFile, "utf8"));
  const history = () => JSON.parse(readFileSync(join(run, "history.json"), "utf8"));
  const start = (...more: string[]) => {
    rmSync(statusFile, { force: true });
    const p = spawn(program, ["--dir", dir, "--status", statusFile, "--threads", "2", "--round", "0.5", "--test-games", "40", "--max-temp", "200", ...more]);
    let said = "";
    p.stdout.on("data", (d) => (said += d));
    p.stderr.on("data", (d) => (said += d));
    const ended = new Promise<number | null>((done) => p.on("exit", done));
    return { stop: () => (p.kill("SIGTERM"), ended), said: () => said };
  };

  // from nothing: the first test is the start, then a round at a time
  let t = start();
  await until("two rounds", () => existsSync(join(run, "history.json")) && history().length >= 3);
  let s = status();
  assert.equal(history()[0].gen, 0);
  assert.equal(history()[1].gen, 1);
  assert.ok(history()[2].avg > 2 * history()[0].avg, "it should learn");
  for (const key of ["at", "startedAt", "mode", "temp", "maxTemp", "gen", "threads", "progress", "movesPerSec", "moves", "games", "alpha", "recentAvg", "testGames", "saveEvery", "unsaved", "lastSave", "saveError", "start", "best", "last"])
    assert.ok(key in s, `status.json has ${key}`);
  assert.equal(s.testGames, 40);
  assert.ok(s.best.avg >= s.last.avg && s.best.best);
  assert.ok(!existsSync(latest), "nothing is written before it is time");

  // pause and carry on
  writeFileSync(join(run, "pause"), "");
  await until("a pause", () => status().mode === "paused");
  const paused = status().moves;
  await sleep(700);
  assert.equal(status().moves, paused);
  rmSync(join(run, "pause"));
  await until("carrying on", () => status().moves > paused);

  // save when asked
  writeFileSync(join(run, "save"), "");
  await until("a save", () => existsSync(latest) && !existsSync(join(run, "save")));
  await until("the end of the save", () => status().mode !== "saving" && status().saveError === null);

  // a stop saves too, and a restart knows everything
  await sleep(500);
  assert.equal(await t.stop(), 0);
  const saved = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.ok(saved.run.totals.moves > 1e6);
  assert.ok(saved.tests.length >= 3);
  t = start();
  await until("the restart", () => existsSync(statusFile));
  s = status();
  assert.ok(s.moves >= saved.run.totals.moves);
  assert.equal(s.unsaved && s.moves === saved.run.totals.moves, false);
  assert.ok(s.gen >= saved.run.gen);
  assert.deepEqual(history().slice(0, saved.tests.length), saved.tests);
  await until("another round", () => history().length > saved.tests.length);

  // save by itself, here after every round: a copy of the best network plays the same test with the same result
  await t.stop();
  t = start("--save-hours", "0");
  const copy = join(work, "copy.net");
  let tested = 0;
  await until("a new best with a save of its own", () => {
    if (!/the new best[^\n]*\nsaved everything/.test(t.said())) return false;
    tested = history().findLast((h: { best: boolean }) => h.best).avg;
    copyFileSync(best, copy);
    return true;
  });
  await t.stop();
  const play = join(work, "play");
  execFileSync("gcc", ["-O3", ...flags, "-o", play, join(src, "play.c"), "-lpthread", "-lm"]);
  const games = (...more: string[]) => Number(/average (\d+)/.exec(execFileSync(play, [copy, "--games", "40", "--threads", "2", ...more], { encoding: "utf8" }))![1]);
  assert.ok(Math.abs(games() - tested) <= 0.5, `it plays like the tested network: ${games()}, not ${tested}`);
  const ahead = games("--look", "1");
  assert.ok(ahead > 1.3 * tested, `looking ahead should help: ${ahead} against ${tested}`);

  // a damaged file: the best network takes over; both damaged: it doesn't start over by itself
  const damage = (path: string) => {
    const f = openSync(path, "r+");
    writeSync(f, "damaged!", Math.floor(statSync(path).size / 2));
    closeSync(f);
  };
  const separate = readFileSync(best); // they may be one file under two names
  rmSync(best);
  writeFileSync(best, separate);
  damage(latest);
  t = start();
  await until("the best network", () => existsSync(statusFile));
  assert.match(t.said(), /damaged, trying the best network\ncarrying on/);
  assert.equal(await t.stop(), 0);
  damage(latest);
  damage(best);
  const r = spawnSync(program, ["--dir", dir, "--status", statusFile], { encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /damaged too/);
});

test("the trainer waits while the processor is too hot", opts, async () => {
  const program = join(work, "train"), statusFile = join(work, "hot.json");
  const p = spawn(program, ["--dir", join(work, "hot"), "--status", statusFile, "--threads", "1", "--test-games", "1000000", "--max-temp", "1"]);
  const ended = new Promise((done) => p.on("exit", done));
  await until("cooling down", () => existsSync(statusFile) && JSON.parse(readFileSync(statusFile, "utf8")).mode === "cooling down");
  p.kill("SIGTERM");
  assert.equal(await ended, 0);
  assert.ok(!existsSync(join(work, "hot", "latest.net")), "there was nothing to save");
});
