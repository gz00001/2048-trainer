/** Dashboard: polls the trainer, draws the chart and log, and drives the live board. */
export {};

interface EvalSummary { games: number; avg: number; median: number; max: number; reach: Record<string, number>; avgMoves: number }
interface GenRecord {
  gen: number;
  endedAt: number;
  totalGames: number;
  totalMoves: number;
  alpha: number;
  train: { games: number; avg: number; best: number };
  eval: EvalSummary;
  champion: boolean;
}
interface Status {
  now: number;
  plan: "free" | "paid";
  mode: string;
  net: { id: string; tuples: number; tupleSize: number; mb: number };
  run: null | {
    gen: number;
    phase: "train" | "eval" | "save";
    progress: number;
    alpha: number;
    lookahead?: { ms: number; stalled: number; patience: number };
    genMoves: number;
    totals: { games: number; moves: number };
    recent: [number, number][];
  };
  champion: GenRecord | null;
  speed: { movesPerSec: number; gamesPerHour: number };
  budget: {
    fraction: number;
    share: Record<string, number>;
    used: Record<string, number>;
    caps: Record<string, number>;
    othersKnown: boolean;
    alarmsLeft: number;
    nextAlarmAt: number;
  };
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const fmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const n = (v: number) => fmt.format(Math.round(v));
const pct = (v: number) => `${Math.round(v * 100)}%`;
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const SLIDE_MS = 120;

function hours(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 90) return `${m} min`;
  const h = m / 60;
  return h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`;
}

/* ------------------------------------------------------------ status */

/** Lookahead time per move the trainer has set for play. */
function autoThinkMs(): number {
  return status?.run?.lookahead?.ms ?? 25;
}

let status: Status | null = null;
let history: GenRecord[] = [];
let historyGen = -1;
let statusFailures = 0;

async function poll(): Promise<void> {
  try {
    const res = await fetch("/api/status", { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    status = (await res.json()) as Status;
    statusFailures = 0;
    const doneGens = status.champion ? status.champion.gen : 0;
    const lastGen = status.run ? status.run.gen - 1 : doneGens;
    if (lastGen !== historyGen) {
      const h = await fetch(`/api/history?v=${lastGen}`, { cache: "no-store" });
      if (h.ok) {
        history = (await h.json()) as GenRecord[];
        historyGen = lastGen;
      }
    }
    renderStatus();
    renderChart();
    renderBestTiles();
    renderLog();
    player.sync(status.champion ? status.champion.gen : null);
  } catch {
    statusFailures++;
    $("bar-status").textContent = "Can't reach the trainer right now. Trying again shortly.";
    if (!status) {
      player.unreachable();
      $("chart").innerHTML = `<p class="chart-msg">Couldn't load the training history. It will retry in 20 seconds.</p>`;
      $("chart").dataset.state = "error";
      $("best-tiles").innerHTML = `<li class="best-empty">Couldn't load the generations. It will retry shortly.</li>`;
    }
  }
}

function doing(s: Status): string {
  if (s.mode === "paused") return "Paused by the owner";
  if (s.mode === "sleep") return "Resting until midnight UTC";
  if (s.mode === "boot" || s.mode === "init") return "Setting up a fresh network";
  if (s.mode === "load") return "Loading saved weights";
  if (s.mode === "save" || s.run?.phase === "save") return "Saving the weights";
  if (s.run?.phase === "eval") return "Playing the test games";
  return "Playing practice games";
}

