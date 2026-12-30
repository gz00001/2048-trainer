// The trainer in C (native/). It needs a 64-bit Arm computer with Linux and gcc, such as a Raspberry Pi 5.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn as spawnChild, spawnSync, type ChildProcess } from "node:child_process";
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

// a test that fails must not leave its trainer running: the run would never end
const running = new Set<ChildProcess>();
afterEach(() => {
  for (const p of running) p.kill("SIGKILL");
  running.clear();
});
function spawn(...args: [string, string[]]) {
  const p = spawnChild(...args);
  running.add(p);
  return p;
}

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

/** a program of native/, built once */
const built = new Map<string, string>();
function build(name: string): string {
  if (!built.has(name)) {
    execFileSync("gcc", ["-O3", ...flags, "-o", join(work, name), join(src, `${name}.c`), "-lpthread", "-lm"]);
    built.set(name, join(work, name));
  }
  return built.get(name)!;
}
/** the average of the trainer's own test games, played by bot.c, without looking ahead unless `more` says so */
const plays = (net: string, games: number, ...more: string[]): number =>
  Number(/average (\d+)/.exec(execFileSync(build("bot"), [net, "--games", String(games), "--seed", "0", "--until", "16", "--tables", "0", "--threads", "2", "--look", "0", "--road-look", "0", ...more], { encoding: "utf8" }))![1]);

test("the last part of the network starts by itself, learns and is in the same file", opts, async () => {
  // the roads to a 1024 and a 2048 instead of a 32768 and a 65536: those take seconds, not days
  const dir = join(work, "roads"), run = join(work, "roads-run"), copy = join(work, "roads.net");
  mkdirSync(run);
  const start = (roads = "10,11") => {
    const p = spawn(build("train"), ["--dir", dir, "--status", join(run, "status.json"), "--roads", roads, "--threads", "2", "--round", "1", "--test-games", "200", "--head-start", "0.2", "--tables", "0", "--look-games", "0", "--save-hours", "0", "--max-temp", "200"]);
    let said = "";
    p.stdout.on("data", (d) => (said += d));
    const ended = new Promise<number | null>((done) => p.on("exit", done));
    return { said: () => said, ended, stop: () => (p.kill("SIGTERM"), ended) };
  };
  const chances = (said: string, goal: number) => [...said.matchAll(new RegExp(`the road to a ${goal}: ([\\d.]+)% get there`, "g"))].map((m) => Number(m[1]));
  let t = start();
  await until("both roads", () => (chances(t.said(), 1024).at(-1) ?? 0) > 60 && (chances(t.said(), 2048).at(-1) ?? 0) > 50, 60_000);
  assert.ok(t.said().indexOf("road to a 2048 starts to learn with 5") < t.said().indexOf("road to a 2048 starts to learn with 4"), "the last stage first");
  let tested = 0;
  await until("a best network with both", () => {
    if (!/the new best[^\n]*\n(  [^\n]*\n)*saved everything[^\n]*\n$/.test(t.said())) return false;
    tested = JSON.parse(readFileSync(join(run, "history.json"), "utf8")).at(-1).avg;
    copyFileSync(join(dir, "best.net"), copy);
    return true;
  }, 60_000);
  assert.equal(await t.stop(), 0);
  // the weights of the roads are rounded in the file, so some of the games go another way
  assert.ok(Math.abs(plays(copy, 200) / tested - 1) < 0.1, `it plays like the tested network: ${plays(copy, 200)}, not ${tested}`);
  t = start();
  await until("the first round after a restart", () => chances(t.said(), 2048).length > 0);
  assert.doesNotMatch(t.said(), /starts to learn/);
  assert.ok(chances(t.said(), 1024)[0]! > 50 && chances(t.said(), 2048)[0]! > 40, "it knows what it had learned");
  assert.equal(await t.stop(), 0);
  // The road to a 2048 gets longer: from its first tile, the 1024. The rest stays, and its new lengths start one after the
  // other. Each only learns at first, and the next one waits until it plays, which is when it does as well as the others.
  t = start("10,11:1");
  await until("the new lengths", () => /road to a 2048 now plays with 1 tile/.test(t.said()), 240_000);
  assert.deepEqual([...t.said().matchAll(/road to a 2048 (starts to learn|now plays) with (\d)/g)].map((m) => `${m[1]} ${m[2]}`), [3, 2, 1].flatMap((n) => [`starts to learn ${n}`, `now plays ${n}`]));
  for (const m of t.said().matchAll(/now plays with [^:]*: a game is worth ([\d.]+)% with it, ([\d.]+)% without/g)) assert.ok(Number(m[1]) >= Number(m[2]), m[0]);
  // new lengths still play badly, but the player gets as far with them as the trainer
  await until("a saved round with all of them", () => {
    if (!/the road to a 2048: [\d.]+% get there, from one tile to the next( \d+%){5}[^\n]*\n(saved everything[^\n]*\n)$/.test(t.said())) return false;
    tested = JSON.parse(readFileSync(join(run, "history.json"), "utf8")).at(-1).avg;
    copyFileSync(join(dir, "latest.net"), copy);
    return true;
  }, 60_000);
  assert.equal(await t.stop(), 0);
  assert.ok(Math.abs(plays(copy, 200) / tested - 1) < 0.1, `it plays the longer road like the trainer: ${plays(copy, 200)}, not ${tested}`);
  t = start("10,11:1");
  await until("the first round after a restart", () => chances(t.said(), 2048).length > 0);
  assert.doesNotMatch(t.said(), /starts to learn/);
  assert.equal(await t.stop(), 0);
  for (const wrong of ["10,11:5", "10,11:0", "10:", "10,", "9", "17", "10,11,12,13"]) assert.equal(await start(wrong).ended, 2, wrong);
});

