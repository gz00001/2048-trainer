/*
 * Practice for the roads to a 16384, a 32768 and a 65536 (chain.h), for train.c.
 *
 * Every practice game is one stage of a road: from a board where the chain just got longer to where it does so again.
 * What it learns is how likely it is to get to the goal, from how good the boards are that it leaves behind. So the last
 * stage starts to learn first, and each one some moves after the one behind it.
 *
 * Practice games start on boards of real games. Once a whole game of train.c makes the tile that a road starts with, for
 * example the 16384 on the road to a 32768, that board is played on as the whole network plays, until it is on the road.
 * Whole games go on without the roads, and get to other boards than those that the network meets when it counts. The practice
 * games that make the tile at the end of a road go on in the same way to the next road. On the way a shorter road can
 * help (road_of in chain.h), and then it practises from those boards too.
 *
 * A road starts by itself once there are enough boards for it, and with what the rest of the network knows by then.
 *
 * Its first stages (shorter than EARLY) come last, and until then a shorter road plays their boards, much better than the
 * rest of the network would. So such a stage is on trial at first: it learns from games that the others play, then from
 * its own as well, and plays for the whole network only once its games end at least as well as theirs. Without that, those on the
 * road to a 65536 began where 3 games in 100 got further, and soon none did: with nothing but lost games to learn from
 * there is no way back.
 */
#ifndef LATE_H
#define LATE_H

#include "ends.h"
#include "net.h"

#define POOL 32768
#define STAGE_MOVES 40000 /* at most */
#define MAX_ROADS 3
#define ENOUGH 500 /* boards that a road starts with */
#define PARTS 200
#define TRIAL_GAMES 2000 /* games of each kind, to tell if a stage on trial plays well enough */

typedef struct {
    road_t *net;
    /* boards to start from, for every length of the chain; and for a chain that is still too short (0), boards that have
     * just got the tile that the road starts with */
    u64 *pool[CHAINS + 1];
    _Atomic u32 pooled[CHAINS + 1], exact; /* how many of them really had that tile, and not a smaller one */
    float share[CHAINS + 1];               /* of the moves: more for the stages with more to learn */
    _Atomic long spent[CHAINS + 1];        /* moves so far */
    /* since the last report: games that started, those that got further, and what their ends were worth, added up, in
     * billionths. And how good the boards were that the stage left behind: the root of the chance */
    _Atomic long started[CHAINS + 1], further[CHAINS + 1], worth[CHAINS + 1], parts[CHAINS + 1][PARTS + 1];
    /* Whole games end before they make the tile that it starts with (END_AT), so all its boards come from the road before
     * it. Those have to count from the first tile on. For the road to a 32768, whole games bring such boards. When it got
     * them from the road before as well, its first three stages were soon much worse: a 32768 in 32% of the games with a
     * 16384, not 41%, after an hour. Why isn't known. */
    bool only_from_roads;
    int trial; /* the stage that is on trial, right before those that play, or 0 */
    /* its games since the last look, played by the others (0) and by itself (1), and what their ends were worth */
    _Atomic long tried[2], gained[2];
} late_t;
static late_t late[MAX_ROADS];
static int nlate;
static double head_start = 5; /* how many million moves a stage makes before the one in front of it starts */
/* The early lengths of the chain came later than the others and take the longest games, so they get this many times the
 * practice. */
#define EARLY_SHARE 4
static float early_alpha = 1, older_alpha = 1; /* see strength_for() */

static double late_clock(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec + t.tv_nsec * 1e-9;
}

static int learns_from(const late_t *L) { return L->trial ? L->trial : L->net->from; }

