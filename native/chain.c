/*
 * Trains the network of chain.h: how likely is it to get to the goal from here?
 *
 *   gcc -O3 -mcpu=native -fno-strict-aliasing -o chain chain.c -lpthread -lm
 *   ./chain NET --starts BOARDS --from 5 --minutes 30
 *   ./chain NET --starts BOARDS --from 5 --test 2000 --look 1
 *
 * --goal     the tile on the way: 16 is a 65536 (default)
 * --tables   how many gigabytes the endgame tables may take (default 2). Their chance is the least that a board is worth;
 *            0: without tables. --five 0: only those for six in place. --keep-tables: the file to keep them in
 * --starts   boards of real games, one a line as bot.c writes them (--keep-at)
 * --from     games start with this many tiles of the chain in place
 * --minutes  how long to train. It reports every --every seconds (default 60) and saves to NET at the end, and after
 *            every --save minutes (default 30). A SIGTERM ends it early, and it saves then too
 * --test     no training: this many games for each length of the chain, looking --look tiles ahead (default 0)
 * --settle   learning at full strength keeps overshooting: a network gets better on the whole, but one test can be a
 *            quarter below the one before. So for this many minutes at the end it learns more and more gently, down to a
 *            thirtieth. That starts as soon as a test is the best so far, up to as many minutes early (default 0: never)
 * --threads  default 4
 *
 * --teacher  a network of train.c. A new network starts from what this one knows, turned from points into chances: they
 *            have the same patterns. Without it, it starts from nothing, which only works for a small goal
 * --trust    how much of the teacher's practice counts (default 0.03). A weight that has seen a lot takes a lot to change;
 *            at 0 the new network soon forgets what it started with
 * --head-start  how many million moves a stage makes before the one in front of it starts (default 5)
 *
 * The report says for each stage in how many of its practice games the chain got longer, and what their ends were
 * worth on average: the chance to get from there to the goal.
 */
#define _GNU_SOURCE
#include "chain.h"
#include "ends.h"
#include "net.h"
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <time.h>
#include <unistd.h>

#define LONGEST 40000
#define POOL 65536

static road_t road, *const R = &road;
static int threads = 4, from = 5, look, every = 60;
static float alpha = 1, lambda = 0.5;
static u64 *pool[CHAINS], *pool_real[CHAINS]; /* the same boards with their real tiles, for the teacher */
static _Atomic u32 pooled[CHAINS];
static int held; /* boards of --starts kept apart for the tests */
static u64 *tests_at;
static atomic_bool stopping, ending;
static void end_now(int signal) { ending = signal; }

/* since the last report, for every length of the chain: games that started or got there, and those that went on */
static _Atomic long done_from[CHAINS], started[CHAINS], moves_made;

static double now(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec + t.tv_nsec * 1e-9;
}
static void add_to_pool(int w, u64 b, u64 real, u64 *rng)
{
    u32 n = atomic_fetch_add(&pooled[w], 1), at = n < POOL ? n : next_random64(rng) % POOL;
    pool[w][at] = b;
    pool_real[w][at] = real;
}

static void on_all(void *(*work)(void *), pthread_t *t)
{
    for (intptr_t i = 0; i < threads; i++)
        pthread_create(&t[i], NULL, work, (void *)(i + 1));
}

/* The teacher's move. It knows boards best that have an 8192, so it gets to see the largest tiles halved, down to the
 * first gap, as in bot.c. */
static int teacher_choose(u64 real, u64 *real_after)
{
    u64 after[4], b = real;
    u32 ix[4][LOOKUPS];
    int reward[4], best = -1, fresh;
    float top = 0;
    all_moves(real, after, reward);
    for (int most; (most = max_tile(b)) >= 14;) {
        u32 there = 0;
        int gap = most - 1;
        for (int k = 0; k < 64; k += 4)
            there |= 1u << (b >> k & 15);
        while (gap && there >> gap & 1)
            gap--;
        if (!gap)
            break;
        for (int k = 0; k < 64; k += 4)
            if ((int)(b >> k & 15) > gap)
                b -= 1ull << k;
    }
    u64 small[4];
    int gain4[4];
    all_moves(b, small, gain4);
    for (int d = 0; d < 4; d++)
        if (reward[d] >= 0) {
            look_up(small[d], ix[d]);
            fetch(ix[d]);
        }
    for (int d = 0; d < 4; d++) {
        if (reward[d] < 0)
            continue;
        float v = gain4[d] + value(ix[d], &fresh);
        if (best < 0 || v > top)
            top = v, best = d;
    }
    if (best >= 0)
        *real_after = after[best];
    return best;
}