function renderStatus(): void {
  const s = status;
  if (!s) return;
  const run = s.run;
  const gen = run?.gen ?? 1;
  const progress = run?.progress ?? 0;
  const left = run && s.speed.movesPerSec > 0 ? ((1 - progress) * run.genMoves) / s.speed.movesPerSec : 0;

  let bar = `Training generation ${gen}, ${pct(progress)} done`;
  if (s.mode === "sleep") bar = `Daily cap reached. Training resumes after midnight UTC.`;
  else if (s.mode === "paused") bar = "Training is paused";
  else if (left > 0) bar += `, about ${hours(left * 1000)} to go`;
  $("bar-status").textContent = bar;

  $("n-gen").textContent = `Generation ${gen}`;
  $("n-phase").textContent = doing(s);
  $("n-games").textContent = n(run?.totals.games ?? 0);
  $("n-speed").innerHTML = `${n(s.speed.movesPerSec)}<span class="u"> moves/s</span>`;
  $("n-alpha").textContent = String(Math.round((run?.alpha ?? 0) * 10000) / 10000);
  const recent = run?.recent ?? [];
  $("n-recent").innerHTML = recent.length
    ? `${n(recent.reduce((a, g) => a + g[0], 0) / recent.length)}<span class="u"> average of ${recent.length}</span>`
    : "None yet";
  $("n-meter").style.transform = `scaleX(${Math.min(1, Math.max(0, progress))})`;

  const c = s.champion;
  if (c) {
    $("champ-avg").textContent = n(c.eval.avg);
    $("champ-avg").dataset.state = "full";
    const r2048 = c.eval.reach["2048"] ?? 0;
    $("champ-note").textContent = `Generation ${c.gen}, averaged over the same ${c.eval.games} test games with no lookahead. It reached 2048 in ${pct(r2048)} of them.`;
  } else {
    $("champ-avg").textContent = "Not yet";
    $("champ-avg").dataset.state = "empty";
    $("champ-note").textContent = "The first champion is set when generation 1 finishes its test games.";
  }

  const la = run?.lookahead;
  if (la) {
    $("t-auto").textContent = `Auto, ${la.ms} ms`;
    $("think-help").textContent =
      `Longer thinking searches more spawns ahead and plays stronger. Auto follows the trainer: ` +
      (la.ms >= 800
        ? `${la.ms} ms, its top step.`
        : `it steps up after ${la.patience} generations without a new champion (${la.stalled} so far).`);
  }

  renderBudget(s);
}

const METRICS: { key: string; label: string; unit: string }[] = [
  { key: "doRequests", label: "Requests", unit: "" },
  { key: "gbSeconds", label: "Compute", unit: " GB-s" },
  { key: "rowsWritten", label: "Rows written", unit: "" },
  { key: "rowsRead", label: "Rows read", unit: "" },
];

function renderBudget(s: Status): void {
  const b = s.budget;
  const f = b.fraction;
  $("budget-note").textContent =
    s.plan === "free"
      ? `Training stops at ${pct(f)} of the free daily limit and picks up again after midnight UTC.${b.othersKnown ? "" : " Counts this trainer only."}`
      : `Each day gets ${pct(f)} of a thirtieth of the monthly allowance.`;
  $("bars").innerHTML = METRICS.map(({ key, label, unit }) => {
    const used = b.used[key] ?? 0;
    const allowance = (b.caps[key] ?? 0) / f;
    const share = allowance ? used / allowance : 0;
    return `<li class="bar-row${share >= f ? " is-full" : ""}">
      <span class="bar-label">${label}</span>
      <span class="bar-fig num">${n(used)}<span class="u"> of ${n(allowance)}${unit}</span></span>
      <span class="track" style="--cap:${f}"><span class="fill" style="transform:scaleX(${Math.min(1, share)})"></span><span class="cap" aria-hidden="true"></span></span>
    </li>`;
  }).join("");
}

/* ------------------------------------------------------------- chart */

function niceStep(range: number, count: number): number {
  const raw = range / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const r = raw / mag;
  return (r <= 1 ? 1 : r <= 2 ? 2 : r <= 2.5 ? 2.5 : r <= 5 ? 5 : 10) * mag;
}