/* after build_road() and read_net() */
static void add_late(road_t *R)
{
    late_t *L = &late[nlate++];
    L->net = R;
    L->only_from_roads = R->goal - 1 > END_AT;
    for (int w = 0; w <= longest(R); w++) {
        L->pool[w] = calloc(POOL, sizeof(u64));
        if (w >= R->first)
            L->share[w] = sqrtf(R->sets[w].tab / (float)R->sets[longest(R)].tab) * (w < EARLY ? EARLY_SHARE : 1);
    }
    L->share[0] = L->share[EARLY] / 4; /* that is no practice, it only brings boards */
}
static void add_to_pool(late_t *L, int w, u64 b, u64 *rng)
{
    u32 n = atomic_fetch_add_explicit(&L->pooled[w], 1, memory_order_relaxed), at = n < POOL ? n : next_random64(rng) % POOL;
    if (n > 2 * POOL)
        atomic_store_explicit(&L->pooled[w], POOL, memory_order_relaxed);
    L->pool[w][at] = b;
}
/* 0 if another thread is still writing it. There must be one. */
static u64 from_pool(const late_t *L, int w, u64 *rng)
{
    const u32 n = L->pooled[w];
    return L->pool[w][next_random64(rng) % (n < POOL ? n : POOL)];
}
/* the length of its chain, and the board as the road sees it */
static int on_road(const road_t *R, u64 real, u64 *b, bool *pair)
{
    uint8_t cells16[16];
    for (int k = 0; k < 16; k++)
        cells16[k] = real >> 4 * k & 15;
    return chain_of(R, cells16, b, pair);
}

/* A board of a real game: if its chain has just got longer, practice can start there. Until the road is learning, boards
 * with a smaller largest tile do too, as if it was the one that the road starts with. `length` is that of the last time
 * and the largest tile then, and 0 at the start of a game. Returns if the game is on this road now, which for one that is
 * only_from_roads means where it plays. */
static bool feed(late_t *L, u64 real, int *length, u64 *rng)
{
    const road_t *R = L->net;
    const int start = R->goal - 1, top = max_tile(real), before = *length >> 8 == top || !L->only_from_roads ? *length & 255 : 0;
    u64 b, as_start = 0;
    bool pair;
    const int now = on_road(R, real, &b, &pair);
    *length = top << 8 | now;
    if (pair || now < R->first || now <= before)
        return false;
    /* a game with a much smaller tile hasn't had the time to put its chain in order, and one with a larger tile is past
     * this road */
    if (top != start && (R->from == R->first || top < start - 4 || top > start))
        return false;
    for (int k = 0; k < 16; k++) {
        const int tile = real >> 4 * k & 15;
        as_start |= (u64)(tile > top - now ? tile + start - top : tile) << 4 * k;
    }
    add_to_pool(L, now, as_start, rng);
    if (top == start)
        atomic_fetch_add_explicit(&L->exact, 1, memory_order_relaxed);
    return top == start && (!L->only_from_roads || now >= (R->from < EARLY ? R->from : EARLY));
}
/* On the way to L's road a shorter one plays: it can practise from there, with the tiles that it sees. But not its first
 * stages: with boards from there two of the three of the road to a 32768 were soon worse (see README.md). */
static void feed_shorter(const late_t *L, u64 real, int length[MAX_ROADS], u64 *rng)
{
    uint8_t cells16[16];
    u64 b, seen = 0;
    int l = 0;
    for (int k = 0; k < 16; k++)
        cells16[k] = real >> 4 * k & 15;
    const road_t *R = road_of(cells16, &b, &l);
    for (int k = 0; k < 16; k++)
        seen |= (u64)cells16[k] << 4 * k;
    for (late_t *S = late; S < L; S++)
        if (S->net == R && l >= EARLY)
            feed(S, seen, &length[S - late], rng);
        else
            length[S - late] = 0;
}
/* The same for the whole games of train.c, up to the tile that the road starts with. From there play_on() goes on. */
static void feed_whole_game(late_t *L, u64 real, int *length, u64 *rng)
{
    if (*length == CHAINS)
        return;
    if (max_tile(real) >= L->net->goal - 1) {
        add_to_pool(L, 0, real, rng);
        *length = CHAINS;
    } else
        feed(L, real, length, rng);
}

/* ---- playing with the whole network, without looking ahead ---- */

/* the move of whichever part knows the board best, as in bot.c */
static int whole_move(u64 board, u64 after[4], int reward[4])
{
    uint8_t cells16[16];
    u64 b, next;
    int length, next_length, d;
    float left;
    all_moves(board, after, reward);
    for (int k = 0; k < 16; k++)
        cells16[k] = board >> 4 * k & 15;
    const road_t *R = road_of(cells16, &b, &length);
    if (R && (d = chain_choose(R, b, length, &next, &next_length, &left)) >= 0)
        return d;
    return network_move(board, after, reward);
}

/* ---- practice ---- */