/* Learn from a practice game, last board first. `target` is what its end was worth, as a part of the stage's scale: for
 * a full board nothing, and otherwise the chance of the board it got to, 1 if that is the goal. */
static void learn(const u64 *boards, int walls, int n, float target, u64 *seed)
{
    enum { AHEAD = 3 };
    u32 ring[4][LOOKUPS];
    u64 r1 = next_random64(seed), r2 = next_random64(seed);
    uint32x4_t rnd = {(u32)r1 | 1, (r1 >> 32) | 1, (u32)r2 | 1, (r2 >> 32) | 1};
    for (int t = n - 1; t >= 0 && t > n - 1 - AHEAD; t--) {
        chain_look_up(R, boards[t], walls, ring[t & 3]);
        chain_fetch(R, ring[t & 3]);
    }
    for (int t = n - 1; t >= 0; t--) {
        if (t >= AHEAD) {
            chain_look_up(R, boards[t - AHEAD], walls, ring[(t - AHEAD) & 3]);
            chain_fetch(R, ring[(t - AHEAD) & 3]);
        }
        float x = chain_sum(R, ring[t & 3]), v = as_part(x), slope = v * (1 - v);
        /* How far x has to move for the chance to move by the error. Depends on nothing but x, or the chances would
         * come out too high or too low. */
        x += learn_board(R->cells, ring[t & 3], (target - v) / (slope > 0.05f ? slope : 0.05f), alpha, &rnd);
        target = (1 - lambda) * as_part(x) + lambda * target;
    }
}

/* Every practice game is one stage: from a board where the chain just got longer to where it does so again. The last
 * stage starts to practise first, and each one `head_start` million moves after the one behind it, because what it can
 * learn is what the boards it leaves behind are worth. */
static int front; /* the earliest stage that practises */
static int most_five = 9; /* the highest T with a table for five in place: they take the most memory */
static double head_start = 5, trust = 0.03;
static float share[CHAINS]; /* of the moves: more for the stages with more to learn */
static _Atomic long stage_moves[CHAINS];
static _Atomic long worth[CHAINS]; /* what the ends of its games were worth, added up, in billionths */
#define PARTS 200
static _Atomic long parts[CHAINS][PARTS + 1]; /* how good the boards were that the stage left behind: the root of the chance */
static _Atomic long to_table[CHAINS]; /* how many of them the tables knew */

/* The scale of a stage: what the best twentieth of the boards that it leaves behind are worth. */
static void set_scales(void)
{
    for (int w = longest(R) - 1; w >= from; w--) {
        long all = 0, n = 0;
        int at = PARTS;
        for (int k = 0; k <= PARTS; k++)
            all += parts[w][k];
        for (; at > 1 && (n += parts[w][at]) * 20 < all; at--)
            ;
        if (all > 500) {
            float now = (at + 1.0f) * (at + 1.0f) / PARTS / PARTS;
            now = now < 1 ? now : 1;
            R->scale[w] = R->scale[w] == 1 ? now : 0.7f * R->scale[w] + 0.3f * now;
        }
        for (int k = 0; k <= PARTS; k++)
            parts[w][k] = 0;
    }
}

/* What the board after a move is worth whose chain has just got longer: by the network, or by the tables if that is more.
 * Practice games of its stage can start there. */
static float worth_of(int w, u64 next, int length, float left, u64 b, u64 real, u64 *rng)
{
    u32 ix[LOOKUPS];
    float exact = known(R, next, length), v;
    chain_look_up(R, next, length, ix);
    v = as_chance(R, chain_sum(R, ix), length);
    add_to_pool(length, b, real, rng);
    if (exact > v) {
        v = exact;
        atomic_fetch_add_explicit(&to_table[w], 1, memory_order_relaxed);
    }
    v *= left;
    atomic_fetch_add_explicit(&parts[w][(int)(sqrtf(v) * PARTS)], 1, memory_order_relaxed);
    return v;
}

/* One game of a stage. The boards after each move go to boards[], how many there are to *n. Returns what its end was
 * worth. */
