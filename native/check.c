/*
 * Checks engine.h and endgame.h against slow, obvious versions of the same things and against numbers from src/core, and
 * that what the trainer saves comes back.
 *   gcc -O2 -mcpu=native -fno-strict-aliasing -o check check.c -lpthread -lm && ./check
 */
#include "endgame.h"
#include "net.h"
#include <limits.h>
#include <signal.h>
#include <sys/resource.h>

#define OK(what, ...)                                    \
    do {                                                 \
        if (!(what)) {                                   \
            printf("line %d: ", __LINE__);               \
            printf(__VA_ARGS__);                         \
            printf("\n");                                \
            exit(1);                                     \
        }                                                \
    } while (0)

static u64 seed = 12345;
static int at(u64 b, int k) { return b >> 4 * k & 15; }

/* a board like those of a real game: many small tiles, few large ones, some empty cells */
static u64 some_board(int largest)
{
    u64 b = 0;
    for (int k = 0; k < 16; k++) {
        u64 z = next_random64(&seed);
        int v = z % 5 ? (int)(z >> 8 & 7) : (int)((z >> 8) % (largest + 1));
        b |= (u64)(v > largest ? largest : v) << 4 * k;
    }
    return b;
}

/* one move, cell by cell */
static u64 slow_move(u64 b, int d, int *score)
{
    u64 out = 0;
    *score = 0;
    for (int line = 0; line < 4; line++) {
        int cell[4], v[4], m = 0;
        for (int i = 0; i < 4; i++) /* from the side the tiles move to */
            cell[i] = d == UP ? i * 4 + line : d == DOWN ? (3 - i) * 4 + line : d == LEFT ? line * 4 + i : line * 4 + 3 - i;
        for (int i = 0; i < 4; i++)
            if (at(b, cell[i]))
                v[m++] = at(b, cell[i]);
        for (int i = 0, o = 0; i < m; i++, o++) {
            int x = v[i];
            if (i + 1 < m && v[i + 1] == x) {
                *score += 2 << x;
                x = x < 15 ? x + 1 : 15;
                i++;
            }
            out |= (u64)x << 4 * cell[o];
        }
    }
    return out;
}

static void check_moves(void)
{
    for (int n = 0; n < 300000; n++) {
        u64 b = some_board(15), after[4];
        int reward[4];
        all_moves(b, after, reward);
        for (int d = 0; d < 4; d++) {
            int score;
            u64 out = slow_move(b, d, &score);
            OK(after[d] == out, "move %d of %016llx gives %016llx, not %016llx", d, (long long)b, (long long)after[d], (long long)out);
            OK(reward[d] == (out == b ? -1 : score), "move %d of %016llx scores %d", d, (long long)b, reward[d]);
        }
        int top = max_tile(b);
        OK(level(b) == (top < 12 ? 0 : top - 11), "level of %016llx is %d", (long long)b, level(b));
        for (int k = 0; k < 16; k++)
            OK((empty_cells(b) >> 4 * k & 15) == (at(b, k) == 0), "empty cells of %016llx", (long long)b);
    }
}

/* the same seeds, numbers and games as src/core */
static void check_games(void)
{
    static const struct {
        int score, moves;
        u64 end;
    } games[] = {{3304, 274, 0x4578245213462151}, {2540, 217, 0x4568145221251232}, {1520, 160, 0x4564347223541212}};
    OK(mix_seed(20481, 7, 0) == 2966191754 && mix_seed(20481, 7, 1999) == 2966190405, "seeds");
    u32 s = mix_seed(20481, 7, 0);
    OK(next_random(&s) == 4291017081 && next_random(&s) == 2179426396 && next_random(&s) == 814978977, "random numbers");
    for (int i = 0; i < 3; i++) { /* always the first move that works: left, down, right, up */
        s = mix_seed(20481, 7, i);
        u64 b = spawn(spawn(0, &s), &s), after[4];
        int score = 0, moves = 0, reward[4], d;
        for (;;) {
            all_moves(b, after, reward);
            for (d = 3; d >= 0 && reward[d] < 0; d--)
                ;
            if (d < 0)
                break;
            score += reward[d];
            moves++;
            b = spawn(after[d], &s);
        }
        OK(score == games[i].score && moves == games[i].moves && b == games[i].end, "game %d ends with %d points after %d moves", i, score, moves);
    }
}

