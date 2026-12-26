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
npm test             # engine and learner tests; on 64-bit Arm Linux also those of native/ and official/
npm run bench -- --net n5x8 --seconds 120   # local learning curve
npm run dev          # local trainer and dashboard on http://localhost:8787
npm run deploy       # build the dashboard and deploy the trainer Worker
npm run deploy:pages # publish the dashboard at https://2048bot.pages.dev (pages/ forwards /api/* to the Worker)
node scripts/status.mjs                      # live trainer summary
npm run build:viewer # desktop progress window: viewer\bin\2048 Trainer.exe
```

## The big network

`native/` trains a much stronger network on a small computer, in the background, for as long as it is left running. It is written in C for 64-bit Arm (Linux and gcc) and was made for a Raspberry Pi 5, where three processor cores make about 430,000 moves a second.

```
cd native
gcc -O3 -mcpu=native -fno-strict-aliasing -o train train.c -lpthread -lm
gcc -O3 -mcpu=native -fno-strict-aliasing -o play play.c -lpthread -lm
./train --dir DIR --status FILE --threads 3   # train; the options are at the top of train.c
./play DIR/best.net --games 1000 --look 1     # see how far it gets when it looks ahead
```

- **The network** has 8 patterns of six cells and 5 of four, with tables of their own for each stage of the game: from the start, and once there is a 4096, an 8192, a 16384 and a 32768. A weight that is new in one stage starts as the same weight in the stage before, so no stage starts from nothing. That is 348 million weights, in up to 2.8 GB of memory.
- **Learning** starts from nothing. Every weight has a learning rate of its own, which falls once its errors cancel out (temporal coherence learning). The stages, the small patterns and the learning rates follow [Jaśkowski's paper on 2048](https://arxiv.org/abs/1604.05085).
- **Rounds.** After every 250 million practice moves (`--round`) it plays the same 2,000 test games, without looking ahead. The first 128 are the site's own.
- **How far it gets.** After 850 million practice moves, about 35 minutes, it averaged 227,737 points on 1,000 new games without looking ahead, with a 16384 in 55% of them. Looking one tile ahead, it averaged 295,560 with a 16384 in 81% of 120 games. It was still improving quickly.
- **Saving.** Training stays in memory. Every 2 hours (`--save-hours`) and when it is stopped (SIGTERM), everything it has learned goes to `DIR/latest.net`, and a restart carries on from there. `best.net` is the best of the networks it has saved. A power cut in the middle of a save does no harm, and if a file is ever damaged, it notices and uses the other one.
- **Heat.** It pauses at 70 C (`--max-temp`) and carries on 8 degrees lower.
- **Watching and controlling it.** The folder of `--status` also gets `history.json`, every test so far. An empty file named `pause` there makes it wait, with everything kept in memory, until the file is removed. One named `save` makes it save now.

### Playing the original up to a 65536

`official/play.ts` plays [Gabriele Cirulli's original 2048](https://github.com/gabrielecirulli/2048), its own files and unchanged, in Firefox. It goes on, game after game, until one of them has made a 65536.

```
git clone https://github.com/gabrielecirulli/2048 GAME
gcc -O3 -mcpu=native -fno-strict-aliasing -o native/bot native/bot.c -lpthread -lm
node official/play.ts GAME --bot native/bot --net DIR/best.net --keep GAMES   # the options are at the top of play.ts
node official/proof.ts GAMES/65536-...                                        # check a kept game again
native/bot DIR/best.net --games 300                                           # how far it gets, on its own copy of the game
```

- **Nothing about the game is different.** Every game starts from an empty board, every move is a key press that the page can't tell from a real one, and there is no undo. The game picks the new tiles itself. After each move the player reads the state that the game saves in the browser anyway.
- **The proof.** A game that made it is kept with all its moves, the state the game saved, a picture and the browser's storage. `proof.ts` goes through it from the first tile to the last: every board has to be the one before it, after that key, plus exactly one new 2 or 4, and the score has to be the game's own.
- **The player** (`native/bot.c`) looks one tile ahead with the network. From a 16384 on, the network gets to see the board with its largest tiles halved, down to the first gap: 32768 16384 2048 becomes 8192 4096 2048. Nothing about which tiles can be merged changes, and it has practised those boards far more often.
- **Endgame tables** (`native/endgame.h`) take over once the five or six largest tiles are in place. They hold the exact chance of making the next one without moving those: 667 million boards in 3 GB, worked out in under 3 minutes at every start.
- **Its own copy of the game** is only there to think ahead and to practise. The tests play the original's code and compare every move.

The site doesn't use any of this yet. An earlier plan for that is in `docs/superpowers/specs/2026-12-14-big-network-design.md`.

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