static float play_stage(int w, bool by_teacher, u64 *boards, int *n, u64 *rng)
{
    const u32 have = next_random64(rng) % (pooled[w] < POOL ? pooled[w] : POOL);
    u64 b = pool[w][have], real = pool_real[w][have];
    float end = 0;
    for (*n = 0; *n < LONGEST;) {
        u64 next = 0, after[4];
        int nw = DONE, d;
        float left = 1;
        if (by_teacher) {
            u64 real_after = real;
            if ((d = teacher_choose(real, &real_after)) >= 0) {
                chain_moves(R, b, w, after);
                next = after[d];
                nw = settle(R, b, &next, w, &left);
                real = real_after;
            }
        } else if ((d = chain_choose(R, b, w, &next, &nw, &left)) >= 0) {
            int reward[4];
            all_moves(real, after, reward);
            real = after[d];
        }
        if (d < 0)
            break;
        if (nw != DONE) {
            b = spawn_fast(next, rng);
            real |= b ^ next;
        }
        if (nw != w) {
            end = nw == DONE ? left : worth_of(w, next, nw, left, b, real, rng);
            atomic_fetch_add_explicit(&done_from[w], 1, memory_order_relaxed);
            break;
        }
        boards[(*n)++] = next;
    }
    atomic_fetch_add_explicit(&started[w], 1, memory_order_relaxed);
    atomic_fetch_add_explicit(&moves_made, *n, memory_order_relaxed);
    atomic_fetch_add_explicit(&worth[w], (long)(end * 1e9f), memory_order_relaxed);
    return end;
}

static void *practise(void *arg)
{
    u64 rng = (u64)(intptr_t)arg * 0x9E3779B97F4A7C15ULL ^ (u64)(now() * 1e6), *boards = malloc(LONGEST * sizeof *boards);
    while (!atomic_load_explicit(&stopping, memory_order_relaxed)) {
        /* of two stages the one that is further behind: a game of an early stage takes a hundred times as long */
        int n, w = front + next_random64(&rng) % (longest(R) - front + 1), other = front + next_random64(&rng) % (longest(R) - front + 1);
        if (stage_moves[other] * share[w] < stage_moves[w] * share[other])
            w = other;
        if (!pooled[w]) {
            stage_moves[w] += 1000;
            continue;
        }
        float end = play_stage(w, false, boards, &n, &rng);
        /* as a part of the scale the stage behind it has, or of 1 for a table's chance */
        learn(boards, w, n, end < R->scale[w] ? end / R->scale[w] : 1, &rng);
        atomic_fetch_add_explicit(&stage_moves[w], n, memory_order_relaxed);
    }
    free(boards);
    return NULL;
}

/* ---- starting from the teacher ----
 * Both networks look up the same patterns. The teacher's weights, together with the points that the tiles on the board
 * are already worth, add up to the points it expects for the whole game. That says how good a board is too, and its
 * best move is the one the teacher makes. So the new network gets those weights, for the board as the teacher would see
 * it, and games of the teacher show which chance goes with how many points: x = slope * points + start. */
static int stage; /* that starts */
static atomic_uint next_block;
#define BLOCK_OF 65536