static void check_look_up(void)
{
    static const int pattern[LARGE + SMALL][6] = {{0, 1, 2, 3, 4, 5}, {4, 5, 6, 7, 8, 9}, {0, 1, 2, 4, 5, 6}, {4, 5, 6, 8, 9, 10}, {0, 1, 2, 5, 6, 9}, {0, 1, 4, 5, 6, 7}, {0, 1, 5, 6, 7, 10}, {1, 2, 3, 5, 6, 9},
        {3, 2, 1, 0}, {7, 6, 5, 4}, {5, 4, 1, 0}, {6, 5, 2, 1}, {10, 9, 6, 5}};
    for (int n = 0; n < 100000; n++) {
        static const int largest[] = {11, 12, 13, 14, 15};
        u64 b = some_board(largest[n % 5]);
        int top = max_tile(b), s = 0;
        while (s + 1 < nsets && top >= sets[s + 1].from)
            s++;
        u32 ix[LOOKUPS];
        look_up(b, level(b), ix);
        for (int p = 0; p < LARGE + SMALL; p++) {
            u32 want[8], sum = 0, sum_want = 0;
            for (int turn = 0; turn < 8; turn++) {
                u64 i = 0;
                for (int k = 0; k < (p < LARGE ? 6 : 4); k++) {
                    int r = pattern[p][k] / 4, c = pattern[p][k] % 4;
                    if (turn & 4) {
                        int x = r;
                        r = c;
                        c = x;
                    }
                    if (turn & 1)
                        r = 3 - r;
                    if (turn & 2)
                        c = 3 - c;
                    i = i * (p < LARGE ? sets[s].base : 16) + at(b, r * 4 + c);
                }
                want[turn] = i + (p < LARGE ? sets[s].at + (u64)p * sets[s].tab : sets[s].small + (u64)(p - LARGE) * 65536);
                sum_want += want[turn] * 2654435761u;
            }
            for (int i = 0; i < 8; i++) {
                sum += ix[p * 8 + i] * 2654435761u;
                int found = 0;
                for (int j = 0; j < 8; j++)
                    found |= ix[p * 8 + i] == want[j];
                OK(found, "pattern %d of %016llx looks in the wrong place", p, (long long)b);
            }
            OK(sum == sum_want, "pattern %d of %016llx misses a turn", p, (long long)b);
        }
        /* turning the board changes the order, not the value */
        u32 other[LOOKUPS];
        look_up(transpose(flip(b)), level(b), other);
        u32 x = 0, y = 0;
        for (int i = 0; i < LOOKUPS; i++)
            x += ix[i] * 2654435761u, y += other[i] * 2654435761u;
        OK(x == y, "%016llx turned is another board", (long long)b);
    }
}

/* a board of a later stage starts with what the stage before knows about it */
static void check_inheritance(void)
{
    for (int n = 0; n < 20000; n++) {
        u64 b = some_board(14);
        u32 ix[LOOKUPS], old[LOOKUPS];
        int top = 0, fresh;
        for (int k = 0; k < 16; k++)
            top += at(b, k) == 14;
        if (max_tile(b) != 14 || top != 1)
            continue;
        u64 before = b; /* the same board while its largest tile was an 8192 */
        for (int k = 0; k < 16; k++)
            if (at(b, k) == 14)
                before -= 1ull << 4 * k;
        look_up(b, level(b), ix);
        look_up(before, level(before), old);
        float want = 0;
        for (int i = 0; i < LOOKUPS; i++)
            cells[old[i]].w = (float)(next_random64(&seed) >> 50) + 1; /* 0 would be: not learned */
        for (int i = 0; i < LOOKUPS; i++)
            want += cells[old[i]].w;
        float got = value(ix, &fresh);
        OK(fresh && fabsf(got - want) < 1, "%016llx is worth %f, not %f", (long long)b, got, want);
        inherit(ix);
        got = value(ix, &fresh);
        OK(!fresh && fabsf(got - want) < 1, "%016llx keeps %f, not %f", (long long)b, got, want);
        for (int i = 0; i < LOOKUPS; i++)
            cells[old[i]].w = cells[ix[i]].w = 0;
    }
}

/* against the same sums in full precision, on average over 30 tries because the compact numbers are rounded by chance */
static void check_learning(void)
{
    enum { TRIES = 30 };
    double size = 0, rate = 0, sum = 0, sum_want = 0;
    u32 ix[LOOKUPS];
    int fresh;
    look_up(0xFEDCBA9876543210, 4, ix); /* 16 different cells, so that no weight is looked up twice */
    for (int i = 0; i < LOOKUPS; i++)
        for (int j = 0; j < i; j++)
            OK(ix[i] != ix[j], "the board for this check looks up a weight twice");
    for (int try = 0; try < TRIES; try++) {
        double w[LOOKUPS] = {0}, e[LOOKUPS] = {0}, a[LOOKUPS] = {0};
        u64 z = next_random64(&seed), y = next_random64(&seed);
        uint32x4_t rnd = {(u32)z | 1, (z >> 32) | 1, (u32)y | 1, (y >> 32) | 1};
        for (int n = 0; n < 5000; n++) {
            /* errors that mostly cancel out, now and then a run of the same sign */
            float err = ((next_random64(&seed) >> 32) / 4294967296.0 - (n % 1000 < 100 ? 0.1 : 0.5)) * 2000;
            for (int i = 0; i < LOOKUPS; i++) {
                w[i] += 0.5 * err / LOOKUPS * (a[i] ? fabs(e[i]) / a[i] : 1);
                e[i] += err;
                a[i] += fabs(err);
            }
            float before = value(ix, &fresh), got = learn_board(cells, ix, err, 0.5f, &rnd);
            OK(fabs(value(ix, &fresh) - before - got) < 0.1, "says it moved %f, moved %f", got, value(ix, &fresh) - before);
        }
        for (int i = 0; i < LOOKUPS; i++) {
            cell_t *c = &cells[ix[i]];
            u32 bits = (u32)c->a << 16;
            float x;
            memcpy(&x, &bits, 4);
            size += (x / a[i] - 1) / LOOKUPS / TRIES;
            rate += (c->r / 32767.0 - e[i] / a[i]) / LOOKUPS / TRIES;
            sum += c->w;
            sum_want += w[i];
            *c = (cell_t){0, 0, 0};
        }
    }
    OK(fabs(size) < 0.005, "sizes are off by %f on average", size);
    OK(fabs(rate) < 0.001, "learning rates are off by %f on average", rate);
    OK(fabs(sum / sum_want - 1) < 0.01, "the value reaches %f, not %f", sum, sum_want);
}

/* The network's own move, for play and for practice. With tiles of 16384 and up both have to see the same halved board, or a
 * move that makes such a tile seems to be worth far more or less than it is. */
