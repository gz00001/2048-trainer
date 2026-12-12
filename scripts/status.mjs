// Prints a short summary of the live trainer: node scripts/status.mjs [url]
const base = process.argv[2] ?? "https://2048-trainer.smellslikesunshine.workers.dev";
const j = await (await fetch(`${base}/api/status?t=${Date.now()}`)).json();
console.log(JSON.stringify({
  mode: j.mode,
  run: j.run && { gen: j.run.gen, phase: j.run.phase, progress: j.run.progress, totals: j.run.totals },
  champion: j.champion && { gen: j.champion.gen, avg: Math.round(j.champion.eval.avg) },
  speed: j.speed,
  used: j.budget.used,
  intervalMs: j.budget.intervalMs,
  events: j.events.map((e) => e.msg),
}, null, 1));