/* what the teacher sees instead of the tiles of a pattern: the chain from an 8192 down, and the small ones below it */
static void as_teacher_sees(int w, const int *digit, int cells_, int *tile, u64 *rng)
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
/* one of the teacher's weights, from its tables for an 8192, and *seen: the errors it has seen, in points */
static float teacher_weight(int pattern, const int *tile, bool large, float *seen)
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
                as_teacher_sees(stage, digit, n, tile, &rng);
                float some;
                sum += teacher_weight(pattern, tile, large, &some) / picks;
                seen += some / picks;
            }
            if (!large && pattern < 2) /* these two cover every cell four times */
                for (int k = 0; k < 4; k++)
                    if (digit[k] && digit[k] < (int)S->base - (stage < 3 ? stage : 3))
                        sum += (digit[k] - 1) * (float)(1 << digit[k]) / 4;
            u32 bits;
            memcpy(&bits, &seen, 4);
            R->cells[i] = (cell_t){.w = sum, .a = bits >> 16};
        }
    return arg;
}
#define SAMPLES (1 << 20)
static struct { float points, chance; } *samples;
static atomic_int nsamples;
static _Atomic long lesson_moves;
static void *watch_teacher(void *arg)
{
    u64 rng = (u64)(intptr_t)arg * 0xD6E8FEB86659FD93ULL ^ stage, *boards = malloc(LONGEST * sizeof *boards);
    while (lesson_moves < 8000000 && nsamples < SAMPLES) {
        int n;
        float end = play_stage(stage, true, boards, &n, &rng);
        atomic_fetch_add(&lesson_moves, n + 1);
        for (int t = next_random64(&rng) % 16; t < n; t += 1 + next_random64(&rng) % 31) {
            u32 ix[LOOKUPS];
            chain_look_up(R, boards[t], stage, ix);
            int k = atomic_fetch_add(&nsamples, 1);
            if (k < SAMPLES)
                samples[k].points = chain_sum(R, ix), samples[k].chance = end;
        }
    }
    free(boards);
    return arg;
}
static double slope, offset;
static void *points_to_chances(void *arg)
{
    const chain_set_t *S = &R->sets[stage];
    const u32 end = S->at + S->tab * LARGE + S->small_tab * SMALL;
    for (u32 from_; (from_ = S->at + atomic_fetch_add(&next_block, 1) * BLOCK_OF) < end;)
        for (u32 i = from_; i < end && i < from_ + BLOCK_OF; i++) {
            u32 bits = (u32)R->cells[i].a << 16;
            float seen;
            memcpy(&seen, &bits, 4);
            seen = 0.1f + seen * slope * trust;
            memcpy(&bits, &seen, 4);
            R->cells[i] = (cell_t){.w = R->cells[i].w * slope + offset / LOOKUPS, .a = bits >> 16};
        }
    return arg;
}
static void start_stage(int w, pthread_t *t)
{
    void *(*const steps[])(void *) = {start_weights, watch_teacher, points_to_chances};
    double t0 = now();
    stage = w;
    nsamples = lesson_moves = 0;
    for (int i = 0; i < 3; i++) {
        if (i == 2) { /* the chance that goes with so many points: a logistic curve through the samples */
            int n = nsamples < SAMPLES ? nsamples : SAMPLES;
            double mean = 0, spread = 0, a = 1, c = 0;
            set_scales();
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
            long g = started[w];
            printf("%d in place: the teacher gets further in %.1f%% of %ld games, worth %.2f%%; %.0f points are one step of x (%.0f s)\n", w, 100.0 * done_from[w] / g, g, worth[w] / 1e7 / g, 1 / slope, now() - t0);
        }
        next_block = 0;
        on_all(steps[i], t);
        for (int k = 0; k < threads; k++)
            pthread_join(t[k], NULL);
    }
    started[w] = done_from[w] = worth[w] = to_table[w] = moves_made = 0;
}

/* ---- tests: every one the same games ---- */
static int ntest;
static atomic_int next_test;
static _Atomic long won; /* in billionths */
static _Atomic int got[CHAINS + 1];
static void *play_tests(void *arg)
{
    chain_seen_t *seen = calloc(1 << CHAIN_SEEN, sizeof *seen);
    for (int g; (g = atomic_fetch_add(&next_test, 1)) < ntest;) {
        u64 rng = 77ULL << 40 | (u64)g << 16 | 1, b = tests_at[g % held];
        int w = from;
        float worth = 1;
        for (;;) {
            int nw, d;
            u64 next, after[4];
            float left;
            if (look) {
                chain_best(R, seen, b, w, look, &d);
                if (d < 0)
                    break;
                chain_moves(R, b, w, after);
                next = after[d];
                nw = settle(R, b, &next, w, &left);
            } else if ((d = chain_choose(R, b, w, &next, &nw, &left)) < 0)
                break;
            worth *= left;
            for (int k = w + 1; k <= (nw == DONE ? longest(R) : nw); k++)
                atomic_fetch_add(&got[k], 1);
            if (nw == DONE) {
                atomic_fetch_add(&won, (long)(worth * 1e9f));
                break;
            }
            w = nw;
            b = spawn_fast(next, &rng);
        }
    }
    free(seen);
    return arg;
}
static float test(int n)
{
    pthread_t t[64];
    ntest = n;
    next_test = won = 0;
    for (int w = 0; w <= CHAINS; w++)
        got[w] = 0;
    on_all(play_tests, t);
    for (int i = 0; i < threads; i++)
        pthread_join(t[i], NULL);
    return won / 1e9f / n;
}