static void check_network_move(void)
{
    for (int n = 0; n < 200000; n++) {
        int which[4] = {0};
        const u64 b = some_board(n % 16);
        u64 after[4];
        int reward[4], best = -1, fresh;
        float top = 0, v[4];
        u32 ix[4][LOOKUPS];
        all_moves(b, after, reward);
        for (int d = 0; d < 4; d++)
            if (reward[d] >= 0) {
                const u64 small = halved_fast(after[d], &which[d]);
                int halved = 0; /* the tiles that were, from a 128 up */
                for (int k = 0; k < 16; k++)
                    if (at(small, k) != at(after[d], k))
                        halved |= 1 << at(after[d], k) >> 7;
                OK(which[d] == halved && !which[d] == (small == after[d]), "%016llx: %x", (long long)after[d], which[d]);
                look_up(small, level(after[d]), ix[d]); /* large boards have weights of their own */
                u32 seen[LOOKUPS];
                OK(see(after[d], seen) == which[d] && !memcmp(seen, ix[d], sizeof seen), "%016llx has other weights", (long long)after[d]);
                if (which[d])
                    tall[which[d]].w = (float)(next_random64(&seed) % 20000) - 10000;
            }
        for (int d = 0; d < 4 && n % 4 == d; d++) /* some of the weights know something */
            for (int i = 0; i < LOOKUPS && reward[d] >= 0; i++)
                cells[ix[d][i]].w = (float)(next_random64(&seed) % 1000) - 400;
        for (int d = 0; d < 4; d++) {
            if (reward[d] < 0)
                continue;
            v[d] = reward[d] + value(ix[d], &fresh) + tall[which[d]].w;
            if (best < 0 || v[d] > top)
                top = v[d], best = d;
        }
        const int got = network_move(after, reward);
        OK(got == best, "%016llx: move %d, not %d", (long long)b, got, best);
        for (int d = 0; d < 4 && n % 4 == d; d++)
            for (int i = 0; i < LOOKUPS && reward[d] >= 0; i++)
                cells[ix[d][i]] = (cell_t){0, 0, 0};
    }
    memset(tall, 0, sizeof tall);
}

/* The endgame tables against the same chances worked out the slow way: for making 8 and 16, where that is quick, and
 * for every board that can come up. */
static float *slow_known[SHAPES];
static float slow_chance(u64 b, int T, int shape);

/* Is there a T beside the last cell in place, to its right or below it? */
static bool slow_beside(u64 b, int T, int shape) { return at(b, IN_PLACE(shape)) >= T || at(b, IN_PLACE(shape) + 3) >= T; }
/* the chance that one gets there with one more tile on the board, while the large ones stay where they are */
static float slow_finish(u64 b, int T, int shape)
{
    double sum = 0;
    int empty = 0;
    if (slow_beside(b, T, shape))
        return 1;
    for (int k = 0; k < 16; k++) {
        if (at(b, k))
            continue;
        empty++;
        for (int tile = 1; tile <= 2; tile++) {
            bool can = false;
            for (int d = 0; d < 4; d++) {
                int score;
                u64 after = slow_move(b | (u64)tile << 4 * k, d, &score);
                bool still = slow_beside(after, T, shape);
                for (int c = 0; c < IN_PLACE(shape); c++)
                    still &= at(after, c) == at(b, c);
                can |= still;
            }
            sum += can * (tile == 1 ? 0.9 : 0.1);
        }
    }
    return empty ? sum / empty : 0;
}
/* after a move that left every large tile where it belongs */
static float slow_home(u64 b, int T, int shape)
{
    int made = 0;
    for (int c = IN_PLACE(shape); c < 16; c++)
        made += at(b, c) >= T;
    if (!made)
        return slow_chance(b, T, shape);
    if (shape != FIVE)
        return slow_finish(b, T, shape);
    /* the first of two; six are in place now */
    return made == 1 && at(b, 5) == T ? slow_chance((b & ~FIXED[SIX]) | STAND_IN[SIX], T, SIX) : 0;
}
/* the best move from a full board. If `away`, large tiles are out of place, and only a move that puts all back counts. */
static float slow_best(u64 full, int T, int shape, bool away)
{
    float best = 0;
    for (int d = 0; d < 4; d++) {
        int score, empty = 0;
        u64 after = slow_move(full, d, &score);
        bool home = true;
        double sum = 0;
        if (after == full)
            continue;
        for (int c = 0; c < IN_PLACE(shape); c++)
            home &= at(after, c) == at(STAND_IN[shape], c);
        if (!home && shape == FIVE) { /* or as in a mirror: not with more of them, where the smallest would be elsewhere */
            u64 m = 0;
            home = true;
            for (int c = 0; c < 16; c++)
                m |= (u64)at(after, c ^ 3) << 4 * c;
            for (int c = 0; c < IN_PLACE(shape); c++)
                home &= at(m, c) >= 11;
            if (home)
                after = (m & ~FIXED[shape]) | STAND_IN[shape];
        }
        if (home)
            sum = slow_home(after, T, shape), empty = 1;
        else if (!away)
            for (int k = 0; k < 16; k++)
                if (!at(after, k)) {
                    empty++;
                    sum += 0.9 * slow_best(after | 1ull << 4 * k, T, shape, true) + 0.1 * slow_best(after | 2ull << 4 * k, T, shape, true);
                }
        best = empty && sum / empty > best ? sum / empty : best;
    }
    return best;
}
static float slow_chance(u64 b, int T, int shape)
{
    const int in_place = IN_PLACE(shape);
    int i = 0;
    for (int k = in_place; k < 16; k++)
        i = i * T + at(b, k);
    float *known = &slow_known[shape][i];
    if (*known)
        return *known - 1;
    double sum = 0;
    int empty = 0;
    for (int k = 0; k < 16; k++) {
        if (at(b, k))
            continue;
        empty++;
        for (int tile = 1; tile <= 2; tile++) {
            float best = slow_best(b | (u64)tile << 4 * k, T, shape, false);
            sum += best * (tile == 1 ? 0.9 : 0.1);
        }
    }
    *known = 1 + (empty ? sum / empty : 0);
    return *known - 1;
}
/* Not every board is in a table: once a move is a sure thing, nobody looks at the others. So for every board that is
 * there, compare its chance, and also the one that follows from the best moves by the table after every new tile.
 * Returns how many are there. */