/* Learn from a practice game, last board first. `target` is what its end was worth, as a part of the stage's scale: for
 * a full board nothing, and otherwise the chance of the board it got to, 1 if that is the goal. */
static void learn_road(const road_t *R, const u64 *boards, int length, int n, float target, float alpha, float lambda, u64 *seed)
{
    enum { AHEAD = 3 };
    u32 ring[4][LOOKUPS];
    u64 r1 = next_random64(seed), r2 = next_random64(seed);
    uint32x4_t rnd = {(u32)r1 | 1, (r1 >> 32) | 1, (u32)r2 | 1, (r2 >> 32) | 1};
    for (int t = n - 1; t >= 0 && t > n - 1 - AHEAD; t--) {
        chain_look_up(R, boards[t], length, ring[t & 3]);
        chain_fetch(R, ring[t & 3]);
    }
    for (int t = n - 1; t >= 0; t--) {
        if (t >= AHEAD) {
            chain_look_up(R, boards[t - AHEAD], length, ring[(t - AHEAD) & 3]);
            chain_fetch(R, ring[(t - AHEAD) & 3]);
        }
        float x = chain_sum(R, ring[t & 3]), v = as_part(x), slope = v * (1 - v);
        /* How far x has to move for the chance to move by the error. Depends on nothing but x, or the chances would
         * come out too high or too low. */
        x += learn_road_board(R->cells, ring[t & 3], (target - v) / (slope > 0.05f ? slope : 0.05f), alpha, &rnd);
        target = (1 - lambda) * as_part(x) + lambda * target;
    }
}

/* The scale of a stage: what the best twentieth of the boards that it leaves behind are worth. */
static void set_scales(late_t *L)
{
    road_t *R = L->net;
    for (int w = longest(R) - 1; w >= learns_from(L); w--) {
        long all = 0, n = 0;
        int at = PARTS;
        for (int k = 0; k <= PARTS; k++)
            all += L->parts[w][k];
        for (; at > 1 && (n += L->parts[w][at]) * 20 < all; at--)
            ;
        if (all > 500) {
            float now = (at + 1.0f) * (at + 1.0f) / PARTS / PARTS;
            now = now < 1 ? now : 1;
            R->scale[w] = R->scale[w] == 1 ? now : 0.7f * R->scale[w] + 0.3f * now;
        }
        for (int k = 0; k <= PARTS; k++)
            L->parts[w][k] = 0;
    }
}

/* What the board after a move is worth whose chain has just got longer: by the network, or by the tables if that is more.
 * Practice games of its stage can start there. */
static float worth_of(late_t *L, int w, u64 next, int length, float left, u64 real, u64 *rng)
{
    const float v = left * chain_worth(L->net, next, length, true);
    add_to_pool(L, length, real, rng);
    atomic_fetch_add_explicit(&L->parts[w][(int)(sqrtf(v < 1 ? v : 1) * PARTS)], 1, memory_order_relaxed);
    return v;
}

/* One game of a stage, played by itself or as the network plays without it. The boards after each move go to boards[], how
 * many there are to *n. Returns what its end was worth. */
static float play_stage(late_t *L, int w, bool by_the_rest, u64 *boards, int *n, u64 *rng)
{
    const road_t *R = L->net;
    u64 real = from_pool(L, w, rng), b;
    bool pair;
    float end = 0;
    *n = 0;
    if (!real || on_road(R, real, &b, &pair) != w)
        return 0;
    while (*n < STAGE_MOVES) {
        u64 next = 0, after[4], real_after[4];
        int nw = DONE, d, reward[4];
        float left = 1;
        all_moves(real, real_after, reward);
        if (by_the_rest) {
            d = w == L->trial ? whole_move(real, real_after, reward) : network_move(real, real_after, reward);
            if (d >= 0) {
                chain_moves(R, b, w, after);
                next = after[d];
                nw = settle(R, b, &next, w, &left);
            }
        } else
            d = chain_choose(R, b, w, &next, &nw, &left);
        if (d < 0)
            break;
        if (nw == DONE) {
            end = left;
            if (L + 1 < late + nlate)
                add_to_pool(L + 1, 0, spawn_fast(real_after[d], rng), rng);
        } else {
            b = spawn_fast(next, rng);
            real = real_after[d] | (b ^ next);
            if (nw != w)
                end = worth_of(L, w, next, nw, left, real, rng);
        }
        if (nw != w) {
            atomic_fetch_add_explicit(&L->further[w], 1, memory_order_relaxed);
            break;
        }
        boards[(*n)++] = next;
    }
    atomic_fetch_add_explicit(&L->started[w], 1, memory_order_relaxed);
    atomic_fetch_add_explicit(&L->worth[w], (long)(end * 1e9f), memory_order_relaxed);
    return end;
}