function renderChart(): void {
  const box = $("chart");
  const read = $("chart-read");
  if (!history.length) {
    const s = status;
    let msg = "The first point appears when generation 1 finishes.";
    if (s?.run && s.speed.movesPerSec > 0) {
      const left = ((1 - s.run.progress) * s.run.genMoves) / s.speed.movesPerSec;
      msg = `The first point appears when generation 1 finishes. It is ${pct(s.run.progress)} done, about ${hours(left * 1000)} to go.`;
    }
    box.innerHTML = `<p class="chart-msg">${msg}</p>`;
    box.dataset.state = "empty";
    read.textContent = "";
    return;
  }
  box.dataset.state = "full";
  const W = Math.max(280, box.clientWidth);
  const H = 220;
  const L = 52, R = 10, T = 10, B = 26;
  const g0 = history[0].gen;
  const g1 = history[history.length - 1].gen;
  const top = Math.max(...history.map((h) => h.eval.avg));
  const step = niceStep(top || 1, 4);
  const yMax = Math.ceil((top * 1.04) / step) * step || step;
  const x = (g: number) => L + (g1 === g0 ? (W - L - R) / 2 : ((g - g0) / (g1 - g0)) * (W - L - R));
  const y = (v: number) => T + (1 - v / yMax) * (H - T - B);

  let grid = "";
  for (let v = 0; v <= yMax + 1e-9; v += step) {
    grid += `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>`;
    grid += `<text class="tick" x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${v >= 1000 ? `${n(v / 1000)}k` : n(v)}</text>`;
  }
  const xt = g1 === g0 ? [g0] : [...new Set([g0, Math.round((g0 + g1) / 2), g1])];
  for (const g of xt) grid += `<text class="tick" x="${x(g)}" y="${H - 6}" text-anchor="middle">${g}</text>`;

  let champ = "";
  let best = -1;
  for (const h of history) {
    if (!h.champion) continue;
    champ += best < 0 ? `M${x(h.gen)},${y(h.eval.avg)}` : `H${x(h.gen)}V${y(h.eval.avg)}`;
    best = h.eval.avg;
  }
  if (best >= 0) champ += `H${x(g1)}`;
  const pts = history.map((h) => `<circle class="pt${h.champion ? " is-champ" : ""}" cx="${x(h.gen)}" cy="${y(h.eval.avg)}" r="${h.champion ? 3.5 : 2.5}"/>`).join("");

  box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">${grid}<path class="champ" d="${champ}"/>${pts}<line class="hover" x1="0" x2="0" y1="${T}" y2="${H - B}" visibility="hidden"/></svg>`;
  const svg = box.querySelector("svg")!;
  const hover = svg.querySelector<SVGLineElement>(".hover")!;
  const last = history[history.length - 1];
  const describe = (h: GenRecord) => `Generation ${h.gen}: ${n(h.eval.avg)} average${h.champion ? ", champion" : ""}`;
  read.textContent = describe(last);
  svg.onpointermove = (e) => {
    const px = e.offsetX;
    let pick = history[0];
    for (const h of history) if (Math.abs(x(h.gen) - px) < Math.abs(x(pick.gen) - px)) pick = h;
    hover.setAttribute("x1", String(x(pick.gen)));
    hover.setAttribute("x2", String(x(pick.gen)));
    hover.setAttribute("visibility", "visible");
    read.textContent = describe(pick);
  };
  svg.onpointerleave = () => {
    hover.setAttribute("visibility", "hidden");
    read.textContent = describe(last);
  };
}

/** Largest tile any test game reached, or 0 if none got to 1024 (the smallest one recorded). */
function bestTile(h: GenRecord): number {
  return Math.max(0, ...Object.entries(h.eval.reach).filter(([, share]) => share > 0).map(([tile]) => Number(tile)));
}

/** Newest generation shown in the tile grid, so it is only rebuilt when one finishes. */
let bestTilesGen = -1;