static int compare_tables(int shape, int T, int *likely)
{
    u64 rng = 1, all = pow8[T] * (shape == FIVE ? T * T * T : shape == SIX ? T * T : T);
    int there = 0;
    slow_known[FIVE] = calloc(pow8[T] * T * T * T, sizeof(float));
    slow_known[SIX] = calloc(pow8[T] * T * T, sizeof(float));
    slow_known[SEVEN] = calloc(pow8[T] * T, sizeof(float));
    if (T >= lowest[FIVE] && T <= highest[FIVE]) /* also leads to boards with six in place */
        slow_chance(STAND_IN[FIVE], T, FIVE);
    slow_chance(STAND_IN[shape], T, shape);
    for (u64 i = 0; i < all; i++) {
        if (!slow_known[shape][i])
            continue;
        u64 b = STAND_IN[shape], x = i;
        for (int k = 15; k >= IN_PLACE(shape); k--, x /= T)
            b |= x % T << 4 * k;
        if (!find(key(b, T, shape)))
            continue;
        there++;
        float want = slow_known[shape][i] - 1, got = chance(b, T, shape, &rng), sum = 0;
        OK(fabsf(got - want) < 0.002f, "%s, making %d: %016llx has a chance of %f, not %f", SHAPE_NAME[shape], 1 << T, (long long)b, got, want);
        *likely += got >= 0.7f;
        if (*likely < 0) /* not all boards that follow are there any more */
            continue;
        for (u64 e = empty_cells(b); e; e &= e - 1)
            for (int tile = 1; tile <= 2; tile++) {
                u64 after[4];
                int reward[4];
                float best = 0;
                all_moves(b | (e & -e) * tile, after, reward);
                for (int d = 0; d < 4; d++)
                    if (reward[d] >= 0 && !at_home(&after[d], shape))
                        best = fmaxf(best, trip(after[d], T, shape, trips, &rng));
                    else if (reward[d] >= 0)
                        best = fmaxf(best, at_least(after[d], T) & ~FIXED[shape] ? made(after[d], T, shape, &rng) : chance(after[d], T, shape, &rng));
                sum += best * (tile == 1 ? 0.9f : 0.1f) / __builtin_popcountll(empty_cells(b));
            }
        OK(fabsf(sum - want) < 0.002f, "%s, making %d: the best moves from %016llx have a chance of %f, not %f", SHAPE_NAME[shape], 1 << T, (long long)b, sum, want);
    }
    free(slow_known[FIVE]);
    free(slow_known[SIX]);
    free(slow_known[SEVEN]);
    return there;
}
static int compare_all(int *likely)
{
    int there = 0;
    for (int shape = 0; shape < SHAPES; shape++)
        for (int T = lowest[shape]; T <= highest[shape]; T++)
            there += compare_tables(shape, T, likely);
    return there;
}
static void check_tables(void)
{
    lowest[FIVE] = highest[FIVE] = lowest[SIX] = 3, highest[SIX] = lowest[SEVEN] = highest[SEVEN] = 4;
    hopeless = 0;
    OK(make_room(0.03), "no room for the small tables");
    build_tables(4, false);
    OK(!no_room, "%lld boards didn't fit", (long long)no_room);
    int likely = 0, there = compare_all(&likely), left;
    long long all = boards_kept;
    OK(there == all && there > 10000, "%lld boards, but %d are found", all, there);
    prune(0.7f);
    OK(boards_kept == likely && likely < there, "keeps %lld of the %d likely boards", (long long)boards_kept, likely);
    left = compare_all(&(int){INT_MIN});
    OK(left == likely, "%d of the %d likely boards are found", left, likely);
    munmap(buckets, nbuckets * sizeof *buckets);

    /* So full that some boards end up in the bucket after their own. As chance has it, a few find both buckets full, as
     * in the real tables (0.04% there): no more than one in 1,000. Which thread comes first changes both numbers a bit. */
    OK(make_room(1.75 * all / SLOTS * sizeof *buckets / (1 << 30)), "no room for tight tables");
    build_tables(4, false);
    int guests = 0;
    for (u64 i = 0; i < nbuckets; i++)
        for (int j = 0; j < buckets[i].used; j++)
            guests += buckets[i].mid[j] >> 3 & 1;
    OK(guests > 5 && no_room <= all / 1000, "%lld boards, %d of them in the next bucket, %lld without room", all, guests, (long long)no_room);
    prune(0); /* forgets none, but may move some back */
    there = compare_all(&(int){INT_MIN}); /* the boards that didn't fit leave holes in what follows from the others */
    OK(there == boards_kept, "loses %lld boards in the next bucket", boards_kept - there);

    /* the same from a file, but not if it has other tables in it or isn't whole */
    const char *path = "check.tables";
    OK(!use_tables(path), "reads tables that aren't there");
    OK(save_tables(path), "can't write %s", path);
    highest[SIX]++;
    OK(!use_tables(path), "takes other tables for its own");
    highest[SIX]--;
    OK(use_tables(path), "can't read its own tables");
    OK(compare_all(&(int){INT_MIN}) == there, "the tables in the file are others");
    munmap(buckets, nbuckets * sizeof *buckets);
    OK(!truncate(path, 5000) && !use_tables(path), "takes half a file");
    unlink(path);
    lowest[FIVE] = 8, highest[FIVE] = 10, lowest[SIX] = 7, highest[SIX] = lowest[SEVEN] = highest[SEVEN] = 10;
    OK(!make_room(0.01), "takes too little room for telling boards apart");

    for (int n = 0; n < 100000; n++) {
        u64 b = some_board(15);
        int T = 1 + n % 15;
        for (int k = 0; k < 16; k++)
            OK((at_least(b, T) >> 4 * k & 15) == (at(b, k) >= T ? 8 : 0), "cells of at least %d in %016llx", T, (long long)b);
    }
    OK(messy(0x5566, 9, FIVE) && messy(0x555, 10, FIVE) && !messy(0x5566, 8, FIVE) && !messy(0x5564, 9, FIVE) && !messy(0x44335678, 10, FIVE) && !messy(0x5566, 10, SIX), "messy boards");
}

