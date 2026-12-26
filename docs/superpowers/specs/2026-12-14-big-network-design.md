# Big network: RAM selector, browser training and a "Strong bot" on the site

Date: 2026-12-14. Approved by the owner in conversation (option 2).

**Changed 2026-12-24:** the big network is trained by `scripts/train-big.ts` on
the owner's Raspberry Pi instead of on the admin page, and tested on 2,000
games. The network and its exact start are built as described below. The admin
page, storage and site parts are not built.

**Changed 2026-12-25:** `scripts/train-big.ts` levelled off after 7 billion
moves and is replaced by `native/`, a trainer in C with another network (more
stages, extra small patterns) that starts from nothing. It is not a copy of the
small champion, and a delta from the small champion can't store it. If the site
gets a "Strong bot", the network and storage parts below need a new design.

## Why

The live network (n5x8s2: 8 five-cell patterns, 2 stages, 67 MB) has levelled
off. Gen 53, trained locally with small learning rates, gained about 3.7%, and
further local training stopped gaining. The next real step up is a bigger
network (six-cell patterns). The Cloudflare trainer cannot hold one (128 MB
Durable Object), so the big network is trained only on the admin page, on the
owner's computer, and offered to visitors as an opt-in "Strong bot".

## Goals

- Admin page: a selector "How much memory does this computer have?" (8, 16,
  32, 64 GB). It decides which network to train and how many models fit, and
  shows that before training starts.
- With enough memory, train a big network that starts as an exact copy of the
  current small champion's play, so it never starts behind.
- When the owner stops training: test on the same 128 fixed test games; keep
  it only if it beats both the last big champion and the current small
  champion; then upload it to separate storage.
- Site: a "Strong bot" switch next to the lookahead options. Off by default.
  When on, the visitor's browser downloads the big champion and plays with it.

## Non-goals

- The Cloudflare trainer does not train or test the big network. It keeps
  training the small one exactly as now.
- No change to the small network's upload, gating, ranking or champion.
- No GPU training of the big network (it exceeds typical WebGPU buffer limits).
  With a big network selected, the device toggle is CPU only.

## Anti-goals (a failure even if it works)

- Visitors who do not turn on Strong bot download anything extra or get a
  slower page.
- A visitor's phone or small laptop crashes or freezes because the big network
  loaded without warning.
- Strong bot downloads eat the daily free-plan allowance the trainer relies on
  (the 80% budget).
- A big network that plays worse than the small champion gets offered.

## Constraints

- Free Cloudflare plan. R2 needs a payment method, so storage is a new
  SQLite-backed Durable Object class (its own object, separate from Trainer).
  Free plan SQLite storage is 5 GB per account, shared with the trainer.
  Rows top out at 2 MB.
- Browsers cannot report more than 8 GB (navigator.deviceMemory), hence the
  selector. Large SharedArrayBuffers (over 1 GB) must be checked in Chrome and
  Safari before relying on them.
- No em dashes or AI-sounding text in any app copy.

## Approaches considered

1. Big network replaces the site's bot. Biggest gain, but every visitor
   downloads hundreds of MB. Rejected.
2. **Big network as an opt-in "Strong bot"; the small one stays the default.
   Chosen.**
3. Big network on the admin page only. No site benefit. Rejected.

Storage: R2 was the first pick, replaced by a Durable Object because enabling
R2 needs a payment method on the account.

## Design

### Network

- New spec `n6x8s2`: 8 six-cell patterns, each one of n5x8s2's five-cell
  patterns plus one adjacent cell; same 2 stages (second set from tile 4096).
  16 values per cell: 16^6 x 8 x 2 = 268M floats = 1.07 GB as Float32.
- Exact start: for every six-cell entry, copy the weight of the five-cell entry
  it extends (drop the extra cell). The board value is then identical to the
  small champion's for every board. Fill stays 0.
- Same learner and learning rate formula (alpha / F, F = 64 per stage). Start
  with alpha 0.005, the best rate in the 2026-12-14 local tests.

### Admin page

- Selector with 8, 16, 32 and 64 GB, remembered in localStorage. Default empty
  ("Choose"), with no guess.
- Memory budget is half the selection. Big network if one copy fits the budget
  (16 GB and up), otherwise the small network as now. Number of models is
  limited by the budget. The panel line says what was picked, for example
  "Big network, 1.1 GB each, 2 models" or "Small network, 4 models".
- If allocating the big network fails, fall back to the small network and say
  so.
- Starting point: the big champion if one exists, otherwise the small champion
  expanded as above. (Builder's call, made in the design review.)
- On stop with the big network: test every model on the 128 test games in the
  browser, as today. Keep the best only if its average beats the larger of
  (last big champion's test average, small champion's test average). Then
  upload. The server trusts the admin's reported score, because it cannot
  load the network to check; the upload is admin-token protected.

### Storage and API (new Durable Object class `BigStore`)

- Holds one big champion and at most one upload in progress.
- Stored as a delta from the expanded small champion it started from: record
  the base small generation, and store each chunk as (big weights minus
  expanded base), using the existing run-length codec (unvisited entries stay
  0, so it compresses well). The base small generation's weights must stay
  available: keep a copy of the base's chunks inside BigStore.
- Endpoints, through the existing Pages to Worker binding:
  - `GET /api/big/manifest`: gen, base gen, chunk count, test average, size.
  - `GET /api/big/<gen>/<n>`: one group of chunks. Group chunks so a whole
    download is at most about 100 requests.
  - `POST /api/admin/big/upload/begin|chunk/<n>|commit|abort`: admin token,
    same pattern as the small upload.
- Downloads are cached at the edge and count against the shared daily budget.
  If the budget is near its cap, the manifest says Strong bot is unavailable
  today.

### Site

- A "Strong bot" switch near the lookahead options, off by default and
  remembered. Hidden if no big champion exists yet.
- Turning it on shows the download size and asks once before downloading. On
  phones and on browsers reporting under 8 GB, it warns that the device may not
  have enough memory.
- Weights stay Float32 in the visitor's browser, so the bot plays exactly as
  tested. (Builder's call.)
- The play worker loads the big network the way it loads the small one now
  (first stage first, later stages in the background) and shows progress. If
  loading fails, it goes back to the small bot and says why.
- The champion card shows which bot is playing.

## Left to the builder

- Which adjacent cell extends each five-cell pattern (pick shapes known to work
  well for six-cell networks).
- Chunk group size, the exact budget check, and cache headers.
- The admin page wording within the copy rules.
- Whether the base small weights live inside BigStore or are read from the
  Trainer object, as long as they cannot be deleted while a big champion needs
  them.
