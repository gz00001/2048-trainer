/*
 * Checks engine.h and endgame.h against slow, obvious versions of the same things and against numbers from src/core, and
 * that what the trainer saves comes back.
 *   gcc -O2 -mcpu=native -fno-strict-aliasing -o check check.c -lpthread -lm && ./check
 */
#pragma GCC diagnostic ignored "-Wunused-function" /* most of late.h is for the trainer */
#include "late.h"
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
        look_up(b, ix);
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
        look_up(transpose(flip(b)), other);
        u32 x = 0, y = 0;
        for (int i = 0; i < LOOKUPS; i++)
            x += ix[i] * 2654435761u, y += other[i] * 2654435761u;
        OK(x == y, "%016llx turned is another board", (long long)b);
    }
}

/* Weights that a check sets back to 0 still take memory, a whole page for each of them. A trainer on the same computer may
 * need it, so forget_all() gives it back now and then.
 *
 * A board of a later stage starts with what the stage before knows about it. */
static void check_inheritance(void)
{
    for (int n = 0; n < 20000; n++) {
        u64 b = some_board(14);
        if (n % 2000 == 0)
            forget_all();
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
        look_up(b, ix);
        look_up(before, old);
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
    look_up(0xFEDCBA9876543210, ix); /* 16 different cells, so that no weight is looked up twice */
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

/* a weight, frozen or not */
static bool of_the_end(u32 i) { return i >= sets[3].at ? i < sets[4].at : i >= sets[3].small && i < sets[4].small; }
static void put_weight(u32 i, float w)
{
    if (of_the_end(i))
        frozen[frozen_at(i)] = w;
    else
        cells[i].w = w;
}
/* The network's own move. In play it gets to see large tiles halved, and the points to go with them. In practice it sees the
 * board as it is, and the game is over once there is a 16384. */
static void check_network_move(bool practice)
{
    int ends = 0;
    room_for_the_end();
    for (int n = 0; n < 200000; n++) {
        const u64 b = some_board(practice && n % 16 > 13 ? 13 : n % 16);
        const int known = n / 16 % 4; /* the move whose weights know something */
        u64 after[4];
        int reward[4], best = -1, fresh, score;
        float top = 0, v[4];
        u32 ix[4][LOOKUPS];
        if (n % 20000 == 0)
            forget_all();
        all_moves(b, after, reward);
        for (int d = 0; d < 4; d++)
            if (reward[d] >= 0)
                look_up(practice ? after[d] : halved_fast(after[d]), ix[d]);
        for (int i = 0; i < LOOKUPS && reward[known] >= 0; i++)
            put_weight(ix[known][i], (float)(next_random64(&seed) % 1000) - 400);
        for (int d = 0; d < 4; d++) {
            if (reward[d] < 0)
                continue;
            slow_move(practice ? b : halved_fast(b), d, &score);
            v[d] = score;
            if (practice && max_tile(after[d]) == 14)
                for (int i = 0; i < LOOKUPS; i++)
                    v[d] += frozen[frozen_at(ix[d][i])] != 0 ? frozen[frozen_at(ix[d][i])] : inherited(ix[d][i]);
            else
                v[d] += value(ix[d], &fresh);
            if (best < 0 || v[d] > top)
                top = v[d], best = d;
        }
        const int got = practice ? practice_move(after, reward) : network_move(b, after, reward);
        OK(got == best, "%016llx in %s: move %d, not %d", (long long)b, practice ? "practice" : "play", got, best);
        ends += best == known && practice && max_tile(after[best]) == 14;
        for (int i = 0; i < LOOKUPS && reward[known] >= 0; i++)
            put_weight(ix[known][i], 0);
    }
    OK(!practice || ends > 50, "only %d of these moves made a 16384", ends);
}
/* a practice game, move by move: it is over when nothing moves any more, or with the first 16384 */
static void check_practice(void)
{
    static const struct { u64 board; bool over, made; } on[] = {
        {0x0000000000000021, false, false},
        {0x1212212112122121, true, false},  /* full, and nothing can move */
        {0x00000000000000dd, true, true},   /* up and down don't join them, left and right do */
        {0xddddccccbbbbaaaa, true, true},
        {0x000000000000cc00, false, false},
    };
    u64 boards[8];
    float rewards[8], end;
    for (size_t i = 0; i < sizeof on / sizeof *on; i++)
        for (int n = 0; n < 50; n++) {
            u64 b = on[i].board;
            int length = 3;
            end = -1;
            if (on[i].made) { /* sure that it joins them: it is worth more points than anything else here */
                const bool more = practice_step(&b, boards, rewards, &length, &end, &seed);
                int points = 0, ends = 0;
                for (int k = 0; k < 16; k++)
                    ends += at(b, k) == 14;
                OK(!more && length == 3 && ends, "%016llx: the game goes on after a 16384", (long long)on[i].board);
                for (int d = 0; d < 4; d++) { /* the new tile is on the board already, but isn't part of what it is worth */
                    int score;
                    const u64 after = slow_move(on[i].board, d, &score);
                    points |= max_tile(after) == 14 && fabsf(end - score - end_value(after)) < 1;
                }
                OK(points, "%016llx ends with %f", (long long)on[i].board, end);
                continue;
            }
            const bool more = practice_step(&b, boards, rewards, &length, &end, &seed);
            OK(more == !on[i].over, "%016llx: is the game over?", (long long)on[i].board);
            OK(more ? length == 4 : length == 3 && end == 0 && b == on[i].board, "%016llx: %d boards, the end is worth %f", (long long)on[i].board, length, end);
        }
    /* what the end was worth reaches the boards before it */
    const u64 game[] = {0x21, 0x132};
    const float gains[] = {4, 8};
    u32 ix[2][LOOKUPS];
    int fresh;
    for (int n = 0; n < 2000; n++)
        learn_game(game, gains, 2, 50000, 0.1f, 0.5f, &seed);
    for (int i = 0; i < 2; i++)
        look_up(game[i], ix[i]);
    OK(fabsf(value(ix[1], &fresh) - 50000) < 50 && fabsf(value(ix[0], &fresh) - 50008) < 50, "the boards before the end are worth %f and %f", value(ix[0], &fresh), value(ix[1], &fresh));
    forget_all();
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
    static const int ROADS[] = {10, 11}, FIRSTS[] = {4, 1}; /* small ones: a trainer may need the memory */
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
        n += where[i] < sets[0].at ? where[i] < sets[3].small : where[i] < sets[3].at;
    }
    for (int i = 0; i < N; i++)
        was[i] = cells[where[i]];
    /* Two roads, the second one still without its first stages. A weight is kept if it isn't what it started with, also
     * when its errors happen to add up to nothing (r is 0), as those of a well-trained one can. */
    for (int r = 0; r < 2; r++) {
        road_t *R = build_road(ROADS[r], FIRSTS[r], true);
        R->from = r ? 2 : 4;
        R->apart = 0.5f + r;
        for (int w = R->from; w <= longest(R); w++)
            R->scale[w] = 1.0f / w, R->rest[w] = r ? -0.01f * w : 0;
        for (int w = R->from; w <= longest(R) && r; w++) /* as a stage that starts to learn (late.h) */
            for (size_t i = R->sets[w].at, end = R->sets[w].small + (size_t)R->sets[w].small_tab * SMALL; i < end; i++)
                R->cells[i] = rest_of(R, w);
        for (int i = 0; i < N; i++) {
            const int stage = i < 2 ? (i ? longest(R) : R->from) : R->from + (int)(next_random64(&seed) % (longest(R) + 1 - R->from));
            const u32 at = along[r][i] = i ? R->sets[stage].at + next_random64(&seed) % stage_cells(R, stage) : R->sets[stage].at + stage_cells(R, stage) - 1;
            const u64 z = next_random64(&seed);
            const float size = exp2f((z & 1023) / 1023.0f * 20 - 6);
            u32 bits;
            memcpy(&bits, &size, 4);
            const int w = stage_of(R, at);
            OK(w == stage, "road %d: weight %u belongs to %d tiles, not %d", r, at, w, stage);
            R->cells[at] = small_cell((cell_t){i % 4 ? ((z >> 10 & 0xffff) / 32768.0f - 1) * 15 : R->rest[w], bits >> 16, i % 4 > 1 ? (int16_t)((z >> 40 & 0x7fff) | 1) : 0});
        }
        for (int i = 0; i < N; i++)
            road_was[r][i] = full_cell(R->cells[along[r][i]]);
    }
    tests = calloc(KEEP_TESTS + 1, sizeof *tests);
    tests[0] = (test_t){.at = 1, .avg = 1234.5, .best = 1};
    tests[1] = (test_t){.at = 2, .moves = 99, .avg = 1000.25, .round = 1, .reach = {1, 0.5}};
    tests_made = 2, round_now = 7, moves = 123456789012, games = 345, done_in_round = 6.5, unknown = 320000;
    u64 size = 0, again;
    _Float16 *const room = frozen;
    frozen = NULL; /* from the trainer that still played on after a 16384 */
    OK(write_net(file, &size), "can't write %s: %s", file, strerror(errno));
    frozen = room;
    OK(size < N * 7 + 40000 * 530 + 2 * N * 540ll, "the file has %lld bytes for %zu weights", (long long)size, n);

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
        OK(!learned() && roads[11]->from == CHAINS && roads[11]->scale[5] == 1 && !roads[11]->rest[5] && !roads[10]->cells[along[0][0]].rate, "forgets everything");
        tests_made = round_now = 0, moves = games = 0, done_in_round = 0, unknown = 0;
        memset(tests, 0, 2 * sizeof *tests);
        OK(read_net(file, true) == 1, "can't read %s", file);
        OK(tests_made == 2 && round_now == 7 && moves == 123456789012 && games == 345 && done_in_round == 6.5 && unknown == 320000, "the counts are wrong");
        OK(tests[0].avg == 1234.5 && tests[0].best && tests[1].moves == 99 && tests[1].reach[1] == 0.5 && !tests[1].best, "the tests are wrong");
        for (int i = 0; i < N; i++) {
            const cell_t *c = &cells[where[i]], *o = &was[i];
            if (where[i] < sets[0].at ? where[i] >= sets[3].small : where[i] >= sets[3].at) {
                /* practice ends before it gets there: those for a 16384 are kept in 2 bytes, the others are gone */
                OK(!c->w && !c->a && !c->r, "weight %u can still learn", where[i]);
                if (of_the_end(where[i]))
                    OK(fabsf((float)frozen[frozen_at(where[i])] / o->w - 1) < 0.001f || fabsf(o->w) < 0.1f, "weight %u is frozen at %f, not %f", where[i], (float)frozen[frozen_at(where[i])], o->w);
                continue;
            }
            OK(c->w == o->w, "weight %u is %f, not %f", where[i], c->w, o->w);
            OK(fabsf(size_of(c) / size_of(o) - 1) < 0.14, "weight %u has seen errors of %g, not %g", where[i], size_of(c), size_of(o));
            OK(abs(c->r - o->r) < 280, "weight %u learns at %d, not %d", where[i], c->r, o->r);
        }
        OK(learned() == n, "%zu weights, not %zu", learned(), n);
        for (int r = 0, fresh = 0; r < 2; r++, fresh = 0) {
            const road_t *R = roads[ROADS[r]];
            OK(R->first == FIRSTS[r] && R->from == (r ? 2 : 4) && R->apart == 0.5f + r && R->scale[5] == (r ? 1 / 5.0f : 1), "road %d starts with %d, %f, %f", r, R->from, R->apart, R->scale[5]);
            for (int i = 0; i < N; i++) {
                const cell_t now = full_cell(R->cells[along[r][i]]), *c = &now, *o = &road_was[r][i];
                const int w = stage_of(R, along[r][i]);
                if (!o->r && in_steps(o->w) == in_steps(R->rest[w])) {
                    OK(fabsf(c->w - R->rest[w]) < 1e-4f && !c->a, "road %d: a weight that nobody has learned is %f, not %f", r, c->w, R->rest[w]);
                    fresh++;
                    continue;
                }
                OK(fabsf(c->w - o->w) < 1.0f / FINE, "road %d: weight %u is %f, not %f", r, along[r][i], c->w, o->w);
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
    /* a file from before there were roads: without the number of them, which is 0 here */
    forget_all();
    OK(write_net(file, &size), "can't write it without roads");
    char *whole = malloc(size);
    FILE *old = fopen(file, "r+b");
    file_t sum = {.buf = (unsigned char *)whole, .n = size - 12};
    OK(old && fread(whole, 1, size, old) == size && fseek(old, 0, SEEK_SET) == 0, "can't read it back");
    whole[7] = '1';
    sum_piece(&sum);
    OK(fwrite(whole, 1, size - 12, old) == size - 12 && fwrite(&sum.sum, 8, 1, old) == 1 && fclose(old) == 0 && !truncate(file, size - 4), "can't write the old file");
    free(whole);
    round_now = 0;
    OK(read_net(file, true) == 1 && round_now == 7 && roads[11]->from == CHAINS, "can't read a file without roads");
    unlink(file);
    OK(read_net(file, true) == 0, "found a file that isn't there");
    OK(!learned(), "weights are left over");
    unknown = 0;
}

/* What a board with a new 16384 is worth is frozen, and stays the same through any number of saves. The player doesn't need
 * it: its large tiles are halved. */
static void check_the_end(void)
{
    enum { N = 300 };
    static const char file[] = "check-end.net";
    static u64 boards[N];
    static float was[N];
    u64 size;
    int fresh;
    _Float16 *const room = frozen;
    forget_all();
    frozen = NULL; /* as in the trainer that still played on */
    for (int i = 0; i < N;) {
        u32 ix[LOOKUPS];
        const u64 b = some_board(14);
        if (max_tile(b) != 14)
            continue;
        boards[i++] = b;
        look_up(b, ix);
        for (int k = 0; k < LOOKUPS; k += 1 + next_random64(&seed) % 3) /* some of them, the others are inherited */
            cells[ix[k]] = (cell_t){(int)(next_random64(&seed) % 20000) - 7000.5f, 0x4400, 77};
        look_up(halved_fast(b), ix);
        for (int k = 0; k < LOOKUPS; k++)
            cells[ix[k]] = (cell_t){(int)(next_random64(&seed) % 20000) - 7000.5f, 0x4400, 77};
    }
    for (int i = 0; i < N; i++) {
        u32 ix[LOOKUPS];
        look_up(boards[i], ix);
        was[i] = value(ix, &fresh);
    }
    tests_made = 0;
    OK(write_net(file, &size), "can't write %s", file);
    frozen = room;
    for (int save = 0; save < 3; save++) {
        forget_all();
        OK(read_net(file, true) == 1, "can't read it");
        for (int i = 0; i < N; i++) {
            OK(fabsf(end_value(boards[i]) - was[i]) < 104 * 8, "save %d: %016llx is worth %f, not %f", save, (long long)boards[i], end_value(boards[i]), was[i]);
            if (!save)
                was[i] = end_value(boards[i]);
            OK(end_value(boards[i]) == was[i], "save %d: %016llx is worth something else", save, (long long)boards[i]);
        }
        OK(write_net(file, &size), "can't write it again");
    }
    forget_all();
    frozen = NULL;
    OK(read_net(file, false) == 1 && !frozen, "the player gets weights that it never looks at");
    for (size_t i = sets[3].at; i < ncells; i++)
        OK(!cells[i].w && !cells[i].a, "the player gets weight %zu", i);
    OK(learned() > N, "and it needs the others");
    frozen = room;
    forget_all();
    unlink(file);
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
    road_t *others[17];
    memcpy(others, roads, sizeof others);
    memset(roads, 0, sizeof roads);
    build_road(10, 4, true);
    build_road(15, 1, true);
    roads[10]->from = roads[15]->from = 4;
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
    /* once the road to a 32768 starts with its first tile, it leads all the way from there */
    static const struct { u64 board; int goal, length; u64 seen; } early[] = {
        {0xe021030000000000, 15, 1, 0xe021030000000000},
        {0xecb1030000000000, 15, 1, 0xecb1030000000000}, /* no 8192 yet */
        {0xed21030000000000, 15, 2, 0xed21030000000000},
        {0xedc1030000000000, 15, 3, 0xedc1030000000000},
        {0xf021030000000000, 15, 1, 0xe021030000000000}, /* another 16384 beside a 32768 */
        {0xfe21030000000000, 15, 2, 0xed21030000000000}, /* and an 8192 beside those two is the same job once more */
        {0xfed1030000000000, 15, 3, 0xedc1030000000000},
    };
    roads[15]->from = 1;
    for (size_t i = 0; i < sizeof early / sizeof *early; i++) {
        uint8_t cells16[16];
        u64 b = 0;
        int length = 0;
        for (int k = 0; k < 16; k++)
            cells16[k] = early[i].board >> 4 * k & 15;
        const road_t *R = road_of(cells16, &b, &length);
        OK((R ? R->goal : 0) == early[i].goal && length == early[i].length, "%016llx is on the road to %d with %d tiles", (long long)early[i].board, R ? R->goal : 0, length);
        for (int k = 0; k < 16; k++)
            OK(cells16[k] == (early[i].seen >> 4 * k & 15), "cell %d of %016llx is seen as %d", k, (long long)early[i].board, cells16[k]);
    }
    memcpy(roads, others, sizeof others);
}

/* Looking ahead as anyone would write it down: every move, every tile that can come after it, and so on, and nothing
 * remembered. A board that is as unlikely as `unlikely` or more is only looked at, not further ahead from it, and so is a
 * move with less than `poor` times the odds of the best one at first glance. `worth` is for each move, -1 if it can't be
 * made or isn't followed. */
static float plain_best(const road_t *R, u64 b, int length, int ahead, double likely, float worth[4])
{
    u64 after[4];
    float top = -1, left, some[4], glance[4], first = 0;
    chain_moves(R, b, length, after);
    for (int d = 0; d < 4; d++) {
        u64 next = after[d];
        const int w = next == b ? length : settle(R, b, &next, length, &left);
        glance[d] = next == b ? 0 : left * chain_worth(R, next, w, w != length);
        first = fmaxf(first, glance[d]);
    }
    for (int d = 0; d < 4; d++) {
        worth[d] = -1;
        if (after[d] == b || (ahead && glance[d] * (1 - first) < poor * first * (1 - glance[d])))
            continue;
        const int w = settle(R, b, &after[d], length, &left);
        double v = 0;
        int n = 0;
        if (w != DONE && ahead) {
            for (int k = 0; k < 16; k++)
                n += !(after[d] >> 4 * k & 15);
            for (int k = 0; k < 16; k++)
                for (int tile = 1; tile <= 2 && !(after[d] >> 4 * k & 15); tile++) {
                    const double part = (tile == 1 ? 0.9 : 0.1) / n;
                    v += part * plain_best(R, after[d] | (u64)tile << 4 * k, w, likely * part <= unlikely ? 0 : ahead - 1, likely * part, some);
                }
        } else
            v = chain_worth(R, after[d], w, false);
        worth[d] = left * v;
        top = fmaxf(top, worth[d]);
    }
    return top < 0 ? 0 : top;
}
static void check_looking_ahead(void)
{
    enum { BOARDS = 300 };
    road_t *R = build_road(10, 4, true), *other = build_road(11, 4, true);
    chain_seen_t *seen = calloc(1 << CHAIN_SEEN, sizeof *seen);
    for (road_t *r = R; r; r = r == R ? other : NULL)
        for (size_t i = 0; i < r->ncells; i++)
            r->cells[i] = small_cell((cell_t){.w = ((next_random64(&seed) >> 32) / 4294967296.0 - 0.5) * 0.2});
    float least = 1, most = 0;
    for (int i = 0; i < BOARDS; i++) {
        uint8_t cells16[16];
        u64 b = 0;
        bool pair;
        for (int k = 0; k < 16; k++) /* 512 256 128 64 somewhere, and small ones in about half of the other cells */
            cells16[k] = next_random64(&seed) >> 63 ? 1 + next_random64(&seed) % 4 : 0;
        for (int v = 6; v <= 9; v++) {
            int k = next_random64(&seed) % 16;
            while (cells16[k] >= 6)
                k = (k + 1) % 16;
            cells16[k] = v;
        }
        const int length = chain_of(R, cells16, &b, &pair);
        for (int ahead = 0; ahead <= 2; ahead++)
            for (int part = 0; part < (ahead ? 6 : 1); part++) {
                int move;
                float worth[4];
                unlikely = part % 3 == 2 ? 0.05f : part % 3 ? 0.02f : 0;
                poor = part / 3 * 0.8f;
                memset(seen, 0, sizeof *seen << CHAIN_SEEN);
                const float want = plain_best(R, b, length, ahead, 1, worth), got = chain_best(R, seen, b, length, ahead, 1, &move);
                least = fminf(least, want), most = fmaxf(most, want);
                OK(fabsf(got - want) < 1e-5, "board %016llx, %d ahead, unlikely is %.2f, poor is %.1f: worth %f, not %f", (long long)b, ahead, unlikely, poor, got, want);
                if (ahead) { /* the same board can be on the other road too, and then it means something else */
                    const float want2 = plain_best(other, b, length, ahead, 1, worth), got2 = chain_best(other, seen, b, length, ahead, 1, &(int){0});
                    OK(fabsf(got2 - want2) < 1e-5, "board %016llx, %d ahead on the other road: worth %f, not %f", (long long)b, ahead, got2, want2);
                    plain_best(R, b, length, ahead, 1, worth);
                }
                OK(move < 0 ? fmaxf(fmaxf(worth[0], worth[1]), fmaxf(worth[2], worth[3])) < 0 : fabsf(worth[move] - want) < 1e-5, "board %016llx, %d ahead: move %d isn't the best one", (long long)b, ahead, move);
            }
    }
    OK(most - least > 0.1, "all boards are worth about the same, so this says little: %f to %f", least, most);
    unlikely = poor = 0;
    free(seen);
    munmap(R->cells, R->ncells * sizeof *R->cells);
    munmap(other->cells, other->ncells * sizeof *other->cells);
    roads[10] = roads[11] = NULL;
}

/* A road that used to start with four tiles gets its first ones: what it knows stays, and the new part starts to learn. */
static void check_longer_road(void)
{
    enum { N = 4000 };
    static const char file[] = "check-road.net";
    static cell_t was[N];
    static u32 along[N];
    u64 size;
    road_t *before[17];
    memcpy(before, roads, sizeof before);
    memset(roads, 0, sizeof roads);
    forget_all();
    road_t *R = build_road(15, 4, true);
    R->from = 4;
    for (int w = 4; w <= longest(R); w++)
        R->scale[w] = 1.0f / w;
    for (int i = 0; i < N; i++) {
        along[i] = i ? next_random64(&seed) % R->ncells : R->ncells - 1;
        R->cells[along[i]] = small_cell((cell_t){(i % 200 - 100) / 16.0f, 0x4000 + i % 100, i});
    }
    for (int i = 0; i < N; i++)
        was[i] = full_cell(R->cells[along[i]]);
    OK(write_net(file, &size), "can't write %s", file);
    const size_t old = R->ncells;
    munmap(R->cells, old * sizeof *R->cells);
    memset(roads, 0, sizeof roads);
    R = build_road(15, 1, true);
    OK(R->ncells > old && read_net(file, true) == 1, "a road from the first tile on can't start with one from the fourth");
    OK(roads[15] == R && R->first == 1 && R->from == 4 && R->scale[5] == 0.2f, "it starts with %d and plays from %d", R->first, R->from);
    for (int i = 0; i < N; i++)
        OK(full_cell(R->cells[along[i]]).w == was[i].w, "weight %u is %f, not %f", along[i], full_cell(R->cells[along[i]]).w, was[i].w);
    for (size_t i = old; i < R->ncells; i++)
        OK(!R->cells[i].root && !R->cells[i].rate, "the new part knows something already");
    for (int length = 1; length <= longest(R); length++) /* every length has a table of its own */
        for (int other = 1; other < length; other++) {
            const size_t a = R->sets[length].at, b = R->sets[other].at;
            OK(a + stage_cells(R, length) <= b || b + stage_cells(R, other) <= a, "%d and %d tiles share weights", length, other);
        }
    memset(roads, 0, sizeof roads);
    build_road(15, 4, true);
    R = roads[15];
    OK(read_net(file, true) == 1 && R->from == 4, "the old road can't be read any more");
    unlink(file);
    forget_all();
    memcpy(roads, before, sizeof before);
}

/* The same for a road's weights, which have 5 bytes with everything. Their sizes are only known to a power of two and
 * their rates to 13 bits, but on average they must come out right, also when the steps are too small for one of its own. */
static void check_road_learning(void)
{
    enum { TRIES = 40, ERRORS = 5000 };
    road_t *before[17];
    memcpy(before, roads, sizeof before);
    memset(roads, 0, sizeof roads);
    road_t *R = build_road(10, 4, true);
    u32 ix[LOOKUPS];
    chain_look_up(R, 0xFED0123405043201, 4, ix);
    for (int part = 0; part < 3; part++) {
        /* With runs of errors of the same sign it learns a little more gently: the last ones count for more, because the
         * sizes go up in jumps. */
        const bool runs = part == 2;
        const float alpha = part ? 0.02f : 0.5f;
        double size = 0, rate = 0, strong = 0, strong_want = 0, sum = 0, sum_want = 0, jitter = 0;
        int alone = 0;
        for (int try = 0; try < TRIES; try++) {
            double w[LOOKUPS] = {0}, e[LOOKUPS] = {0}, a[LOOKUPS] = {0};
            u64 z = next_random64(&seed), y = next_random64(&seed);
            uint32x4_t rnd = {(u32)z | 1, (z >> 32) | 1, (u32)y | 1, (y >> 32) | 1};
            for (int n = 0; n < ERRORS; n++) {
                float err = ((next_random64(&seed) >> 32) / 4294967296.0 - (!runs ? 0.45 : n % 1000 < 100 ? 0.1 : 0.5)) * 2;
                for (int i = 0; i < LOOKUPS; i++) {
                    w[i] += alpha * err / LOOKUPS * (a[i] ? fabs(e[i]) / a[i] : 1);
                    e[i] += err;
                    a[i] += fabs(err);
                }
                const float x = chain_sum(R, ix), got = learn_road_board(R->cells, ix, err, alpha, &rnd);
                OK(fabs(chain_sum(R, ix) - x - got) < 0.05, "says it moved %f, moved %f", got, chain_sum(R, ix) - x);
            }
            for (int i = 0; i < LOOKUPS; i++) {
                bool twice = false; /* some patterns look up the same weight more than once */
                for (int j = 0; j < LOOKUPS; j++)
                    twice |= j != i && ix[i] == ix[j];
                const cell_t c = full_cell(R->cells[ix[i]]);
                if (twice)
                    continue;
                alone++;
                size += size_of(&c) / a[i] - 1;
                rate += c.r / 32767.0 - e[i] / a[i];
                strong += abs(c.r) / 32767.0, strong_want += fabs(e[i] / a[i]);
                sum += c.w, sum_want += w[i];
                jitter += (c.w - w[i]) * (c.w - w[i]);
            }
            for (int i = 0; i < LOOKUPS; i++)
                R->cells[ix[i]] = (road_cell_t){0};
        }
        OK(alone > 50 * TRIES, "only %d weights that are looked up once", alone / TRIES);
        OK(fabs(size / alone) < 0.04, "sizes are off by %f on average", size / alone);
        OK(fabs(rate / alone) < (runs ? 0.015 : 0.002), "learning rates are off by %f on average", rate / alone);
        OK(fabs(strong / strong_want - 1) < (runs ? 0.1 : 0.03), "it learns %f times as strongly as it should", strong / strong_want);
        OK(fabs(sum / sum_want - 1) < 0.03, "strength %.2f: the weights reach %f, not %f", alpha, sum, sum_want);
        /* Rounding by chance is right on average, but it moves every weight a little up and down as well. Nothing pulls
         * that back quickly, and at a low strength it soon is more than what the weight learns. */
        if (part == 1)
            OK(sqrt(jitter / alone) < 0.002, "rounding moves a weight by %f", sqrt(jitter / alone));
    }
    /* Weights that start the same and learn the same stay the same, but for the rounding. That adds up over the errors, and
     * nothing takes it back quickly: in 4 bytes they were 0.002 to 0.003 apart here, ten times as far as in the 8 that they
     * had before. */
    for (int part = 0; part < 4; part++) {
        const float from = part & 1 ? -0.1f : 0.02f, alpha = part < 2 ? 0.1f : 0.03f;
        double apart = 0;
        u32 row[LOOKUPS];
        for (int try = 0; try < 3; try++) {
            u64 z = next_random64(&seed), y = next_random64(&seed);
            uint32x4_t rnd = {(u32)z | 1, (z >> 32) | 1, (u32)y | 1, (y >> 32) | 1};
            double mean = 0;
            for (int i = 0; i < LOOKUPS; i++)
                R->cells[row[i] = i] = small_cell((cell_t){.w = from, .a = 0x4480, .r = 300});
            for (int n = 0; n < 20 * ERRORS; n++)
                learn_road_board(R->cells, row, (next_random64(&seed) >> 32) / 2147483648.0 - 1, alpha, &rnd);
            for (int i = 0; i < LOOKUPS; i++)
                mean += full_cell(R->cells[i]).w / LOOKUPS;
            for (int i = 0; i < LOOKUPS; i++) {
                const double d = full_cell(R->cells[i]).w - mean;
                apart += d * d / LOOKUPS / 3, R->cells[i] = (road_cell_t){0};
            }
        }
        OK(sqrt(apart) < 0.0008, "strength %.2f: rounding moves weights of %.2f apart by %f", alpha, from, sqrt(apart));
    }
    /* there and back */
    for (int i = 0; i < 100000; i++) {
        const u64 z = next_random64(&seed);
        const road_cell_t c = {(int16_t)((int)(z & 0xffff) % 65535 - 32767), (u16)((z >> 16 & 0x7ff) | (1 + (z >> 32) % 31) << 11), z >> 40};
        const cell_t in_full = full_cell(c);
        const road_cell_t back = small_cell(in_full);
        OK(root_of(&back) == root_of(&c) && back.rate >> 11 == c.rate >> 11 && abs(full_cell(back).r - in_full.r) < 2, "%d %04x becomes %d %04x", root_of(&c), c.rate, root_of(&back), back.rate);
    }
    /* Errors that cancel out leave a weight where it is, also one that is far from 0. In equal steps of 1/FINE it crept up
     * by 0.003 here: adding a weight, what it learns and the chance is one rounding too many for a float. */
    for (int part = 0; part < 4; part++) {
        const float from = (part & 1 ? -1 : 1) * (part < 2 ? 0.1f : 0.6f);
        double moved = 0;
        for (int try = 0; try < 10; try++) {
            u64 z = next_random64(&seed), y = next_random64(&seed);
            uint32x4_t rnd = {(u32)z | 1, (z >> 32) | 1, (u32)y | 1, (y >> 32) | 1};
            for (int i = 0; i < LOOKUPS; i++)
                R->cells[ix[i]] = small_cell((cell_t){.w = from, .a = 0x4900, .r = 300}); /* it has learned for long */
            for (int n = 0; n < 8 * ERRORS; n++) {
                const float err = (next_random64(&seed) >> 32) / 4294967296.0;
                learn_road_board(R->cells, ix, err, 0.02f, &rnd);
                learn_road_board(R->cells, ix, -err, 0.02f, &rnd);
            }
            for (int i = 0; i < LOOKUPS; i++)
                moved += full_cell(R->cells[ix[i]]).w - from, R->cells[ix[i]] = (road_cell_t){0};
        }
        OK(fabs(moved / 10 / LOOKUPS) < 0.0008, "errors that cancel out move a weight from %f by %f", from, moved / 10 / LOOKUPS);
    }
    OK(!full_cell((road_cell_t){.root = 5}).a && !small_cell((cell_t){1, 0, 0}).rate, "a weight that never learned has a rate");
    memcpy(roads, before, sizeof before);
}

/* The road that got its first tiles last learns them at a strength of their own, and the roads before it at another. All
 * longer chains learn like the rest. At a strength of 0 they stay as they are, and only bring boards to the next ones. */
static void check_strengths(void)
{
    road_t *before[17];
    memcpy(before, roads, sizeof before);
    static u64 boards[STAGE_MOVES];
    early_alpha = 0.7f, older_alpha = 0.03f;
    for (int first = 1; first <= 4; first += 3) { /* the longer road has its first tiles too, or not yet */
        memset(roads, 0, sizeof roads);
        nlate = 0;
        add_late(build_road(10, 1, true));
        add_late(build_road(11, first, true));
        for (int w = 1; w < EARLY; w++)
            OK(strength_for(&late[0], w, 0.1f) == (first == 1 ? 0.03f : 0.7f), "the shorter road learns its first %d at %.2f", w, strength_for(&late[0], w, 0.1f));
        OK(strength_for(&late[0], 4, 0.1f) == 0.1f && strength_for(&late[1], 4, 0.1f) == 0.1f, "a longer chain learns at another strength than the rest");
        OK(first > 1 || strength_for(&late[1], 3, 0.1f) == 0.7f, "the longer road learns its first tiles at %.2f", strength_for(&late[1], 3, 0.1f));
    }
    /* 1 to 4 tiles in place and little room, so that some games end there and there is always something to learn */
    static const u64 GAMES[] = {0x4312431214310009ULL, 0x4312431214310089ULL, 0x4312431214310789ULL, 0x4312431214316789ULL};
    double times[2]; /* as much practice for the first tiles of the shorter road as for its last stage */
    for (int kept = 0; kept < 2; kept++) {
        memset(roads, 0, sizeof roads);
        memset(late, 0, sizeof late);
        nlate = 0;
        early_alpha = older_alpha = 0.1f;
        add_late(build_road(10, 1, true));
        add_late(build_road(11, 1, true));
        road_t *R = late[0].net;
        R->from = 1, late[1].net->from = 4;
        late[0].only_from_roads = true;
        for (int i = 0; i < 1200; i++) {
            int length = 0;
            feed(&late[0], spawn_fast(GAMES[i & 3], &seed), &length, &seed);
        }
        for (int w = 1; w <= 4; w++)
            OK(late[0].pooled[w] == 300, "%u boards with %d in place", late[0].pooled[w], w);
        for (int i = 0; i < 2000; i++) /* so that there is something to keep */
            practise_late(boards, 0.1f, 0.5f, &seed);
        older_alpha = kept ? 0 : 0.1f;
        road_cell_t *was[5];
        long all = 0, first = 0;
        for (int w = 1; w <= 4; w++) {
            const size_t size = stage_cells(R, w) * sizeof *was[w];
            memcpy(was[w] = malloc(size), R->cells + R->sets[w].at, size);
            late[0].spent[w] = 0;
        }
        late[0].spent[0] = 0;
        const long before_it = late[0].pooled[4];
        for (int i = 0; i < 6000; i++)
            practise_late(boards, 0.1f, 0.5f, &seed);
        for (int w = 1; w <= 4; w++) {
            const bool same = !memcmp(was[w], R->cells + R->sets[w].at, stage_cells(R, w) * sizeof *was[w]);
            OK(same == (kept && w < EARLY), "strength %.1f: the weights with %d in place %s", older_alpha, w, same ? "stay" : "change");
            free(was[w]);
            all += late[0].spent[w], first += w < EARLY ? late[0].spent[w] : 0;
        }
        OK(late[0].pooled[4] > before_it + 50, "strength %.1f: only %ld new boards for the next stage", older_alpha, late[0].pooled[4] - before_it);
        times[kept] = first / (double)(all - first);
    }
    OK(times[1] < 0.7 * times[0] && times[1] > 0.3, "what stays as it is gets %.2f times the practice of the rest, and %.2f when it learns", times[1], times[0]);
    early_alpha = older_alpha = 1;
    nlate = 0;
    memcpy(roads, before, sizeof before);
}

/* A road learns from boards of real games. Whole games never make the tile that the last road starts with. So it needs the
 * boards right after that, when the chain is short again, and a game is only on that road once it is where the road plays.
 * The other roads have those boards from whole games, and what they practise on stays as it was. */
static void check_boards_for_roads(void)
{
    /* 512 256 128 64 and a second 512; the 1024 they make; then with a new 512, 256 and 128 */
    static const u64 GAME[] = {0x0000000000126789ULL | 9ULL << 24, 0x000000000012678AULL, 0x000000000012679AULL, 0x000000000012589AULL, 0x000000000012789AULL};
    static const int LENGTH[] = {0, 1, 2, 3, 4};
    road_t *before[17];
    memcpy(before, roads, sizeof before);
    for (int from = 0; from <= 4; from++) {
        const bool last = from; /* 0: a road that whole games get to, and that plays from the first tile on */
        memset(roads, 0, sizeof roads);
        memset(late, 0, sizeof late);
        nlate = 0;
        road_t *R = build_road(11, 1, true);
        R->from = last ? from : 1;
        add_late(R);
        OK(!late[0].only_from_roads, "whole games make a 1024");
        late[0].only_from_roads = last;
        int length = 0;
        for (int i = 0; i < 5; i++) {
            u32 was[CHAINS + 1];
            for (int w = 0; w <= CHAINS; w++)
                was[w] = late[0].pooled[w];
            const bool there = feed(&late[0], GAME[i], &length, &seed);
            if (!i)
                continue;
            for (int w = 1; w <= CHAINS; w++)
                OK(late[0].pooled[w] - was[w] == (w == LENGTH[i] && (last || w > 1)), "%d in place, and %u boards for %d", LENGTH[i], late[0].pooled[w] - was[w], w);
            OK(there == (LENGTH[i] >= (last ? from : 2)), "with %d in place a game is %son the road that plays from %d", LENGTH[i], there ? "" : "not ", from);
        }
    }
    for (int goal = 14; goal <= 16; goal++) {
        memset(roads, 0, sizeof roads);
        nlate = 0;
        add_late(build_road(goal, 1, true));
        OK(late[0].only_from_roads == (goal == 16), "the road to a %d gets the wrong boards", 1 << goal);
    }
    nlate = 0;
    memcpy(roads, before, sizeof before);
}

/* The first lengths of a road start when others already play those boards, and mostly better than a part that has only
 * just begun. So it has to learn without playing at first. */
static void check_new_part(void)
{
    static u64 boards[STAGE_MOVES];
    char report[300];
    road_t *before[17];
    memcpy(before, roads, sizeof before);
    memset(roads, 0, sizeof roads);
    memset(late, 0, sizeof late);
    nlate = 0;
    head_start = 0.01;
    road_t *R = build_road(11, 1, true);
    R->from = 4;
    R->scale[3] = 0.0001f; /* from another time */
    add_late(R);
    for (int i = 0; i < 300; i++)
        add_to_pool(&late[0], 3, spawn_fast(0x00000000000089AULL, &seed), &seed);
    late[0].spent[4] = 1000000;
    OK(ready_to_start() == &late[0], "it can't start");
    start_stage(&late[0], 2, report, sizeof report);
    OK(R->from == 4, "it plays with %d in place as soon as it starts", R->from);
    OK(R->scale[3] > 0.001f, "its scale is %f, from the time before", R->scale[3]);
    const long spent = late[0].spent[3];
    for (int i = 0; i < 200; i++)
        practise_late(boards, 0.1f, 0.5f, &seed);
    OK(late[0].spent[3] > spent, "it doesn't practise");
    OK(!ready_to_start(), "the next part starts before this one plays");
    /* a game on the way to a longer road is practice for a shorter one from EARLY tiles on, and only until it has the
     * second tile of its own road */
    static const u64 GAMES[] = {0x000000000000008AULL, 0x000000000000678AULL, 0x000000000000679AULL}; /* the shorter one sees 2, 4 and 4 */
    memset(late, 0, sizeof late);
    nlate = 0;
    memset(roads, 0, sizeof roads);
    build_road(10, 1, true)->from = 1;
    add_late(roads[10]);
    R = build_road(11, 1, true);
    R->from = 5;
    add_late(R);
    late[1].only_from_roads = true;
    for (int k = 0; k < 3; k++) {
        late[1].pooled[0] = late[0].pooled[4] = 0;
        for (int i = 0; i < 50; i++)
            add_to_pool(&late[1], 0, spawn_fast(GAMES[k], &seed), &seed);
        for (int i = 0; i < 50; i++)
            play_on(&late[1], &seed);
        for (int w = 1; w < EARLY; w++)
            OK(!late[0].pooled[w], "a shorter road got %u boards with %d in place from games on the way to a longer one", late[0].pooled[w], w);
        OK(k == 0 || !late[0].pooled[4] == (k == 2), "a shorter road got %u boards with 4 in place from game %d", late[0].pooled[4], k);
    }
    memset(late, 0, sizeof late);
    nlate = 0;
    memset(roads, 0, sizeof roads);
    R = build_road(11, 1, true);
    R->from = 4;
    add_late(R);
    for (int i = 0; i < 300; i++)
        add_to_pool(&late[0], 3, spawn_fast(0x00000000000089AULL, &seed), &seed);
    late[0].spent[4] = 1000000;
    start_stage(&late[0], 2, report, sizeof report);
    for (int i = 0; i < 300; i++)
        add_to_pool(&late[0], 2, spawn_fast(0x00000000000008AULL, &seed), &seed);
    late[0].spent[3] = 1000000;
    for (int good = 0; good < 2; good++) { /* first its games end worse than those of the others, then better */
        late[0].tried[0] = late[0].tried[1] = 0;
        late[0].gained[0] = late[0].gained[1] = 0;
        OK(!ready_to_play(), "it is judged by no games at all");
        late[0].tried[0] = TRIAL_GAMES;
        late[0].tried[1] = 2 * TRIAL_GAMES;
        late[0].gained[0] = TRIAL_GAMES * 500000000L;
        late[0].gained[1] = 2 * TRIAL_GAMES * (good ? 510000000L : 490000000L);
        OK(ready_to_play() == &late[0], "it has played enough");
        OK(end_trial(&late[0], report, sizeof report) == good && R->from == (good ? 3 : 4), "%s, and it plays from %d", report, R->from);
        OK(ready_to_start() == (good ? &late[0] : NULL), "the next part %s", good ? "doesn't start" : "starts before this one plays");
    }
    nlate = 0;
    head_start = 5;
    memcpy(roads, before, sizeof before);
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
                look_up(after[d], ix);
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
        learn_game(boards, rewards, n, 0, 1, 0.5f, &seed);
        *(game < 100 ? &early : &late) += game < 100 ? score / 100.0 : game >= 1400 ? score / 100.0 : 0;
    }
    OK(late > 6000 && late > 3 * early, "averages %.0f points at first and %.0f later", early, late);
    printf("learning: %.0f points at first, %.0f after 1,400 games\n", early, late);
}

/* all of it, or only the parts that are named: ./check roads longer_road */
static bool wanted_part(const char *name, int argc, char **argv)
{
    bool any = argc < 2;
    for (int i = 1; i < argc; i++)
        any |= !strcmp(argv[i], name);
    return any;
}
#define PART(name, ...)                       \
    do {                                      \
        if (wanted_part(#name, argc, argv))   \
            check_##name(__VA_ARGS__);        \
        forget_all();                         \
    } while (0)
int main(int argc, char **argv)
{
    build_rows();
    build_sets(STAGES, NSTAGES);
    build_chain_rows();
    PART(moves);
    PART(games);
    PART(look_up);
    PART(inheritance);
    PART(learning);
    PART(network_move, false);
    PART(network_move, true);
    PART(practice);
    PART(tables);
    PART(best);
    PART(best_ahead);
    PART(files);
    PART(the_end);
    PART(roads);
    PART(looking_ahead);
    PART(longer_road);
    PART(road_learning);
    PART(strengths);
    PART(boards_for_roads);
    PART(new_part);
    PART(progress);
    printf("all good\n");
    return 0;
}