/* what is saved comes back, and a damaged file or a full card does no harm */
static size_t learned(void)
{
    size_t n = 0;
    for (size_t i = 0; i < ncells; i++)
        n += cells[i].w != 0 || cells[i].a || cells[i].r;
    return n;
}
static float size_of(const cell_t *c)
{
    float x;
    memcpy(&x, &(u32){(u32)c->a << 16}, 4);
    return x;
}
/* best.net must become the best of the saved networks, also when a record in between was never saved */
static void check_best(void)
{
    static const struct {
        double avg;
        int record;
        bool saved, better;
    } rounds[] = {{100, 1, true, true}, {300, 1, false, false}, {200, 0, true, true}, {150, 0, true, false}, {200, 0, true, false}, {250, 0, true, true}, {400, 1, true, true}};
    static test_t some[8];
    tests = some;
    tests_made = 0;
    OK(!beats_kept(), "nothing is tested yet");
    for (int i = 0; i < 7; i++) {
        tests[tests_made++] = (test_t){.avg = rounds[i].avg, .round = i, .best = rounds[i].record};
        if (!rounds[i].saved)
            continue;
        OK(beats_kept() == rounds[i].better, "round %d: is it the best of the saved ones?", i);
        if (rounds[i].better)
            tests[i].best |= KEPT;
        OK(!beats_kept(), "round %d, saved a second time", i);
        OK((tests[i].best & RECORD) == rounds[i].record, "round %d: a record or not", i);
    }
    tests_made = 0;
}
/* Once networks are tested looking ahead before they are saved, that decides: the newest one, unless it is clearly worse
 * than the last few. One lucky test must not stand in the way of every network after it. */
static void check_best_ahead(void)
{
    static const struct { double avg, err; bool good; } saves[] = {
        {480, 8, false}, /* the first: nothing to compare with but the plain tests, and there an older one was better */
        {473, 8, true},  /* within the error */
        {492, 8, true},  /* a lucky one */
        {478, 8, true},  /* no worse than the three before it, though worse than that one */
        {479, 8, true}, {481, 8, true},
        {470, 8, false}, /* 481 +- 4 before it */
        {487, 8, true}};
    static test_t some[20];
    tests = some;
    tests_made = 0;
    tests[tests_made++] = (test_t){.avg = 407, .best = RECORD | KEPT};
    for (int i = 0; i < 8; i++) {
        tests[tests_made++] = (test_t){.avg = 390 - i};
        OK(last_plain() == &tests[tests_made - 1], "the last test is one that doesn't look ahead");
        OK(!beats_kept(), "save %d: the plain test isn't better", i);
        tests[tests_made++] = (test_t){.avg = saves[i].avg, .err = saves[i].err, .best = LOOKED};
        OK(last_plain() == &tests[tests_made - 2], "that is still the last one");
        OK(worth_keeping() == saves[i].good, "save %d: should it become the best network?", i);
        if (saves[i].good)
            tests[tests_made - 2].best |= KEPT;
    }
    tests_made = 0;
}