function renderBestTiles(): void {
  const list = $("best-tiles");
  if (!history.length) {
    list.innerHTML = `<li class="best-empty">No generation has finished yet.</li>`;
    bestTilesGen = -1;
    return;
  }
  const last = history[history.length - 1];
  if (bestTilesGen === last.gen) return;
  bestTilesGen = last.gen;

  const tiles = history.map((h) => ({ gen: h.gen, tile: bestTile(h) }));
  const top = Math.max(...tiles.map((t) => t.tile));
  const first = tiles.find((t) => t.tile === top)!;
  $("best-note").textContent =
    `The biggest tile each generation made in its ${last.eval.games} test games, newest first.` +
    (top ? ` The record is ${n(top)}, first made by generation ${first.gen}.` : "");
  list.innerHTML = tiles
    .reverse()
    .map((t) => `<li><span class="best-tile num" data-e="${t.tile ? Math.log2(t.tile) : 0}">${t.tile ? n(t.tile) : "&lt;1,024"}</span><span class="best-gen num">Gen ${t.gen}</span></li>`)
    .join("");
}

function renderLog(): void {
  const body = $("log-body");
  if (!history.length) {
    body.innerHTML = `<tr><td colspan="8" class="empty">No generation has finished yet.</td></tr>`;
    return;
  }
  body.innerHTML = history
    .slice()
    .reverse()
    .map((h) => {
      const r = h.eval.reach;
      return `<tr${h.champion ? ' class="is-champ"' : ""}>
        <th scope="row" class="num">${h.gen}</th>
        <td class="num">${n(h.eval.avg)}</td>
        <td class="num">${n(h.eval.median)}</td>
        <td class="num">${n(h.eval.max)}</td>
        <td class="num">${pct(r["2048"] ?? 0)}</td>
        <td class="num">${pct(r["8192"] ?? 0)}</td>
        <td class="num">${n(h.totalGames)}</td>
        <td>${h.champion ? '<span class="won">Champion</span>' : '<span class="kept">Kept the previous one</span>'}</td>
      </tr>`;
    })
    .join("");
}

/* ------------------------------------------------------------ player */

const LINE: number[][][] = [0, 1, 2, 3].map((d) =>
  [0, 1, 2, 3].map((l) =>
    [0, 1, 2, 3].map((k) => (d === 0 ? k * 4 + l : d === 1 ? l * 4 + 3 - k : d === 2 ? (3 - k) * 4 + l : l * 4 + k)),
  ),
);
const DIRS = ["Up", "Right", "Down", "Left"];

interface Tile { el: HTMLElement; face: HTMLElement; exp: number; cell: number }

interface StateMsg {
  type: "state";
  board: number[];
  score: number;
  moves: number;
  maxTile: number;
  over: boolean;
  fresh?: boolean;
  before?: number[];
  dir?: number;
  values?: number[];
  depth?: number;
  nodes?: number;
  spawnAt?: number;
}

class Player {
  gen = 0;
  loading = false;
  playing = false;
  private worker: Worker | null = null;
  private tiles: (Tile | null)[] = new Array(16).fill(null);
  private layer: HTMLElement;
  private pending = false;
  private pendingGen = 0;
  private over = false;
  private timer = 0;

