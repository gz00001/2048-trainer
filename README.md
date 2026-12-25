# 2048 Trainer

A 2048 bot that teaches itself on a Cloudflare Durable Object, one generation at a time, and never uses more than 80% of the daily allowance.

Live: https://2048bot.pages.dev

## How it works

- **The player** is an n-tuple network: 8 five-cell patterns, each looked up under all 8 rotations and reflections of the board (33.5 MB of weights).
- **Training** is afterstate TD(0) learning. The bot plays practice games against itself and updates the weights backward over each finished game.
- **Generations.** Each generation trains for at least 500,000 moves. Then it plays the same 128 test games every generation plays, with no lookahead. It becomes champion only if its average beats the current champion's. After 4 generations without a new champion, the learning rate halves.
- **The budget.** The trainer wakes on an alarm roughly every second and does a few milliseconds of work each time. It spaces the alarms so the day's requests, compute time and storage writes stay under 80% of the plan's limits. Once a limit is reached, it saves and sleeps until midnight UTC.
- **The dashboard** downloads the champion's weights into your browser. There it plays with expectimax search, which looks a few tile spawns ahead and plays much stronger than the test games show.

## Commands

```
npm install
npm test             # engine and learner tests
npm run bench -- --net n5x8 --seconds 120   # local learning curve
npm run dev          # local trainer and dashboard on http://localhost:8787
npm run deploy       # build the dashboard and deploy the trainer Worker
npm run deploy:pages # publish the dashboard at https://2048bot.pages.dev (pages/ forwards /api/* to the Worker)
node scripts/status.mjs                      # live trainer summary
npm run build:viewer # desktop progress window: viewer\bin\2048 Trainer.exe
```

## The big network

`npm run train:big -- --dir DIR --status FILE` trains a bigger network on a small computer, such as a Raspberry Pi 5. Add `--threads 2` to use two processor cores (on a Pi 5, two train 1.97 times and three 2.86 times as fast as one). It needs about 2 GB of memory and Node 22.15 or newer.

- **The network** (`n6x8s2`) is the site's network with one more cell on every pattern: 1.07 GB of weights, far more than a Worker can hold. It starts as an exact copy of the site champion's play.
- **Rounds** work like the trainer's, with 2,000 test games instead of 128. The gains left are small, and 128 games can't tell them from luck.
- **Saving.** Training stays in memory. The best network goes to `DIR` once a day and when the program is stopped (SIGTERM), only if it is new, and holds only what changed since the start. A restart carries on from it.
- **Heat.** It pauses at 70 C (`--max-temp`) and carries on 8 degrees lower.
- **Watching and controlling it.** The folder of `--status` also gets `history.json`, every test so far. An empty file named `pause` there makes it wait, with everything kept in memory, until the file is removed. One named `save` makes it save the best network now.

The site doesn't use it yet. The plan for that is in `docs/superpowers/specs/2026-12-14-big-network-design.md`.

## Desktop viewer

`viewer/Viewer.cs` is a small Windows app that polls the live trainer every 20 seconds
(and stops while minimized). It shows the generation in progress, the champion, the test
score chart, tile reach rates, today's budget and the trainer log. It builds with the C#
compiler that ships with Windows, so there's no SDK to install. Pass a URL as the first argument to
watch another deploy, or `--snapshot out.png [width height]` to render one frame to a file.

The exe is unsigned. With Smart App Control on, Windows blocks unsigned programs it has
no reputation for, and every rebuild counts as a new program.

## Settings

Variables, set in `wrangler.jsonc` or with `wrangler deploy --var NAME:value`:

- `PLAN`: `free` (default) or `paid`. On the paid plan, each day gets 80% of a thirtieth of the monthly allowance, and each alarm runs up to 4 seconds.
- `BUDGET_FRACTION`: the share of the allowance the trainer may use, 0.8 by default.
- `UNITS`: work units per alarm. On the free plan it defaults to 2,400, about 3 ms of CPU, which leaves room under the 10 ms limit.

Optional secrets, set with `wrangler secret put <NAME>`:

- `ADMIN_TOKEN`: turns on `POST /api/admin/{pause,resume,budget,reset,save}` with `Authorization: Bearer <token>`. Without it, every admin route returns 401.
- `CF_API_TOKEN` and `CF_ACCOUNT_ID`: let the trainer count your other Workers and Durable Objects against the same 80%. Without them it counts only its own usage. The token needs Account Analytics read access.