static void check_files(void)
{
    enum { N = 100000 };
    static u32 where[N], along[2][N];
    static cell_t was[N], road_was[2][N];
    static const int ROADS[] = {10, 15};
    static const char file[] = "check.net";
    size_t n = 0;
    for (int i = 0; i < N; i++) {
        /* the first and the last one, some alone, some in a row */
        where[i] = i == 0 ? 0 : i == 1 ? ncells - 1 : i % 10 ? where[i - 1] + 1 : next_random64(&seed) % (ncells - 100);
        if (i == 2)
            where[i] = 4095;
        cell_t *c = &cells[where[i]];
        if (c->a)
            continue;
        u64 z = next_random64(&seed);
        float size = exp2f((z & 1023) / 1023.0f * 50), w = ((z >> 10 & 0xffffff) / 8388608.0f - 1) * 60000;
        u32 bits;
        memcpy(&bits, &size, 4);
        *c = (cell_t){w, bits >> 16, (int16_t)((int)(z >> 40 & 0xffff) % 65535 - 32767)};
        n++;
    }
    for (int i = 0; i < N; i++)
        was[i] = cells[where[i]];
    /* Two roads, the second one still without its first stages. A weight is kept if it isn't what it started with, also
     * when its errors happen to add up to nothing (r is 0), as those of a well-trained one can. */
    for (int r = 0; r < 2; r++) {
        road_t *R = build_road(ROADS[r], true);
        R->from = r ? 6 : FIRST;
        R->apart = 0.5f + r;
        for (int w = R->from; w <= longest(R); w++)
            R->scale[w] = 1.0f / w, R->rest[w] = r ? -0.01f * w : 0;
        for (int w = R->from; w <= longest(R) && r; w++) /* as a stage that starts to learn (late.h) */
            for (size_t i = R->sets[w].at, end = R->sets[w].small + (size_t)R->sets[w].small_tab * SMALL; i < end; i++)
                R->cells[i].w = R->rest[w];
        for (int i = 0; i < N; i++) {
            const u32 at = along[r][i] = i ? R->sets[R->from].at + next_random64(&seed) % (R->ncells - R->sets[R->from].at) : R->ncells - 1;
            const u64 z = next_random64(&seed);
            const float size = exp2f((z & 1023) / 1023.0f * 20 - 6);
            u32 bits;
            memcpy(&bits, &size, 4);
            int w = R->from;
            while (w < longest(R) && at >= R->sets[w + 1].at)
                w++;
            R->cells[at] = (cell_t){i % 4 ? ((z >> 10 & 0xffff) / 32768.0f - 1) * 15 : R->rest[w], bits >> 16, i % 4 > 1 ? (int16_t)((z >> 40 & 0x7fff) | 1) : 0};
        }
        for (int i = 0; i < N; i++)
            road_was[r][i] = R->cells[along[r][i]];
    }
    static cell_t tall_was[sizeof tall / sizeof *tall];
    for (size_t i = 1; i < sizeof tall / sizeof *tall; i += 1 + i % 3)
        tall[i] = (cell_t){-10.5f * i, 0x4000 + i, (int16_t)(100 - i)};
    memcpy(tall_was, tall, sizeof tall);
    tests = calloc(KEEP_TESTS + 1, sizeof *tests);
    tests[0] = (test_t){.at = 1, .avg = 1234.5, .best = 1};
    tests[1] = (test_t){.at = 2, .moves = 99, .avg = 1000.25, .round = 1, .reach = {1, 0.5}};
    tests_made = 2, round_now = 7, moves = 123456789012, games = 345, done_in_round = 6.5, unknown = 320000;
    u64 size = 0, again;
    OK(write_net(file, &size), "can't write %s: %s", file, strerror(errno));
    OK(size < n * 7 + 40000 * 530 + 2 * N * 540ll, "the file has %lld bytes for %zu weights", (long long)size, n);

    for (int round = 0; round < 2; round++) { /* loaded as it is, then after a save that failed halfway */
        if (round) {
            struct rlimit old, half = {size / 2, RLIM_INFINITY};
            getrlimit(RLIMIT_FSIZE, &old);
            half.rlim_max = old.rlim_max;
            signal(SIGXFSZ, SIG_IGN);
            setrlimit(RLIMIT_FSIZE, &half);
            OK(!write_net(file, &again) && errno == EFBIG, "didn't notice that the file isn't whole");
            setrlimit(RLIMIT_FSIZE, &old);
            OK(access("check.net.new", F_OK), "leaves half a file behind");
        }
        forget_all();
        OK(!learned() && roads[15]->from == CHAINS && roads[15]->scale[7] == 1 && !roads[15]->rest[7] && !roads[10]->cells[along[0][0]].a, "forgets everything");
        tests_made = round_now = 0, moves = games = 0, done_in_round = 0, unknown = 0;
        memset(tests, 0, 2 * sizeof *tests);
        OK(read_net(file, true) == 1, "can't read %s", file);
        OK(tests_made == 2 && round_now == 7 && moves == 123456789012 && games == 345 && done_in_round == 6.5 && unknown == 320000, "the counts are wrong");
        OK(tests[0].avg == 1234.5 && tests[0].best && tests[1].moves == 99 && tests[1].reach[1] == 0.5 && !tests[1].best, "the tests are wrong");
        for (int i = 0; i < N; i++) {
            const cell_t *c = &cells[where[i]], *o = &was[i];
            OK(c->w == o->w, "weight %u is %f, not %f", where[i], c->w, o->w);
            OK(fabsf(size_of(c) / size_of(o) - 1) < 0.14, "weight %u has seen errors of %g, not %g", where[i], size_of(c), size_of(o));
            OK(abs(c->r - o->r) < 280, "weight %u learns at %d, not %d", where[i], c->r, o->r);
        }
        OK(learned() == n, "%zu weights, not %zu", learned(), n);
        OK(!memcmp(tall, tall_was, sizeof tall), "the weights of the large tiles are wrong");
        for (int r = 0, fresh = 0; r < 2; r++, fresh = 0) {
            const road_t *R = roads[ROADS[r]];
            OK(R->from == (r ? 6 : FIRST) && R->apart == 0.5f + r && R->scale[6] == (r ? 1 / 6.0f : 1), "road %d starts with %d, %f, %f", r, R->from, R->apart, R->scale[6]);
            for (int i = 0; i < N; i++) {
                const cell_t *c = &R->cells[along[r][i]], *o = &road_was[r][i];
                int w = R->from;
                while (w < longest(R) && along[r][i] >= R->sets[w + 1].at)
                    w++;
                if (!o->r && in_steps(o->w) == in_steps(R->rest[w])) {
                    OK(c->w == R->rest[w] && !c->a, "road %d: a weight that nobody has learned is %f, not %f", r, c->w, R->rest[w]);
                    fresh++;
                    continue;
                }
                OK(fabsf(c->w - o->w) < 0.6f / FINE, "road %d: weight %u is %f, not %f", r, along[r][i], c->w, o->w);
                OK(fabsf(size_of(c) / size_of(o) - 1) < 0.14 && abs(c->r - o->r) < 280, "road %d: weight %u learns at %d, not %d", r, along[r][i], c->r, o->r);
            }
            OK(fresh > N / 5 && fresh < N / 3, "road %d: %d weights that nobody has learned", r, fresh);
        }
    }

    /* one wrong bit anywhere, or an end that is missing */
    for (int i = 0; i < 12; i++) {
        u64 at = i < 4 ? (u64[]){3, 60, size - 1, size - 9}[i] : next_random64(&seed) % size;
        FILE *f = fopen(file, "r+b");
        fseek(f, at, SEEK_SET);
        int byte = fgetc(f);
        fseek(f, at, SEEK_SET);
        fputc(byte ^ 1 << i % 8, f);
        fclose(f);
        OK(read_net(file, true) == -1, "didn't notice a wrong bit in byte %lld", (long long)at);
        if (i < 2)
            OK(!learned(), "keeps weights of a damaged file");
        f = fopen(file, "r+b");
        fseek(f, at, SEEK_SET);
        fputc(byte, f);
        fclose(f);
    }
    OK(read_net(file, true) == 1, "the file should be fine again");
    for (int i = 0; i < 3; i++) {
        OK(!truncate(file, i == 0 ? size - 1 : i == 1 ? size / 2 : 10), "can't cut the file");
        OK(read_net(file, true) == -1, "didn't notice that the end is missing");
    }
    /* files from before the large tiles had weights, and from before there were roads: without the number of them too, which
     * is 0 here */
    for (char kind = '2'; kind >= '1'; kind--) {
        forget_all();
        cells[where[0]] = was[0];
        cells[where[1]] = was[1]; /* in the set for a 32768, which wasn't for halved boards then */
        tall[300] = tall_was[1];
        OK(write_net(file, &size), "can't write it without roads");
        const size_t from = sizeof(header_t) + tests_made * sizeof *tests, end = size - sizeof tall - (kind == '1' ? 12 : 8);
        char *whole = malloc(size);
        FILE *old = fopen(file, "r+b");
        OK(old && fread(whole, 1, size, old) == size && fseek(old, 0, SEEK_SET) == 0, "can't read it back");
        OK(!memcmp(whole + from, tall, sizeof tall), "the weights of the large tiles aren't where they should be");
        memmove(whole + from, whole + from + sizeof tall, end - from);
        whole[7] = kind;
        file_t sum = {.buf = (unsigned char *)whole, .n = end};
        sum_piece(&sum);
        OK(fwrite(whole, 1, end, old) == end && fwrite(&sum.sum, 8, 1, old) == 1 && fclose(old) == 0 && !truncate(file, end + 8), "can't write the old file");
        free(whole);
        round_now = 0;
        OK(read_net(file, true) == 1 && round_now == 7 && roads[15]->from == CHAINS && cells[where[0]].w == was[0].w, "can't read a file of kind %c", kind);
        OK(!cells[where[1]].w && !cells[where[1]].a, "keeps weights that aren't for halved boards");
        OK(!tall[300].w && !tall[300].a, "large tiles have weights that aren't in the file");
    }
    forget_all();
    unlink(file);
    OK(read_net(file, true) == 0, "found a file that isn't there");
    OK(!learned(), "weights are left over");
    unknown = 0;
}