/* from a board that has just got the tile that the road starts with to where the road begins, or to the end of the game,
 * or to the goal: some games get there without ever being on the road */
static int play_on(late_t *L, u64 *rng)
{
    u64 b = from_pool(L, 0, rng), after[4];
    int n = 0, length = 0, shorter[MAX_ROADS] = {0}, reward[4], d;
    bool there = false, second = false; /* it has the second tile of this road */
    while (b && !there && n < STAGE_MOVES && (d = whole_move(b, after, reward)) >= 0) {
        n++;
        if (reward[d] >= 1 << L->net->goal)
            break;
        b = spawn_fast(after[d], rng);
        there = feed(L, b, &length, rng);
        second |= max_tile(b) == L->net->goal - 1 && (length & 255) > 1;
        if (!there && !second)
            feed_shorter(L, b, shorter, rng);
    }
    atomic_fetch_add_explicit(&L->started[0], 1, memory_order_relaxed);
    atomic_fetch_add_explicit(&L->further[0], there, memory_order_relaxed);
    return n;
}

/* How strongly this stage learns when the rest of the network learns at `alpha`. The first tiles of the last road that has
 * them came last, and have a strength of their own. So do those of the roads before it, because practice can make them
 * worse. Their games are so long that nearly all good moves are almost equally good, and what it learns blurs the
 * difference: after 30 million moves the 2nd step to a 32768 was made in 89% of cases at a tenth of full strength or
 * less, 88% at three tenths and 86% at full strength. At 0 they stay as they are. */
static float strength_for(const late_t *L, int w, float alpha)
{
    const late_t *newest = NULL;
    for (const late_t *l = late; l < late + nlate; l++)
        newest = l->net->first < EARLY ? l : newest;
    return w >= EARLY ? alpha : L == newest ? early_alpha : older_alpha;
}
/* What a stage gets of the moves. One that stays as it is only has to bring boards to the next one. */
static float share_of(const late_t *L, int w, float alpha)
{
    return L->share[w] / (w && w < EARLY && strength_for(L, w, alpha) == 0 ? EARLY_SHARE : 1);
}
/* One practice game, and learning from it. Returns how many moves it had, 0 if there is nothing to practise yet. */
static int practise_late(u64 *boards, float alpha, float lambda, u64 *rng)
{
    struct { late_t *L; int w; } all[MAX_ROADS * (CHAINS + 1)], pick;
    int count = 0, n;
    for (late_t *L = late; L < late + nlate; L++)
        for (int w = 0; w <= longest(L->net); w = w ? w + 1 : learns_from(L))
            if (L->pooled[w])
                all[count].L = L, all[count++].w = w;
    if (!count)
        return 0;
    /* of two stages the one that is further behind: a game of an early stage takes a hundred times as long */
    const int i = next_random64(rng) % count, j = next_random64(rng) % count;
    pick.L = all[i].L, pick.w = all[i].w;
    if (all[j].L->spent[all[j].w] * share_of(pick.L, pick.w, alpha) < pick.L->spent[pick.w] * share_of(all[j].L, all[j].w, alpha))
        pick.L = all[j].L, pick.w = all[j].w;
    if (!pick.w)
        n = play_on(pick.L, rng);
    else {
        /* On trial, all games are the others' at first, and later every second one. */
        const bool trial = pick.w == pick.L->trial, both = trial && pick.L->spent[pick.w] > head_start * 1e6;
        const bool others = trial && (!both || next_random64(rng) >> 63);
        const float scale = pick.L->net->scale[pick.w], end = play_stage(pick.L, pick.w, others, boards, &n, rng);
        const float strength = strength_for(pick.L, pick.w, alpha);
        if (both) {
            atomic_fetch_add_explicit(&pick.L->tried[!others], 1, memory_order_relaxed);
            atomic_fetch_add_explicit(&pick.L->gained[!others], (long)(end * 1e9f), memory_order_relaxed);
        }
        /* as a part of the scale the stage behind it has, or of 1 for a table's chance */
        if (strength > 0)
            learn_road(pick.L->net, boards, pick.w, n, end < scale ? end / scale : 1, strength, lambda, rng);
    }
    atomic_fetch_add_explicit(&pick.L->spent[pick.w], n + 1, memory_order_relaxed);
    return n + 1;
}