test("the trainer trains, reports, pauses, saves and carries on", opts, async () => {
  const program = build("train"), dir = join(work, "data"), run = join(work, "run");
  mkdirSync(run);
  const statusFile = join(run, "status.json"), latest = join(dir, "latest.net"), best = join(dir, "best.net");
  const status = () => JSON.parse(readFileSync(statusFile, "utf8"));
  const history = () => JSON.parse(readFileSync(join(run, "history.json"), "utf8"));
  const start = (...more: string[]) => {
    rmSync(statusFile, { force: true });
    const p = spawn(program, ["--dir", dir, "--status", statusFile, "--threads", "2", "--round", "0.5", "--test-games", "40", "--look-games", "0", "--max-temp", "200", "--tables", "0", ...more]);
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
  assert.ok(Math.abs(plays(copy, 40) - tested) <= 0.5, `it plays like the tested network: ${plays(copy, 40)}, not ${tested}`);
  const ahead = plays(copy, 40, "--look", "1");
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
  const left = readFileSync(latest);
  for (const there of [true, false]) { // also without a best network
    if (!there) rmSync(best);
    const r = spawnSync(program, ["--dir", dir, "--status", statusFile], { encoding: "utf8", timeout: 20_000 });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /best\.net can't be read either/);
    assert.ok(readFileSync(latest).equals(left), "it leaves the damaged file alone");
  }
});

test("the trainer tests a network looking ahead before it saves it, and keeps the newest unless it is clearly worse", opts, async () => {
  const dir = join(work, "ahead"), run = join(work, "ahead-run"), read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  mkdirSync(run);
  const start = (hours = "0") => {
    const p = spawn(build("train"), ["--dir", dir, "--status", join(run, "status.json"), "--threads", "2", "--round", "0.5", "--test-games", "40", "--look-games", "40", "--save-hours", hours, "--max-temp", "200", "--tables", "0"]);
    let said = "";
    p.stdout.on("data", (d) => (said += d));
    const ended = new Promise<number | null>((done) => p.on("exit", done));
    return { said: () => said, stop: () => (p.kill("SIGTERM"), ended) };
  };
  const ahead = (said: string) => [...said.matchAll(/looking one tile ahead: ([\d,]+) \+- [\d,]+/g)].map((m) => Number(m[1]!.replaceAll(",", "")));
  // stopped before the first of those tests: it is the best network there is
  let t = start("2");
  await until("a round", () => /round 1:/.test(t.said()));
  assert.equal(await t.stop(), 0);
  assert.ok(existsSync(join(dir, "best.net")), "the first save is the best network so far");
  t = start();
  await until("four saves", () => (t.said().match(/saved everything/g) ?? []).length >= 4, 60_000);
  assert.equal(await t.stop(), 0);
  const tests = read(join(run, "history.json")), { look } = read(join(run, "status.json"));
  assert.ok(ahead(t.said()).length >= 4, t.said());
  assert.equal(Math.round(look.avg), ahead(t.said()).at(-1));
  assert.ok(look.avg > 1.2 * tests.at(-1).avg, `looking ahead should help: ${look.avg} against ${tests.at(-1).avg}`);
  assert.ok(tests.every((x: { avg: number }, i: number) => !i || x.avg !== look.avg), "the other tests are a list of their own");
  assert.ok(existsSync(join(dir, "best.net")), "there is a best network");
  rmSync(join(run, "status.json"));
  t = start();
  await until("the status after a restart", () => existsSync(join(run, "status.json")) && read(join(run, "status.json")).mode === "training");
  assert.ok(read(join(run, "status.json")).look, "it knows that test after a restart");
  assert.equal(await t.stop(), 0);
});

test("from a given round on the trainer learns more gently, also after a restart", opts, async () => {
  const dir = join(work, "steps"), run = join(work, "steps-run");
  mkdirSync(run);
  const history = () => JSON.parse(readFileSync(join(run, "history.json"), "utf8")) as { gen: number; alpha: number }[];
  const start = (steps: string, early = "2:0.5") => {
    const p = spawn(build("train"), ["--dir", dir, "--status", join(run, "status.json"), "--threads", "2", "--round", "0.3", "--test-games", "20", "--look-games", "0", "--max-temp", "200", "--tables", "0", "--steps", steps, "--early-steps", early]);
    const ended = new Promise<number | null>((done) => p.on("exit", done));
    return { ended, stop: () => (p.kill("SIGTERM"), ended) };
  };
  const strengths = () => history().slice(1).map((t) => t.alpha);
  // the early lengths of a road have a strength of their own, only in the status
  const early = () => JSON.parse(readFileSync(join(run, "status.json"), "utf8")).earlyAlpha as number;
  let t = start("3:0.1,5:0.03");
  await until("five rounds", () => existsSync(join(run, "history.json")) && history().length >= 6);
  assert.equal(await t.stop(), 0);
  assert.deepEqual(strengths().slice(0, 5), [1, 1, 0.1, 0.1, 0.03]);
  assert.equal(early(), 0.5);
  const before = history().length;
  t = start("3:0.1,5:0.03");
  await until("another round", () => history().length > before);
  assert.equal(await t.stop(), 0);
  assert.equal(strengths().at(-1), 0.03);
  for (const wrong of ["3", "3:0", "5:0.1,3:0.03", "3:0.1,", "3:2"]) {
    assert.equal(await start(wrong).ended, 2, wrong);
    assert.equal(await start("3:0.1", wrong).ended, 2, `early ${wrong}`);
  }
});

// virtual machines, GitHub's runners among them, have no temperature to read
const sensor = existsSync("/sys/class/thermal/thermal_zone0/temp");
test("the trainer waits while the processor is too hot", { skip: opts.skip || (!sensor && "needs a processor temperature sensor") }, async () => {
  const program = build("train"), statusFile = join(work, "hot.json");
  const p = spawn(program, ["--dir", join(work, "hot"), "--status", statusFile, "--threads", "1", "--test-games", "1000000", "--max-temp", "1"]);
  const ended = new Promise((done) => p.on("exit", done));
  await until("cooling down", () => existsSync(statusFile) && JSON.parse(readFileSync(statusFile, "utf8")).mode === "cooling down");
  p.kill("SIGTERM");
  assert.equal(await ended, 0);
  assert.ok(!existsSync(join(work, "hot", "latest.net")), "there was nothing to save");
});