  constructor() {
    const board = $("board");
    const cells = document.createElement("div");
    cells.className = "cells";
    cells.innerHTML = '<span class="cell"></span>'.repeat(16);
    this.layer = document.createElement("div");
    this.layer.className = "tiles";
    board.append(cells, this.layer);
    $("think").innerHTML = DIRS.map(
      (d, i) => `<li data-dir="${i}"><span class="t-dir">${d}</span><span class="t-bar"><span></span></span><span class="t-val num">0</span></li>`,
    ).join("");

    $("play-btn").addEventListener("click", () => (this.playing ? this.pause() : this.play()));
    $("new-btn").addEventListener("click", () => this.newGame());
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && this.playing) this.schedule(0);
    });
  }

  private boardState(kind: "loading" | "empty" | "error" | "full", msg = ""): void {
    $("board-state").dataset.state = kind;
    $("board-state").hidden = kind === "full";
    if (msg) $("board-msg").textContent = msg;
    $("play-btn").toggleAttribute("disabled", kind !== "full");
    $("new-btn").toggleAttribute("disabled", kind !== "full");
    $("bench-btn").toggleAttribute("disabled", kind !== "full");
  }

  /** Follow the trainer's champion: load the first one at once, later ones when a game ends. */
  sync(champ: number | null): void {
    if (champ === null) {
      if (!this.gen && !this.loading) this.boardState("empty", "No champion yet. One is set when generation 1 finishes its test games.");
      return;
    }
    if (champ === this.gen || champ === this.pendingGen) return;
    this.pendingGen = champ;
    if (!this.gen) this.load();
    else $("play-sub").textContent = `Generation ${champ} just became champion. It takes over when this game ends.`;
  }

  unreachable(): void {
    if (!this.gen && !this.loading) this.boardState("error", "Can't reach the trainer right now. Trying again shortly.");
  }

  load(): void {
    this.loading = true;
    this.worker?.terminate();
    this.pause();
    const w = new Worker("play-worker.js", { type: "module" });
    this.worker = w;
    this.boardState("loading", "Downloading the champion");
    $("board-meter").style.transform = "scaleX(0)";
    w.onmessage = (e) => this.onMessage(e.data);
    w.onerror = () => this.fail();
    w.postMessage({ type: "load", hint: this.pendingGen });
  }

  private fail(): void {
    this.loading = false;
    this.boardState("error", "Couldn't download the champion. Trying again in 30 seconds.");
    setTimeout(() => this.load(), 30000);
  }

  private onMessage(m: { type: string; [k: string]: unknown }): void {
    if (m.type === "progress") {
      const done = m.done as number;
      const total = m.total as number;
      $("board-msg").textContent = `Downloading the champion, ${done} of ${total} parts`;
      $("board-meter").style.transform = `scaleX(${done / total})`;
    } else if (m.type === "none") {
      this.loading = false;
      this.boardState("empty", "No champion yet. One is set when generation 1 finishes its test games.");
    } else if (m.type === "ready") {
      this.loading = false;
      this.gen = m.gen as number;
      this.pendingGen = Math.max(this.pendingGen, this.gen);
      $("play-sub").textContent = `Generation ${this.gen}, thinking a few spawns ahead before every move.`;
      this.boardState("full");
      this.newGame();
      if (!reduced.matches) this.play();
    } else if (m.type === "state") {
      this.onState(m as unknown as StateMsg);
    } else if (m.type === "error") {
      this.fail();
    }
  }

  newGame(): void {
    this.over = false;
    this.worker?.postMessage({ type: "new", seed: (Math.random() * 2 ** 31) >>> 0 });
  }

  play(): void {
    if (this.over) this.newGame();
    this.playing = true;
    $("play-btn").textContent = "Pause";
    $("play-btn").setAttribute("aria-pressed", "true");
    this.schedule(0);
  }

  pause(): void {
    this.playing = false;
    clearTimeout(this.timer);
    $("play-btn").textContent = "Play";
    $("play-btn").setAttribute("aria-pressed", "false");
  }

  private thinkMs(): number {
    const el = document.querySelector<HTMLInputElement>('input[name="think"]:checked');
    if (!el || el.value === "auto") return autoThinkMs();
    return Number(el.value);
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      if (!this.playing || this.pending || document.hidden || this.over) return;
      this.pending = true;
      this.worker?.postMessage({ type: "step", timeMs: this.thinkMs() });
    }, delay);
  }

  private async onState(s: StateMsg): Promise<void> {
    this.pending = false;
    if (s.fresh || !s.before || s.dir === undefined || s.dir < 0) this.renderStatic(s.board);
    else await this.animate(s.before, s.dir, s.board, s.spawnAt ?? -1);
    $("g-score").textContent = n(s.score);
    $("g-max").textContent = n(s.maxTile);
    $("g-moves").textContent = n(s.moves);
    if (s.depth !== undefined) $("g-depth").innerHTML = `${s.depth}<span class="u"> ${s.depth === 1 ? "move" : "moves"}</span>`;
    if (s.values) this.renderThink(s.values, s.dir ?? -1);
    else if (s.fresh) this.renderThink([NaN, NaN, NaN, NaN], -1);
    this.over = s.over;
    if (s.over) {
      $("play-sub").textContent = `Game over at ${n(s.score)} with a ${n(s.maxTile)} tile.`;
      if (this.pendingGen > this.gen) {
        this.load();
        return;
      }
      if (this.playing) this.timer = window.setTimeout(() => this.playing && this.newGame(), 4000);
      return;
    }
    if (this.playing) this.schedule(reduced.matches ? 60 : 20);
  }

  private renderThink(values: number[], dir: number): void {
    const legal = values.filter((v) => !Number.isNaN(v));
    const hi = legal.length ? Math.max(...legal) : 1;
    const lo = legal.length ? Math.min(0, ...legal) : 0;
    document.querySelectorAll<HTMLElement>("#think li").forEach((li, i) => {
      const v = values[i];
      const ok = !Number.isNaN(v);
      li.classList.toggle("is-pick", i === dir);
      li.classList.toggle("is-blocked", !ok && legal.length > 0);
      (li.querySelector(".t-bar span") as HTMLElement).style.transform = `scaleX(${ok && hi > lo ? (v - lo) / (hi - lo) : 0})`;
      li.querySelector(".t-val")!.textContent = ok ? n(v) : legal.length ? "Blocked" : "0";
    });
  }

  private makeTile(exp: number, cell: number, cls = ""): Tile {
    const el = document.createElement("div");
    el.className = "tile";
    const face = document.createElement("span");
    face.className = `face ${cls}`.trim();
    el.append(face);
    const t: Tile = { el, face, exp, cell };
    this.setExp(t, exp);
    this.place(t, cell);
    this.layer.append(el);
    return t;
  }

  private setExp(t: Tile, exp: number): void {
    t.exp = exp;
    const v = String(2 ** exp);
    t.face.dataset.e = String(Math.min(exp, 17));
    t.face.dataset.d = String(v.length);
    t.face.textContent = v;
  }

  private place(t: Tile, cell: number): void {
    t.cell = cell;
    t.el.style.setProperty("--x", String(cell & 3));
    t.el.style.setProperty("--y", String(cell >> 2));
  }

  private renderStatic(board: number[]): void {
    this.layer.replaceChildren();
    this.tiles = board.map((e, i) => (e ? this.makeTile(e, i) : null));
    $("board").setAttribute("aria-label", this.describe(board));
  }

  private describe(board: number[]): string {
    const rows = [0, 1, 2, 3].map((r) => board.slice(r * 4, r * 4 + 4).map((e) => (e ? 2 ** e : "empty")).join(", "));
    return `Game board, rows from top: ${rows.join("; ")}`;
  }

  private async animate(before: number[], dir: number, final: number[], spawnAt: number): Promise<void> {
    if (reduced.matches || !before.every((e, i) => (this.tiles[i]?.exp ?? 0) === e)) {
      this.renderStatic(final);
      return;
    }
    const next: (Tile | null)[] = new Array(16).fill(null);
    const dying: Tile[] = [];
    const merged: Tile[] = [];
    for (let l = 0; l < 4; l++) {
      let w = 0;
      let last: Tile | null = null;
      let lastMerged = false;
      for (let k = 0; k < 4; k++) {
        const t = this.tiles[LINE[dir][l][k]];
        if (!t) continue;
        if (last && !lastMerged && last.exp === t.exp) {
          this.place(t, last.cell);
          dying.push(t);
          last.exp++;
          merged.push(last);
          lastMerged = true;
        } else {
          const dest = LINE[dir][l][w++];
          this.place(t, dest);
          next[dest] = t;
          last = t;
          lastMerged = false;
        }
      }
    }
    await new Promise((r) => setTimeout(r, SLIDE_MS));
    for (const t of dying) t.el.remove();
    for (const t of merged) {
      this.setExp(t, t.exp);
      t.face.classList.remove("bump");
      void t.face.offsetWidth;
      t.face.classList.add("bump");
    }
    if (spawnAt >= 0 && final[spawnAt]) next[spawnAt] = this.makeTile(final[spawnAt], spawnAt, "pop");
    this.tiles = next;
    if (!final.every((e, i) => (next[i]?.exp ?? 0) === e)) this.renderStatic(final);
    else $("board").setAttribute("aria-label", this.describe(final));
  }
}