/* ---- the start of a stage ----
 * A road looks up the same patterns as the rest of the network. The rest's weights, together with the points that the
 * tiles on the board are already worth, add up to the points it expects for the whole game. That says how good a board
 * is too, and its best move is the one that the rest of the network makes. So the stage gets those weights, for the
 * board as the rest would see it, and games of the rest show which chance goes with how many points:
 * x = slope * points + start. Until then its weights hold points, up to 131072 of them. */
#define STEP (MOST / 131072.0f)
static late_t *starting;
static int stage;
static atomic_uint next_block;
#define BLOCK_OF 65536
/* How much of the practice behind those weights counts. A weight that has seen a lot takes a lot to change, and with
 * none of it the stage soon forgets what it started with. */
#define TRUST 0.03

/* what it sees instead of the tiles of a pattern: the chain from an 8192 down, and the small ones below it */
static void as_the_rest_sees(const road_t *R, int w, const int *digit, int cells_, int *tile, u64 *rng)
{
    const int base = R->sets[w].base, codes = w < 3 ? w : 3, small = base - codes, last = 14 - w;
    u32 there = 0, used = 0;
    for (int i = 0; i < cells_; i++)
        if (digit[i] < small)
            there |= 1u << digit[i];
    int as[16] = {0}, most = last - 1;
    for (int v = small - 1; v; v--)
        if (there >> v & 1) {
            as[v] = v < most ? v : most > 1 ? most : 1;
            most = as[v] - 1;
        }
    for (int i = 0; i < cells_; i++) {
        const int code = 16 - base + digit[i];
        if (digit[i] < small)
            tile[i] = as[digit[i]];
        else if (code < 15)
            tile[i] = code == 13 ? last : w == 2 ? 12 : last + 1;
        else if (w < 4)
            tile[i] = 13;
        else { /* any of the larger ones, but each only once */
            int left = w - 2 - __builtin_popcount(used), pick = left > 0 ? next_random64(rng) % left : 0, v = 13;
            for (; left > 0 && (used >> v & 1 || pick--); v--)
                ;
            used |= 1u << v;
            tile[i] = v;
        }
    }
}
/* one of its weights, from the tables for an 8192, and *seen: the errors it has seen, in points */
static float weight_of_the_rest(int pattern, const int *tile, bool large, float *seen)
{
    const set_t *S = &sets[set_of[2]];
    u32 at = 0;
    for (int i = 0; i < (large ? 6 : 4); i++)
        at = large ? at * S->base + tile[i] : at | (u32)tile[i] << 4 * i;
    at += large ? S->at + pattern * S->tab : S->small + ((u32)pattern << 16);
    const u32 bits = (u32)cells[at].a << 16;
    memcpy(seen, &bits, 4);
    return cells[at].w != 0 ? cells[at].w : inherited(at);
}
static void *start_weights(void *arg)
{
    const road_t *R = starting->net;
    const chain_set_t *S = &R->sets[stage];
    const u32 end = S->at + S->tab * LARGE + S->small_tab * SMALL;
    const int picks = stage < 4 ? 1 : 3;
    u64 rng = 12345 + (intptr_t)arg;
    for (u32 from_; (from_ = S->at + atomic_fetch_add(&next_block, 1) * BLOCK_OF) < end;)
        for (u32 i = from_; i < end && i < from_ + BLOCK_OF; i++) {
            const bool large = i < S->small;
            const int n = large ? 6 : 4, pattern = large ? (i - S->at) / S->tab : (i - S->small) / S->small_tab;
            int digit[6], tile[6];
            float sum = 0, seen = 0;
            for (u32 k = n, x = large ? (i - S->at) % S->tab : (i - S->small) % S->small_tab; k--; x /= S->base)
                digit[k] = x % S->base;
            for (int k = 0; k < picks; k++) {
                as_the_rest_sees(R, stage, digit, n, tile, &rng);
                float some;
                sum += weight_of_the_rest(pattern, tile, large, &some) / picks;
                seen += some / picks;
            }
            if (!large && pattern < 2) /* these two cover every cell four times */
                for (int k = 0; k < 4; k++)
                    if (digit[k] && digit[k] < (int)S->base - (stage < 3 ? stage : 3))
                        sum += (digit[k] - 1) * (float)(1 << digit[k]) / 4;
            u32 bits;
            memcpy(&bits, &(float){seen * STEP}, 4);
            R->cells[i] = small_cell((cell_t){.w = sum * STEP, .a = bits >> 16});
        }
    return arg;
}
#define SAMPLES (1 << 20)
static struct { float points, chance; } *samples;
static atomic_int nsamples;
static _Atomic long lesson_moves;
static void *watch_the_rest(void *arg)
{
    u64 rng = (u64)(intptr_t)arg * 0xD6E8FEB86659FD93ULL ^ stage, *boards = malloc(STAGE_MOVES * sizeof *boards);
    while (lesson_moves < head_start * 1.6e6 && nsamples < SAMPLES) {
        int n;
        float end = play_stage(starting, stage, true, boards, &n, &rng);
        atomic_fetch_add(&lesson_moves, n + 1);
        for (int t = next_random64(&rng) % 16; t < n; t += 1 + next_random64(&rng) % 31) {
            u32 ix[LOOKUPS];
            chain_look_up(starting->net, boards[t], stage, ix);
            int k = atomic_fetch_add(&nsamples, 1);
            if (k < SAMPLES)
                samples[k].points = chain_sum(starting->net, ix), samples[k].chance = end;
        }
    }
    free(boards);
    return arg;
}
static double slope, offset;
static void *points_to_chances(void *arg)
{
    const road_t *R = starting->net;
    const chain_set_t *S = &R->sets[stage];
    const u32 end = S->at + S->tab * LARGE + S->small_tab * SMALL;
    for (u32 from_; (from_ = S->at + atomic_fetch_add(&next_block, 1) * BLOCK_OF) < end;)
        for (u32 i = from_; i < end && i < from_ + BLOCK_OF; i++) {
            const cell_t c = full_cell(R->cells[i]);
            u32 bits = (u32)c.a << 16;
            float seen;
            memcpy(&seen, &bits, 4);
            seen = 0.1f + seen * slope * TRUST;
            memcpy(&bits, &seen, 4);
            R->cells[i] = small_cell((cell_t){.w = c.w * slope + offset / LOOKUPS, .a = bits >> 16});
        }
    return arg;
}
/* the road whose next stage can start now: there are boards for it, and the one behind it has practised for a while */
static late_t *ready_to_start(void)
{
    for (late_t *L = late; L < late + nlate; L++) {
        const int from = L->net->from, last = longest(L->net);
        if (L->trial)
            continue;
        if (from > last ? L->exact >= ENOUGH && L->pooled[last] >= ENOUGH / 5 : from > L->net->first && L->spent[from] >= head_start * 1e6 && L->pooled[from - 1] >= ENOUGH / 5)
            return L;
    }
    return NULL;
}
/* Starts it, while nobody practises. Says what it did in `report`. */
static void start_stage(late_t *L, int threads, char *report, size_t room)
{
    void *(*const steps[])(void *) = {start_weights, watch_the_rest, points_to_chances};
    const double t0 = late_clock();
    road_t *R = L->net;
    pthread_t t[64];
    const int w = stage = R->from > longest(R) ? longest(R) : R->from - 1;
    starting = L;
    samples = malloc(SAMPLES * sizeof *samples);
    if (w < EARLY)
        L->trial = w;
    else
        R->from = w;
    R->scale[w] = 1; /* not known yet */
    L->tried[0] = L->tried[1] = L->gained[0] = L->gained[1] = 0;
    L->started[w] = L->further[w] = L->worth[w] = nsamples = lesson_moves = 0;
    for (int i = 0; i < 3; i++) {
        if (i == 2) { /* the chance that goes with so many points: a logistic curve through the samples */
            int n = nsamples < SAMPLES ? nsamples : SAMPLES;
            double mean = 0, spread = 0, a = 1, c = 0;
            set_scales(L);
            for (int k = 0; k < n; k++)
                mean += samples[k].points / n;
            for (int k = 0; k < n; k++)
                spread += (samples[k].points - mean) * (samples[k].points - mean) / n;
            spread = sqrt(spread) + 1e-6;
            for (int step = 0; step < 30; step++) {
                double ga = -1e-3 * a, gc = 0, aa = 1e-3, ac = 0, cc = 1e-3;
                for (int k = 0; k < n; k++) {
                    double z = (samples[k].points - mean) / spread, y = fmin(1, samples[k].chance / R->scale[w]), p = 1 / (1 + exp(-(a * z + c))), q = p * (1 - p);
                    ga += (y - p) * z, gc += y - p;
                    aa += q * z * z, ac += q * z, cc += q;
                }
                double det = aa * cc - ac * ac, da = (cc * ga - ac * gc) / det, dc = (aa * gc - ac * ga) / det;
                a += fmax(-1, fmin(1, da)), c += fmax(-1, fmin(1, dc));
            }
            a = fmax(a, 0.05);
            slope = a / spread, offset = c - a * mean / spread;
            R->rest[w] = offset / LOOKUPS;
        }
        next_block = 0;
        for (intptr_t k = 0; k < threads; k++)
            pthread_create(&t[k], NULL, steps[i], (void *)(k + 1));
        for (int k = 0; k < threads; k++)
            pthread_join(t[k], NULL);
    }
    free(samples);
    const long g = L->started[w];
    snprintf(report, room, "the road to a %d starts to learn with %d tile%s in place: so far %.1f%% of games get further from there (%.0f s)", 1 << R->goal, w, w == 1 ? "" : "s", 100.0 * L->further[w] / (g ? g : 1), late_clock() - t0);
    L->started[w] = L->further[w] = L->worth[w] = L->spent[w] = 0;
}

