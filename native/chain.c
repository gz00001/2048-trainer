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
 *            every --save minutes (default 30)
 * --test     no training: this many games for each length of the chain, looking --look tiles ahead (default 0)
 * --threads  default 4
 *
 * --teacher  a network of train.c. A new network knows nothing and would never get anywhere, so this one plays the
 *            first --lessons million moves (default 10) of every stage, and the new one watches and learns from them
 * --head-start  how many million moves the later stages are ahead of the earlier ones (default 15)
 *
 * The report says for each stage in how many of its practice games the chain got longer, and what their ends were
 * worth on average: the chance to get from there to the goal.
 */
#define _GNU_SOURCE
#include "chain.h"
#include "ends.h"
#include "net.h"
#include <pthread.h>
#include <stdatomic.h>
#include <time.h>
#include <unistd.h>

#define LONGEST 40000
#define POOL 65536

static road_t road, *const R = &road;
static int threads = 4, from = 5, look, every = 60;
static float alpha = 1, lambda = 0.5;
static u64 *pool[CHAINS], *pool_real[CHAINS]; /* the same boards with their real tiles, for the teacher */
static bool teaching;
static _Atomic u32 pooled[CHAINS];
static int held; /* boards of --starts kept apart for the tests */
static u64 *tests_at;
static atomic_bool stopping;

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
 * learn is what the boards it leaves behind are worth. At first the teacher plays: a stage that knows nothing would
 * never get to its end. */
static int most_five = 9; /* the highest T with a table for five in place: they take the most memory */
static double head_start = 15, lessons = 10;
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

static void *practise(void *arg)
{
    u64 rng = (u64)(intptr_t)arg * 0x9E3779B97F4A7C15ULL ^ (u64)(now() * 1e6), *boards = malloc(LONGEST * sizeof *boards);
    while (!atomic_load_explicit(&stopping, memory_order_relaxed)) {
        int first = longest(R), n = 0;
        while (first > from && (stage_moves[first] >= head_start * 1e6 || !pooled[first]))
            first--;
        /* of two stages the one that is further behind: a game of an early stage takes a hundred times as long */
        int w = first + next_random64(&rng) % (longest(R) - first + 1), other = first + next_random64(&rng) % (longest(R) - first + 1);
        if (stage_moves[other] * share[w] < stage_moves[w] * share[other])
            w = other;
        u32 have = pooled[w] < POOL ? pooled[w] : POOL;
        if (!have) {
            stage_moves[w] += 1000;
            continue;
        }
        have = next_random64(&rng) % have;
        u64 b = pool[w][have], real = pool_real[w][have];
        const bool teacher = teaching && stage_moves[w] < lessons * 1e6;
        float end = 0;
        while (n < LONGEST) {
            u64 next = 0, after[4];
            int nw = DONE, d;
            float left = 1;
            if (teacher) {
                u64 real_after = real;
                d = teacher_choose(real, &real_after);
                if (d >= 0) {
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
            if (nw == DONE) {
                end = left;
                atomic_fetch_add_explicit(&done_from[w], 1, memory_order_relaxed);
                break;
            }
            b = spawn_fast(next, &rng);
            real |= b ^ next;
            if (nw > w) {
                u32 ix[LOOKUPS];
                float exact = known(R, next, nw);
                chain_look_up(R, next, nw, ix);
                end = as_chance(R, chain_sum(R, ix), nw);
                add_to_pool(nw, b, real, &rng);
                if (exact > end) {
                    end = exact;
                    atomic_fetch_add_explicit(&to_table[w], 1, memory_order_relaxed);
                }
                end *= left;
                /* as a part of the scale the stage behind it has, or of 1 for a table's chance */
                atomic_fetch_add_explicit(&parts[w][(int)(sqrtf(end) * PARTS)], 1, memory_order_relaxed);
                atomic_fetch_add_explicit(&done_from[w], 1, memory_order_relaxed);
                break;
            }
            boards[n++] = next;
        }
        learn(boards, w, n, end < R->scale[w] ? end / R->scale[w] : 1, &rng);
        atomic_fetch_add_explicit(&started[w], 1, memory_order_relaxed);
        atomic_fetch_add_explicit(&stage_moves[w], n, memory_order_relaxed);
        atomic_fetch_add_explicit(&moves_made, n, memory_order_relaxed);
        atomic_fetch_add_explicit(&worth[w], (long)(end * 1e9f), memory_order_relaxed);
    }
    free(boards);
    return NULL;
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
static void on_all(void *(*work)(void *), pthread_t *t)
{
    for (intptr_t i = 0; i < threads; i++)
        pthread_create(&t[i], NULL, work, (void *)(i + 1));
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
    double minutes = 0, save_every = 30, gigabytes = 2;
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
        else if (!strcmp(k, "--lambda")) lambda = atof(v);
        else if (!strcmp(k, "--five")) most_five = atoi(v);
        else if (!strcmp(k, "--tables")) gigabytes = atof(v);
        else if (!strcmp(k, "--keep-tables")) tables_path = v;
        else if (!strcmp(k, "--teacher")) teacher = v;
        else if (!strcmp(k, "--lessons")) lessons = atof(v);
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
    if (found > 0)
        head_start = 0;
    if (found < 0)
        return fprintf(stderr, "%s is damaged, or for another goal\n", path), 1;
    if (found && from < R->from)
        head_start = 15; /* the stages in front are new */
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
    if (teacher && !found) {
        build_sets(STAGES, NSTAGES);
        tests = calloc(KEEP_TESTS + 1, sizeof *tests);
        if (read_net(teacher) < 1)
            return fprintf(stderr, "can't read %s\n", teacher), 1;
        teaching = true;
    }
    double start = now(), saved = start;
    for (long total = 0; now() - start < minutes * 60;) {
        pthread_t t[64];
        double t0 = now();
        stopping = false;
        on_all(practise, t);
        while (now() - t0 < every && now() - start < minutes * 60)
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
        printf(" | test %.2f%%", 100 * test(2000));
        for (int w = from + 1; w <= longest(R); w++)
            printf(" %.0f", 100.0 * got[w] / ntest);
        printf("\n");
        if (now() - saved > save_every * 60 || now() - start >= minutes * 60) {
            if (!write_road(R, path))
                perror(path);
            saved = now();
        }
    }
    return 0;
}