const player = new Player();

/* --------------------------------------------------------- benchmark */

let benchWorker: Worker | null = null;

function benchSummary(results: { score: number; tile: number }[], total: number, think: string): string {
  const k = results.length;
  const scores = results.map((r) => r.score).sort((a, b) => a - b);
  const avg = scores.reduce((a, b) => a + b, 0) / k;
  const median = k % 2 ? scores[(k - 1) / 2] : (scores[k / 2 - 1] + scores[k / 2]) / 2;
  const reach = [2048, 4096, 8192, 16384, 32768]
    .map((t) => [t, results.filter((r) => r.tile >= t).length / k] as const)
    .filter(([t, f]) => f > 0 || t <= 4096)
    .map(([t, f]) => `${n(t)} in ${pct(f)}`)
    .join(", ");
  const head = k < total ? `${k} of ${total} games so far` : `${k} games`;
  return `${head} at ${think}: average ${n(avg)}, median ${n(median)}, best ${n(scores[k - 1])}. Reached ${reach}.`;
}

$("bench-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const btn = $<HTMLButtonElement>("bench-btn");
  const out = $("bench-out");
  if (benchWorker) {
    benchWorker.terminate();
    benchWorker = null;
    btn.textContent = "Run benchmark";
    btn.removeAttribute("aria-busy");
    out.textContent = out.textContent ? `${out.textContent} Stopped.` : "";
    return;
  }
  const games = Number($<HTMLSelectElement>("b-games").value);
  const thinkSel = $<HTMLSelectElement>("b-think");
  const timeMs = Number(thinkSel.value);
  const think = timeMs ? `${timeMs} ms a move` : "no lookahead";
  const w = new Worker("play-worker.js", { type: "module" });
  benchWorker = w;
  btn.textContent = "Stop";
  btn.setAttribute("aria-busy", "true");
  out.textContent = "Loading the champion";
  const finish = (text: string) => {
    out.textContent = text;
    w.terminate();
    if (benchWorker === w) benchWorker = null;
    btn.textContent = "Run benchmark";
    btn.removeAttribute("aria-busy");
  };
  w.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === "ready") {
      out.textContent = `Playing game 1 of ${games}`;
      w.postMessage({ type: "bench", games, timeMs, seed: (Math.random() * 2 ** 31) >>> 0 });
    } else if (m.type === "bench") {
      const text = benchSummary(m.results, games, think);
      if (m.done >= games) finish(text);
      else out.textContent = text;
    } else if (m.type === "none") finish("There is no champion to test yet.");
    else if (m.type === "error") finish(`The benchmark stopped: ${m.message}`);
  };
  w.postMessage({ type: "load", hint: status?.champion?.gen ?? Date.now() });
});

/* -------------------------------------------------------------- boot */

let pollTimer = 0;
function loop(): void {
  clearTimeout(pollTimer);
  if (document.hidden) return;
  void poll().finally(() => {
    pollTimer = window.setTimeout(loop, statusFailures ? 30000 : 20000);
  });
}
document.addEventListener("visibilitychange", () => !document.hidden && loop());
let chartW = 0;
new ResizeObserver(() => {
  const w = $("chart").clientWidth;
  if (w !== chartW && history.length) renderChart();
  chartW = w;
}).observe($("chart"));
loop();