/* a road whose stage on trial has played enough games to tell how good it is */
static late_t *ready_to_play(void)
{
    for (late_t *L = late; L < late + nlate; L++)
        if (L->trial && L->tried[0] >= TRIAL_GAMES && L->tried[1] >= TRIAL_GAMES)
            return L;
    return NULL;
}
/* It plays from now on if its games end at least as well as those without it, and goes on learning otherwise. While
 * nobody practises. Says which in `report`. */
static bool end_trial(late_t *L, char *report, size_t room)
{
    const int w = L->trial;
    const double without = (double)L->gained[0] / L->tried[0], with = (double)L->gained[1] / L->tried[1];
    const bool good = with >= without;
    if (good)
        L->net->from = w, L->trial = 0;
    L->tried[0] = L->tried[1] = L->gained[0] = L->gained[1] = 0;
    snprintf(report, room, "the road to a %d %s with %d tile%s in place: a game is worth %.3g%% with it, %.3g%% without", 1 << L->net->goal, good ? "now plays" : "still only learns", w, w == 1 ? "" : "s", with / 1e7, without / 1e7);
    return good;
}

/* How practice went since the last report: for every stage how many games got further, and for the first one what their
 * ends were worth. That is the chance to get from the start of the road to its goal, without looking ahead. */
static void report_late(late_t *L, char *text, size_t room)
{
    const road_t *R = L->net;
    size_t n = 0;
#define ADD(...) (n += n < room ? snprintf(text + n, room - n, __VA_ARGS__) : 0)
    *text = 0;
    if (R->from <= longest(R)) {
        ADD("  the road to a %d:", 1 << R->goal);
        if (R->from == R->first && L->started[R->first])
            ADD(" %.1f%% get there,", L->worth[R->first] / 1e7 / L->started[R->first]);
        ADD(" from one tile to the next");
        for (int w = R->from; w <= longest(R); w++)
            ADD(" %.0f%%", 100.0 * L->further[w] / (L->started[w] ? L->started[w] : 1));
    }
    if (L->started[0])
        ADD("%s %.0f%% of %ld games get from a new %d to the road", *text ? "," : " ", 100.0 * L->further[0] / L->started[0], L->started[0], 1 << (R->goal - 1));
#undef ADD
    for (int w = 0; w <= longest(R); w++)
        L->started[w] = L->further[w] = L->worth[w] = 0;
}

#endif