/* The boards of real games with at least `from` tiles of a chain, whatever its largest one is. Those with more are where
 * practice games start further on. Returns how many have exactly `from`. */
static int read_starts(const char *path)
{
    static const char DIGITS[] = "0123456789abcdefghijklmnopqrstuv";
    char line[100];
    FILE *f = fopen(path, "r");
    int n = 0;
    if (!f)
        return 0;
    tests_at = malloc(POOL * sizeof *tests_at);
    while (fgets(line, sizeof line, f)) {
        uint8_t b16[16];
        u64 b;
        for (int k = 0; k < 16; k++) {
            const char *digit = line[k] ? strchr(DIGITS, line[k]) : NULL;
            if (!digit || digit - DIGITS > 15)
                goto next;
            b16[15 - k] = digit - DIGITS;
        }
        bool pair, high = false;
        int w = chain_of(R, b16, &b, &pair);
        for (int k = 0; k < 64; k += 4)
            high |= (int)(b >> k & 15) < last_code(w) && (int)(b >> k & 15) >= wanted(R, w);
        if (w < from || pair || high)
            continue;
        if (w == from && n++ % 4 == 0 && held < 5000)
            tests_at[held++] = b;
        else if (pooled[w] < POOL) {
            /* the same chain, but with the largest tile that this road starts with */
            int top = 0;
            u64 real = 0;
            for (int k = 0; k < 16; k++)
                top = b16[k] > top ? b16[k] : top;
            for (int k = 0; k < 16; k++)
                real |= (u64)(b16[k] > top - w ? b16[k] + R->goal - 1 - top : b16[k]) << 4 * k;
            pool_real[w][pooled[w]] = real;
            pool[w][pooled[w]++] = b;
        }
    next:;
    }
    fclose(f);
    return n;
}