/* A network from before practice halved large tiles has other tables for boards with a 16384 or more. */
static void check_old_network(void)
{
    enum { N = 1000 };
    static u32 where[N];
    static cell_t was[N];
    for (int only = 0; only < 3; only++) { /* a large pattern, a small one, or all sorts */
        for (int i = 0; i < N; i++) {
            const set_t *S = &sets[next_random64(&seed) % nsets];
            const bool large = only == 2 ? i % 2 : !only;
            where[i] = large ? S->at + next_random64(&seed) % ((size_t)S->tab * LARGE) : S->small + next_random64(&seed) % (SMALL << 16);
            const float size = exp2f(next_random64(&seed) % 40);
            u32 bits;
            memcpy(&bits, &size, 4);
            cells[where[i]] = (cell_t){i + 1, bits >> 16, i - 500};
        }
        for (int i = 0; i < N; i++)
            was[i] = cells[where[i]];
        drop_unhalved(); /* nothing else may change */
        for (int i = 0; i < N; i++) {
            const cell_t *c = &cells[where[i]];
            int s = 0;
            while (s + 1 < nsets && (where[i] < sets[0].at ? where[i] >= sets[s + 1].small : where[i] >= sets[s + 1].at))
                s++;
            if (sets[s].from >= 14)
                OK(!c->w && !c->a && !c->r, "weight %u is still there", where[i]);
            else
                OK(!memcmp(c, &was[i], sizeof *c), "weight %u is %f, with errors of %g after %g", where[i], c->w, size_of(c), size_of(&was[i]));
        }
        forget_all();
    }
}

