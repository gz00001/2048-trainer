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

`native/` trains a much stronger network on a small computer, in the background, for as long as it is left running. It is written in C for 64-bit Arm (Linux and gcc) and was made for a Raspberry Pi 5 with 8 GB of memory.

```
cd native
gcc -O3 -mcpu=native -fno-strict-aliasing -o train train.c -lpthread -lm
gcc -O3 -mcpu=native -fno-strict-aliasing -o bot bot.c -lpthread -lm
./train --dir DIR --status FILE --threads 4          # train; the options are at the top of train.c
./bot DIR/best.net --games 1000                      # see how far it gets when it looks ahead; the options are at the top of bot.c
./bot DIR/best.net --games 2000 --seed 0 --tables 0  # the same in the trainer's own test games, without endgame tables
```

It is one network in one file, trained by one program. Until 26 December 2026 the last part was a network of its own, with a file and a trainer of its own.

- **The general part** plays every board up to an 8192, and most of those after it. It says how many points are still to come. It has 8 patterns of six cells and 5 of four, with tables of their own for each stage of the game: from the start, and once there is a 4096 and an 8192. A weight that is new in one stage starts as the same weight in the stage before, so no stage starts from nothing. That is 123 million weights. In play it gets to see boards from a 16384 on with their largest tiles halved, down to the first gap: 32768 16384 2048 becomes 8192 4096 2048. Nothing about which tiles can be merged changes, and it has practised those boards far more often. In practice it sees the real tiles, and so play misjudges a few moves: one that makes a 16384 looks 79,000 points better than making it one move later. Halving in practice as well was meant to fix that. It was tried in three ways on 28 December 2026, and each time the average of the whole games fell, from 380,000 to 350,000, 319,000 and 107,000.
- **Practice for the general part ends at the first 16384.** Play halves the tiles of such boards, so what practice learned from them was never looked up. What a board with a new 16384 is worth is frozen: the weights that it had learned for those boards until 28 December 2026, 91 million of them in 2 bytes each. That way nothing changed for the boards before it, and all of this practice goes to them. A network that starts from nothing has no frozen weights, and counts a 16384 as an 8192 there.
- **The last part** (`native/chain.h`) is for the last stretches to a 16384, to a 32768 and to a 65536. It doesn't count points. It says how likely it is to get from this board to that tile. On the way to a 32768 it plays from the first 16384 on, and on the way to a 65536 from the first 32768 on. On the way to a 16384 it plays once there are four large tiles, each half the one before. It looks at the same patterns, with tables of their own for each number of large tiles that are there. That is another 758 million weights. While they learn they take 5 bytes each instead of the 8 that the general part needs, about half for the weight and half for its learning rate (`road_cell_t`). Both are rounded up or down by chance, so that small steps still count. The weights are kept as roots, because nearly all of them are below 0.125 and need finer steps than the few large ones. Equal steps were tried first: they moved the weights about more than learning did, and pushed the larger ones up a little all the time.
- **Starting that stretch earlier.** Until 28 December 2026 the stretch to a 32768 needed four large tiles too: a 16384, an 8192, a 4096 and a 2048. Of 751 games with a 16384 that looked one tile ahead, 378 ended before the 32768, and 135 of those before all four were there. Without looking ahead, over 3,000 games each, a 32768 came in 15% of the games when that stretch began with six large tiles, in 21% with five and in 32% with four. So it now begins with the first. The three new parts get four times the practice of the others (`EARLY_SHARE`), and a strength of their own at first (`--early-steps`). At full strength they learned quickly, but after about five hours they no longer got better: every few hours one of them fell back, and the ones before it followed. In the worst case the first step went from 83% to 57% and needed an hour and a half to recover. So from round 500 on they learned as gently as the rest.
- **Steps that stay as they are.** A tenth of full strength was still too much for those three. On 1 January 2027, within a dozen rounds, the second one fell from 89% to 55%, and whole games with a 32768 from 35% to 14%. Practising alone from the good network, for 15 million moves, it went from 88.2% to 88.3% at a tenth of full strength, and to 86.8% at full strength (10,000 games each). At no strength did it get clearly better, even in much longer runs. The likely reason is that the second and third step take about 1,800 and 900 moves, so nearly all good moves are almost equally good, and learning blurs the small difference. What made it fall that far isn't known. So `--older-steps` sets the strength of these three, and at 0 they stay as they are. They only bring boards to the next steps, and most of their practice goes to the others.
- **The same for the 65536.** Its stretch still needed four large tiles until 29 December 2026. Only 6 to 8% of the practice games with a new 32768 got that far, against more than 80% on the way to a 32768. So it starts with the first tile now too. The strength of `--early-steps` is for these three new parts.
- **A new part watches first.** The first try at those three parts failed. Each started out as a copy of the general part, which got one tile further in 3 of 100 games there, and within the hour hardly any game did (10 of 11,115, and 13 of 18,955). The stretch that played those boards before was far better. So a new part now learns from games that the others play, then from its own as well, and it only takes over once its games end at least as well as theirs. The first of the three took half an hour of that.
- **The boards matter.** The first three parts of the stretch to a 32768 got more kinds of boards to practise on that day, and an hour later a game with a 16384 made a 32768 in 32% of cases instead of 41% (2,500 games each, without looking ahead). The good network with only those three parts swapped in was at 32% too. So they have their old boards back. They got worse with those too later on (see above), so the boards may not have been the cause.
- **Each stretch also helps on the way to larger tiles.** With 32768 4096 2048 1024 on the board, the next thing to make is an 8192, which is the same job as with 16384 4096 2048 1024. So when its own stretch can't help yet, a board is shown to a shorter one with the tiles above the first gap halved. From 1,000 boards with a new 32768, without looking ahead, the general part made another 16384 in about 5%. With the stretch to a 32768 helping, it was about 25%.
- **Learning** starts from nothing. Every weight has a learning rate of its own, which falls once its errors cancel out (temporal coherence learning). The stages, the small patterns and the learning rates follow [Jaśkowski's paper on 2048](https://arxiv.org/abs/1604.05085).
- **Practice** is whole games for the general part, and about half of all moves (`--late`) are for the last part (`native/late.h`). It practises in pieces: from a board where one more large tile is in place to the next one. The boards come from its own games, also from those with larger tiles where a shorter stretch helps. The last piece starts to learn first, and each one before it a few million moves later (`--head-start`). Every piece starts by itself, once there are enough boards for it, and with what the general part knows by then. Close to the goal it learns from exact endgame tables (`--tables`, 0.75 GB).
- **Rounds.** After every 250 million practice moves (`--round`) it plays the same 2,000 whole games as a test, with the whole network and without looking ahead. The first 128 are the site's own. Before it saves, it also plays 400 games looking one tile ahead, with the endgame tables, as the player does (`--look-games`).
- **Gentler before a save.** At full strength it keeps overshooting, so one round can be a few percent worse than the one before. In the last three rounds before each save it learns at a tenth of its strength or less, which evens that out. `--settle 0` turns that off. It also stays off when a round takes more than a sixth of the time between two saves. Back at full strength it loses all of that again: over 19 saves the gentle rounds won about 20,000 points each time, and about 3,000 of them were left a round later. So once full strength brings nothing new, `--steps 378:0.1,1850:0.03` keeps it at a tenth from round 378 on, and at 3% from round 1850.
- **How far it gets.** This is from the general part alone, before there was a last part. After 850 million practice moves, about 35 minutes, it averaged 227,737 points on 1,000 new games without looking ahead, with a 16384 in 55% of them. Looking one tile ahead, it averaged 295,560 with a 16384 in 81% of 120 games. It was still improving quickly. The network as it is now hasn't been measured yet.
- **Memory.** Up to 0.9 GB for the general part, 0.2 GB for its frozen weights, 3.7 GB for the last part once all of it has started, and the endgame tables: at most 5.6 GB. That is worked out, not measured.
- **Saving.** Training stays in memory. Every 2 hours (`--save-hours`) and when it is stopped (SIGTERM), everything it has learned goes to `DIR/latest.net`, and a restart carries on from there. `best.net` is the newest network that wasn't clearly worse than the last few before it in the games that look ahead. The best score so far would be the wrong rule: with this many tests it is mostly luck, and one lucky test kept every later network out for 100 rounds. Each of the two files is the whole network. One is about 1.7 GB, and will grow to perhaps 2.5 GB as the part for a 65536 learns. Files from before there was a last part still load, but an older trainer can't read a new file. A power cut in the middle of a save does no harm, and if a file is ever damaged, it notices and uses the other one.
- **Heat.** It pauses at 70 C (`--max-temp`) and carries on 8 degrees lower.
- **Watching and controlling it.** The folder of `--status` also gets `history.json`, every test so far. An empty file named `pause` there makes it wait, with everything kept in memory, until the file is removed. One named `save` makes it save now.

### Playing the original for a 65536, and on to 131072

`official/play.ts` plays [Gabriele Cirulli's original 2048](https://github.com/gabrielecirulli/2048), its own files and unchanged, in Firefox. It goes on, game after game, until one of them has made a 131072, the largest tile the board can hold. A game that makes a 65536 on the way is kept at that point and played on.

```
git clone https://github.com/gabrielecirulli/2048 GAME
gcc -O3 -mcpu=native -fno-strict-aliasing -o native/bot native/bot.c -lpthread -lm
node official/play.ts GAME --bot native/bot --net DIR/best.net --keep GAMES   # the options are at the top of play.ts
node official/proof.ts GAMES/65536-...                                        # check a kept game again
node official/video.ts GAME GAMES/65536-...                                   # make a 4K video of it (needs ffmpeg)
native/bot DIR/best.net --games 300                                           # how far it gets, on its own copy of the game
```

- **Nothing about the game is different.** Every game starts from an empty board, every move is a key press that the page can't tell from a real one, and there is no undo. The game picks the new tiles itself. After each move the player reads the state that the game saves in the browser anyway.
- **The proof.** A game that made it is kept with its moves, the state the game saved and a picture, and at the end with the browser's storage. `proof.ts` goes through it from the first tile to the last: every board has to be the one before it, after that key, plus exactly one new 2 or 4, and the score has to be the game's own.
- **The video.** `video.ts` turns a kept game into a video in 4K (3840 x 2160) with 60 pictures a second. It shows every move, 10 a second, with the tiles sliding to where they go (`--speed` changes that). The game itself was played 300 moves a second and more, far too fast to see. A 65536 takes about 50 minutes to watch, a 131072 about 1 hour 40. It isn't filmed during the game, because the windows are hidden and hardly drawn. Afterwards the original's own page draws every tile, every digit and the empty board once, and the pictures are put together from those. Five boards of every game are compared with what the page draws itself, and there is no video if one is off. A 131072 takes a Pi 5 about a day beside the trainers, 0.8 GB of memory and about 1 GB of disk. New and merged tiles are simply there, without the little pop of the original, and the digits of the scores are all equally wide, so that they stand still.
- **The player** (`native/bot.c`) looks one tile ahead with the network. On the last stretches the last part of the network chooses the move, and the general part everywhere else. `--look 2 --road-look 2` looks two tiles ahead, which is a fifteenth of the speed but much stronger: from a fresh 16384 an earlier network made a 32768 in 52.5% of 318 games instead of 42.4% of 933. On the last stretches it can look further still if it leaves out what hardly matters: `--unlikely 0.005` looks no further from a board that is as unlikely as that, and `--poor 0.3` drops moves with less than 0.3 of the best one's odds. With both, and the network from round 513, four tiles ahead made it in 74.1% of 166 games and five in 75.3% of 154, against 63.0% of 189 with two (give or take 3.5 points each). Four takes 7 times as long as two, and five 11 times. So the real games (`official/play.ts`) are played with `--look 2 --road-look 4 --unlikely 0.005 --poor 0.3`.
- **A 65536** can only merge with another one, so until then it is a wall: it stays where it is and the other 15 cells are played as usual.
- **Endgame tables** (`native/endgame.h`) take over once the five or six largest tiles are in place, and for the very last step to 131072, seven. They hold the exact chance of joining another tile with the smallest of them, which is the last of the six: 789 million boards in 3.6 GB. A move may shift a large tile if the next one puts it back, which is often the only way out. Making that other tile isn't enough. It has to get beside the first one, and tables that counted it anywhere on the board made the last step to a 32768 fail more often than without them. They take about a quarter of an hour to work out, and `--keep-tables FILE` keeps them. After a restart they are used right from that file, so when another program needs the memory, some of them can go and be read again. They matter more than anything else here: with 1,000 points to go to a 32768, the network alone makes it in 7.5% of 1,500 games, and with them it is 56.5%.
- **The network and the tables together.** The tables are only any use if the large tiles are lined up for them, and that is what the last part of the network learns. Where both know a board, the tables choose the move if their chance is more than 0.7 of what the network hopes for.
- **Its own copy of the game** is for thinking ahead and for measuring. The tests play the original's code and compare every move.

**How far it gets** (its own copy, the network from round 90, when it only had the general part):

| From | Next | Made it |
|---|---|---|
| an empty board | 32768 | 43% of 600 games |
| an empty board | 65536 | 1 of 600 |
| a 32768 in the corner | 65536 | 0.27% of 3,000 |
| a 65536 in the corner | a 32768 beside it | 0.43% of 3,000 |
| 65536 and 32768 | a 16384 beside them | 1.2% of 2,000 |
| 65536 and 32768 | a 16384 and an 8192 | 1 of 2,000 |

Every big tile that has to stay put takes a cell away from building the next, and a 131072 needs all 16 of them, with a 4 coming at the very end. Multiplied out, that is about one game in ten billion for this player. No game anywhere is known to have made one without undo.

### On a web page

`space/` puts the bot on a web page that needs no server, for a [Hugging Face Space](https://huggingface.co/spaces/gz00001/2048). The original game runs with its own scripts and styles, the bot plays it in a worker beside the page, and the visitor can take over at any time.

- **The network** is the one the Pi trained, made small. A page doesn't need what the weights use to learn, nor the general part's tables above an 8192, since larger tiles are halved anyway, and it can round the weights. `space/pack.ts` reads the trainer's one file and writes all the parts the page needs: three for the general part, and one each for the last stretches that the file knows. Each comes in pieces of less than 10 MB, and `network.json` says how many there are. The first part is enough to start, the rest is loaded after it.
- **The last stretches** matter more than anything else. With the one to a 32768, added on 26 December 2026, it made a 32768 from a fresh 16384 in 38% of 150 games instead of 3% of 400. The one to a 65536 is only downloaded once there is a 32768.
- **The endgame table** for the last 512 before a 32768 is worked out in the browser, beside the game: 69 million boards in 330 MB. That takes a few minutes and starts with the first 2048. It adds a little, so phones and computers with little memory do without it.
- **How strong it is:** with the network after round 273 (27 December 2026), the page's own code averaged 484,000 points over 600 games. It made a 16384 in 92% of them, a 32768 in 44%, and a 16384 beside the 32768 in 19%, but no 65536 yet. With the network after round 119, played with the same random numbers, it was 475,000, 94%, 43% and 15%, so over whole games the two are about as strong. That is with the endgame table, as on a computer. The trainer's own test had gone up by 12% between the two. It doesn't look ahead, and looking one tile ahead already avoids most of the mistakes that the practice in between got rid of. The network is 145 MB in small, and most games need 99 MB of it.

```
node --experimental-strip-types space/pack.ts DIR/best.net SMALL    # the whole network, small enough for a page
node space/make-page.mjs GAME SMALL PAGE                            # the original with the bot added: any web server will do
```

PAGE is then everything the Space holds. A better network gets there by hand: run both again and upload PAGE. (Hugging Face can also build a page itself, but only for accounts with credits.)

The site at the top doesn't use any of this yet. An earlier plan for that is in `docs/superpowers/specs/2026-12-14-big-network-design.md`.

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