int main(int argc, char **argv)
{
    const char *starts = NULL, *path = argv[1], *teacher = NULL;
    int goal = 16;
    double minutes = 0, save_every = 30, gigabytes = 2, settle_for = 0;
    const char *tables_path = NULL;
    int ask = 0;
    for (int i = 2; i + 1 < argc; i += 2) {
        const char *k = argv[i], *v = argv[i + 1];
        if (!strcmp(k, "--goal")) goal = atoi(v);
        else if (!strcmp(k, "--starts")) starts = v;
        else if (!strcmp(k, "--from")) from = atoi(v);
        else if (!strcmp(k, "--minutes")) minutes = atof(v);
        else if (!strcmp(k, "--every")) every = atoi(v);
        else if (!strcmp(k, "--save")) save_every = atof(v);
        else if (!strcmp(k, "--test")) ask = atoi(v);
        else if (!strcmp(k, "--look")) look = atoi(v);
        else if (!strcmp(k, "--threads")) threads = atoi(v);
        else if (!strcmp(k, "--alpha")) alpha = atof(v);
        else if (!strcmp(k, "--settle")) settle_for = atof(v);
        else if (!strcmp(k, "--lambda")) lambda = atof(v);
        else if (!strcmp(k, "--five")) most_five = atoi(v);
        else if (!strcmp(k, "--tables")) gigabytes = atof(v);
        else if (!strcmp(k, "--keep-tables")) tables_path = v;
        else if (!strcmp(k, "--teacher")) teacher = v;
        else if (!strcmp(k, "--trust")) trust = atof(v);
        else if (!strcmp(k, "--head-start")) head_start = atof(v);
        else return fprintf(stderr, "unknown option %s\n", k), 2;
    }
    if (argc < 4 || !starts || threads < 1 || threads > 64)
        return fprintf(stderr, "usage: chain NET --starts BOARDS --from N (--minutes N | --test N --look N)\n"), 2;
    setvbuf(stdout, NULL, _IOLBF, 0);
    build_rows();
    build_chain_rows();
    if (gigabytes > 0) {
        lowest[SIX] = highest[SIX] = goal - 6;
        lowest[FIVE] = goal - 6, highest[FIVE] = goal - 6 <= most_five ? goal - 6 : 0;
        lowest[SEVEN] = 1, highest[SEVEN] = 0;
        if (!make_room(gigabytes))
            return fprintf(stderr, "no room for the tables\n"), 1;
        make_tables(threads, tables_path);
        known = by_table;
    }
    build_road(R, goal, true);
    R->from = from;
    for (int w = 0; w < CHAINS; w++)
        pool[w] = malloc(POOL * sizeof *pool[w]), pool_real[w] = malloc(POOL * sizeof *pool[w]);
    int n = read_starts(starts);
    if (!held || !pooled[from])
        return fprintf(stderr, "no boards with %d in place in %s\n", from, starts), 1;
    int found = read_road(R, path);
    for (int w = 0; w <= longest(R); w++)
        share[w] = sqrtf(R->sets[w].tab / (float)R->sets[longest(R)].tab);
    if (found < 0)
        return fprintf(stderr, "%s is damaged, or for another goal\n", path), 1;
    front = found ? R->from + 1 : longest(R) + 1; /* those from there on have learned */
    R->from = from < R->from ? from : R->from;
    printf("%d boards with %d in place, %d of them for the tests; %s\n", n, from, held, found ? "carrying on" : "a new network");
    if (ask) {
        double t = now();
        float p = test(ask);
        printf("%.2f%% of %d games (%.0f s, looking %d ahead); in place:", 100 * p, ask, now() - t, look);
        for (int w = from + 1; w <= longest(R); w++)
            printf(" %d: %.1f%%", w, 100.0 * got[w] / ask);
        printf("\n");
        return 0;
    }
    if (front > from && teacher) {
        build_sets(STAGES, NSTAGES);
        tests = calloc(KEEP_TESTS + 1, sizeof *tests);
        samples = malloc(SAMPLES * sizeof *samples);
        if (read_net(teacher) < 1)
            return fprintf(stderr, "can't read %s\n", teacher), 1;
    }
    double start = now(), saved = start, settles = -1; /* when it started to settle */
    const float full = alpha;
    float best = 0;
    struct sigaction act = {.sa_handler = end_now};
    sigaction(SIGTERM, &act, NULL);
    for (long total = 0; now() - start < minutes * 60 && !ending;) {
        pthread_t t[64];
        if (front > from && (front > longest(R) || stage_moves[front] >= head_start * 1e6)) {
            front--;
            if (teacher && pooled[front])
                start_stage(front, t);
            if (front == from && teacher) /* it isn't needed any more */
                munmap(cells, ncells * sizeof *cells);
        }
        double t0 = now();
        if (settles >= 0)
            alpha = full * powf(1 / 30.0f, fmin(1, (t0 - settles) / (settle_for * 60)));
        stopping = false;
        on_all(practise, t);
        while (now() - t0 < every && now() - start < minutes * 60 && !ending && !(front > from && stage_moves[front] >= head_start * 1e6))
            usleep(100000);
        stopping = true;
        for (int i = 0; i < threads; i++)
            pthread_join(t[i], NULL);
        double spent = now() - t0;
        set_scales();
        long m = atomic_exchange(&moves_made, 0);
        total += m;
        printf("%5.1f min, %6.0f million moves (%.0f thousand a second), practice:", (now() - start) / 60, total / 1e6, m / spent / 1e3);
        for (int w = from; w <= longest(R); w++) {
            long s = atomic_exchange(&started[w], 0), g = atomic_exchange(&done_from[w], 0);
            double e = atomic_exchange(&worth[w], 0) / 1e9;
            long k = atomic_exchange(&to_table[w], 0);
            printf(" %d:%.0f", w, s ? 100.0 * g / s : 0);
            if (k)
                printf("(%.0f)", 100.0 * k / s);
            printf("/%.2f%%", s ? 100 * e / s : 0);
        }
        const float score = test(2000);
        printf(" | test %.2f%%", 100 * score);
        for (int w = from + 1; w <= longest(R); w++)
            printf(" %.0f", 100.0 * got[w] / ntest);
        printf(settles >= 0 ? ", settling (%.3f)\n" : "\n", alpha);
        const double left = minutes * 60 - (now() - start), last = settle_for * 60;
        if (settles < 0 && last > 0 && (left <= last || (left <= 2 * last && score > best))) {
            settles = now();
            minutes = (settles - start) / 60 + settle_for;
        }
        best = fmaxf(best, score);
        if (now() - saved > save_every * 60 || now() - start >= minutes * 60 || ending) {
            if (!write_road(R, path))
                perror(path);
            saved = now();
        }
    }
    return 0;
}