/* which road leads to the next tile that a board needs, and what that road gets to see */
static void check_roads(void)
{
    static const struct { u64 board; int goal; u64 seen; } on[] = {
        {0xedcb010203000000, 15, 0xedcb010203000000}, /* its own road */
        {0xfdcb010203000000, 15, 0xedcb010203000000}, /* another 16384 beside a 32768 */
        {0xfecb010203000000, 15, 0xedcb010203000000}, /* an 8192 beside 32768 16384 */
        {0xfedb010203000000, 15, 0xedcb010203000000}, /* a 4096 */
        {0xfecba10203000000, 15, 0xedcba10203000000}, /* a longer chain below the gap */
        {0xfed0a10203000000, 10, 0x9870610203000000}, /* too short for the road to a 32768: seven steps to the other one */
        {0xeecb010203000000, 0, 0},                   /* two that are about to merge */
        {0xfddb010203000000, 0, 0},
        {0xfdcbb10203000000, 0, 0},
        {0x9876010203000000, 10, 0x9876010203000000},
        {0xf987610203000000, 10, 0x9876510203000000}, /* nothing between the 32768 and a 512 */
        {0xa876010203000000, 10, 0x9876010203000000}, /* 1024 256 128 64: a 512 is next */
        {0xb876010203000000, 10, 0x9876010203000000}, /* the same after two steps */
        {0x0000000000000021, 0, 0},
    };
    const int before[] = {roads[10]->from, roads[15]->from};
    roads[10]->from = roads[15]->from = FIRST;
    for (size_t i = 0; i < sizeof on / sizeof *on; i++) {
        uint8_t cells16[16];
        u64 b = 0, want = 0;
        int length = 0, wanted_length = 0;
        bool pair;
        for (int k = 0; k < 16; k++)
            cells16[k] = on[i].board >> 4 * k & 15;
        const road_t *R = road_of(cells16, &b, &length);
        OK((R ? R->goal : 0) == on[i].goal, "%016llx is on the road to %d, not %d", (long long)on[i].board, R ? R->goal : 0, on[i].goal);
        if (!R)
            continue;
        for (int k = 0; k < 16; k++)
            OK(cells16[k] == (on[i].seen >> 4 * k & 15), "cell %d of %016llx is seen as %d", k, (long long)on[i].board, cells16[k]);
        for (int k = 0; k < 16; k++)
            cells16[k] = on[i].seen >> 4 * k & 15;
        wanted_length = chain_of(R, cells16, &want, &pair);
        OK(b == want && length == wanted_length, "%016llx is seen as %016llx", (long long)on[i].board, (long long)b);
    }
    roads[10]->from = before[0], roads[15]->from = before[1];
}

/* playing and learning for a while must make it better at the game */
static void check_progress(void)
{
    static u64 boards[20000];
    static float rewards[20000];
    double early = 0, late = 0;
    for (int game = 0; game < 1500; game++) {
        u64 b = spawn_fast(spawn_fast(0, &seed), &seed);
        int n = 0, score = 0;
        for (;;) {
            u64 after[4];
            int reward[4], best = -1, fresh;
            float top = 0;
            all_moves(b, after, reward);
            for (int d = 0; d < 4; d++) {
                if (reward[d] < 0)
                    continue;
                u32 ix[LOOKUPS];
                look_up(after[d], level(after[d]), ix);
                float v = reward[d] + value(ix, &fresh);
                if (best < 0 || v > top)
                    top = v, best = d;
            }
            if (best < 0)
                break;
            boards[n] = after[best];
            rewards[n++] = reward[best];
            score += reward[best];
            b = spawn_fast(after[best], &seed);
        }
        learn_game(boards, rewards, n, 1, 0.5f, &seed);
        *(game < 100 ? &early : &late) += game < 100 ? score / 100.0 : game >= 1400 ? score / 100.0 : 0;
    }
    OK(late > 6000 && late > 3 * early, "averages %.0f points at first and %.0f later", early, late);
    printf("learning: %.0f points at first, %.0f after 1,400 games\n", early, late);
}

/* Boards that look the same once they are halved, and that aren't worth the same: practice has to learn that. */
static float worth(u64 b)
{
    u32 ix[LOOKUPS];
    int fresh;
    const int which = see(b, ix);
    return value(ix, &fresh) + tall[which].w;
}
static void check_alike(void)
{
    enum { ALIKE = 4 };
    static const struct { u64 board; float worth; } LIKE[ALIKE] = {{0x1002000300050bcd, 2000}, {0x1002000300050bce, 1000}, {0x1002000300050bde, 3000}, {0x1002000300050bcf, 5000}};
    int which;
    for (int i = 0; i < ALIKE; i++)
        OK(halved_fast(LIKE[i].board, &which) == LIKE[0].board, "board %d looks different", i);
    forget_all();
    float early = 0;
    for (int n = 0; n < 12000; n++) { /* one more move, and then the game is over */
        const int i = n < 2000 ? 0 : 1 + next_random64(&seed) % (ALIKE - 1);
        if (n == 2000) {
            early = worth(LIKE[0].board);
            for (int k = 1; k < ALIKE; k++)
                OK(fabsf(worth(LIKE[k].board) - early) < 1, "board %d starts with %f, not with what the network knew before", k, worth(LIKE[k].board));
        }
        learn_game((u64[]){LIKE[i].board, 0x1212212112122121}, (float[]){0, LIKE[i].worth}, 2, 1, 0.5f, &seed);
    }
    for (int i = 0; i < ALIKE; i++)
        OK(fabsf(worth(LIKE[i].board) - LIKE[i].worth) < 100, "%016llx is worth %.0f, not %.0f", (long long)LIKE[i].board, worth(LIKE[i].board), LIKE[i].worth);
    OK(fabsf(worth(LIKE[0].board) - early) < 1, "large boards changed what a small one is worth");
    halved_fast(LIKE[2].board, &which);
    OK(!tall[0].w && !tall[0].a, "a board that isn't halved has a weight for its large tiles");
    forget_all();
    OK(!tall[which].w && !tall[which].a, "still knows what the large tiles add");
}

int main(void)
{
    build_rows();
    build_sets(STAGES, NSTAGES);
    check_moves();
    check_games();
    check_look_up();
    check_inheritance();
    check_learning();
    check_network_move();
    check_alike();
    check_tables();
    check_best();
    check_best_ahead();
    check_files();
    check_old_network();
    check_roads();
    check_progress();
    printf("all good\n");
    return 0;
}
