/*
 * 2048 in C for a small computer: the board, the pattern network and how it learns.
 * train.c trains with it, bot.c plays with it and check.c checks it.
 *
 * Rules, random numbers, patterns and test games are those of src/core, so scores compare exactly.
 * Made for 64-bit Arm (it uses NEON). Playing works on other 64-bit processors too, only slower; learning doesn't.
 */
#ifndef ENGINE_H
#define ENGINE_H

#if defined(__ARM_NEON) && !defined(PLAIN_C) /* PLAIN_C is for checking the other way on an Arm */
#define WITH_NEON
#include <arm_neon.h>
#endif
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>
#include <sys/mman.h>

typedef uint64_t u64;
typedef uint32_t u32;
typedef uint16_t u16;

/* ---- the board ----
 * 16 cells of 4 bits, the top left one lowest: 0 is empty, 1 is a 2, 11 is a 2048, 15 is a 32768.
 * Two 32768 tiles make another 15, so callers that care look at the reward (65536). */

enum { UP, RIGHT, DOWN, LEFT };

static u16 row_left[65536], row_right[65536];
static u32 row_gain[65536];

static inline u32 mirror_row(u32 v) { return (v & 15) << 12 | (v & 0xf0) << 4 | (v & 0xf00) >> 4 | v >> 12; }

static void build_rows(void)
{
    for (u32 v = 0; v < 65536; v++) {
        u32 out[4] = {0}, n = 0, waiting = 0, gain = 0;
        for (int k = 0; k < 4; k++) {
            u32 x = v >> 4 * k & 15;
            if (!x)
                continue;
            if (waiting == x) {
                gain += 1u << (x + 1);
                out[n++] = x < 15 ? x + 1 : 15;
                waiting = 0;
            } else {
                if (waiting)
                    out[n++] = waiting;
                waiting = x;
            }
        }
        if (waiting)
            out[n++] = waiting;
        u32 to = out[0] | out[1] << 4 | out[2] << 8 | out[3] << 12;
        row_left[v] = to;
        row_right[mirror_row(v)] = mirror_row(to);
        row_gain[v] = gain;
    }
}

static inline u64 transpose(u64 x)
{
    u64 a = (x & 0xF0F00F0FF0F00F0FULL) | (x & 0x0000F0F00000F0F0ULL) << 12 | (x & 0x0F0F00000F0F0000ULL) >> 12;
    return (a & 0xFF00FF0000FF00FFULL) | (a & 0x00FF00FF00000000ULL) >> 24 | (a & 0x00000000FF00FF00ULL) << 24;
}
static inline u64 mirror(u64 x) /* left and right change places */
{
    x = (x & 0x0F0F0F0F0F0F0F0FULL) << 4 | (x >> 4 & 0x0F0F0F0F0F0F0F0FULL);
    return (x & 0x00FF00FF00FF00FFULL) << 8 | (x >> 8 & 0x00FF00FF00FF00FFULL);
}
static inline u64 flip(u64 x) /* top and bottom change places */
{
    x = x << 32 | x >> 32;
    return (x & 0x0000FFFF0000FFFFULL) << 16 | (x >> 16 & 0x0000FFFF0000FFFFULL);
}
static inline u64 slide(const u16 *rows, u64 b)
{
    return (u64)rows[b & 0xffff] | (u64)rows[b >> 16 & 0xffff] << 16 | (u64)rows[b >> 32 & 0xffff] << 32 | (u64)rows[b >> 48] << 48;
}
static inline int gain(u64 b)
{
    return row_gain[b & 0xffff] + row_gain[b >> 16 & 0xffff] + row_gain[b >> 32 & 0xffff] + row_gain[b >> 48];
}

/* The board after each move, before the new tile, and what the move scores: -1 if nothing would move. */
static inline void all_moves(u64 b, u64 after[4], int reward[4])
{
    u64 t = transpose(b);
    int across = gain(b), along = gain(t);
    after[UP] = transpose(slide(row_left, t));
    after[RIGHT] = slide(row_right, b);
    after[DOWN] = transpose(slide(row_right, t));
    after[LEFT] = slide(row_left, b);
    reward[UP] = after[UP] == b ? -1 : along;
    reward[RIGHT] = after[RIGHT] == b ? -1 : across;
    reward[DOWN] = after[DOWN] == b ? -1 : along;
    reward[LEFT] = after[LEFT] == b ? -1 : across;
}

/* one bit for every empty cell */
static inline u64 empty_cells(u64 b)
{
    b |= b >> 2;
    b |= b >> 1;
    return ~b & 0x1111111111111111ULL;
}
static inline u64 put_tile(u64 b, int nth_empty, u64 tile)
{
    u64 e = empty_cells(b);
    while (nth_empty--)
        e &= e - 1;
    return b | (e & -e) * tile;
}
static inline int max_tile(u64 b)
{
    int m = 0;
    for (; b; b >>= 4)
        if ((int)(b & 15) > m)
            m = b & 15;
    return m;
}
/* 0 while the largest tile is below 4096, then 1 (4096), 2, 3, 4 (32768) */
static inline int level(u64 b)
{
    u64 y = b & b << 1 & 0x8888888888888888ULL;
    if (!y)
        return 0;
    if (!(y & (b << 2 | b << 3)))
        return 1;
    y &= b << 2;
    return !y ? 2 : y & b << 3 ? 4 : 3;
}

/* 32768 16384 2048 looks like 16384 8192 2048, and like 8192 4096 2048: halving all tiles above a gap changes nothing
 * about which of them can be merged now. The network has practised most with an 8192, so from a 16384 on it gets to see
 * the board halved as often as that takes. Every round of the game, to 32768, 49152, 57344 and so on, then looks like
 * the one it knows best. */
#define HALVE_FROM 14
static inline u64 halved_fast(u64 b)
{
    for (int top; (top = max_tile(b)) >= HALVE_FROM;) {
        u32 there = 0;
        int gap = top - 1;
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
    return b;
}

/* ---- random numbers ---- */

/* The test games': mulberry32, one number for the cell and one for the tile (src/core/rng.ts, board.ts) */
static inline u32 next_random(u32 *s)
{
    u32 t = *s += 0x6d2b79f5;
    t = (t ^ t >> 15) * (t | 1);
    t ^= t + (t ^ t >> 7) * (t | 61);
    return t ^ t >> 14;
}
static inline u32 mix_seed(u32 a, u32 b, u32 c)
{
    u32 h = a ^ 0x9e3779b9;
    h = (h ^ h >> 16) * 0x85ebca6b ^ b;
    h = (h ^ h >> 13) * 0xc2b2ae35 ^ c;
    return h ^ h >> 16;
}
#define FOURS 429496730u /* a tenth of 2^32: how often a new tile is a 4 */

static inline u64 spawn(u64 b, u32 *s)
{
    int empty = __builtin_popcountll(empty_cells(b));
    int k = next_random(s) / 4294967296.0 * empty;
    return put_tile(b, k, next_random(s) < FOURS ? 2 : 1);
}

/* The practice games': splitmix64, one number for both, because it's faster */
static inline u64 next_random64(u64 *s)
{
    u64 z = *s += 0x9E3779B97F4A7C15ULL;
    z = (z ^ z >> 30) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ z >> 27) * 0x94D049BB133111EBULL;
    return z ^ z >> 31;
}
static inline u64 spawn_fast(u64 b, u64 *s)
{
    u64 z = next_random64(s);
    return put_tile(b, (z >> 32) * __builtin_popcountll(empty_cells(b)) >> 32, (u32)z < FOURS ? 2 : 1);
}

/* ---- the network ----
 * 8 patterns of 6 cells and 5 of 4 cells, each looked up in all 8 rotations and reflections of the board: 104 weights
 * add up to a board's value. The small patterns know something about boards the large ones haven't met yet.
 * There is a set of tables for each stage of the game, by its largest tile. A set only has room for the tiles its
 * boards can hold, and the cells of a pattern that change most are next to each other in memory. */

#define LARGE 8
#define SMALL 5
#define LOOKUPS (8 * (LARGE + SMALL))
#define MAX_SETS 5

/* A weight and how it learns, in 8 bytes. Each weight has a learning rate of its own: |r|, the sum of its errors
 * divided by the sum of their sizes. It stays near 1 while the errors all point the same way, and gets near 0 once
 * they cancel out (temporal coherence learning). */
typedef struct {
    float w;
    u16 a;     /* top half of a float: the sum of the sizes of its errors. 0: never learned */
    int16_t r; /* in 1/32767ths */
} cell_t;

typedef struct {
    int from, base; /* for boards whose largest tile is at least `from`; how many different tiles it tells apart */
    u32 small;      /* where its tables for the small patterns are, 65536 weights each */
    u32 at, tab, cube;
    u16 digits[4096]; /* three cells as one number */
} set_t;

static cell_t *cells;
static size_t ncells;
static set_t sets[MAX_SETS];
static int nsets, set_of[5];
/* What a board is worth that nothing is known about. High, so that it tries everything (optimistic learning). */
static float unknown;

static void build_sets(const int *from, int n)
{
    size_t at = (size_t)n * SMALL << 16; /* all small ones first */
    nsets = n;
    for (int i = 0; i < n; i++) {
        set_t *s = &sets[i];
        s->from = from[i];
        s->base = i + 1 < n ? from[i + 1] : 16;
        s->cube = s->base * s->base * s->base;
        s->tab = s->cube * s->cube;
        s->small = i * SMALL << 16;
        s->at = at;
        at += (size_t)s->tab * LARGE;
        u32 top = s->base - 1;
        for (u32 g = 0; g < 4096; g++) {
            u32 a = g & 15, b = g >> 4 & 15, c = g >> 8;
            s->digits[g] = ((a < top ? a : top) * s->base + (b < top ? b : top)) * s->base + (c < top ? c : top);
        }
    }
    for (int l = 0; l < 5; l++)
        for (int i = 0; i < n; i++)
            if ((l ? 11 + l : 0) >= from[i])
                set_of[l] = i;
    ncells = at;
    /* memory is only used for the parts that training reaches */
    cells = mmap(NULL, ncells * sizeof *cells, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
    if (cells == MAP_FAILED) {
        perror("no memory for the network");
        exit(1);
    }
}

/* where a board's weights are */
static inline void look_up(u64 b, u32 *restrict ix)
{
    const set_t *S = &sets[set_of[level(b)]];
    u64 v = flip(b), t = transpose(b), h = mirror(t);
    u64 turned[8] = {b, v, mirror(b), mirror(v), t, h, flip(t), flip(h)};
    u32 g[8 * LARGE], *small = ix + 8 * LARGE;
    for (int s = 0; s < 8; s++) {
        u64 x = turned[s];
        g[s] = x & 0xFFFFFF;                                                      /* 0 1 2 3 4 5 */
        g[8 + s] = x >> 16 & 0xFFFFFF;                                            /* 4 5 6 7 8 9 */
        g[16 + s] = (x & 0xFFF) | (x >> 4 & 0xFFF000);                            /* 0 1 2 4 5 6 */
        g[24 + s] = (x >> 16 & 0xFFF) | (x >> 20 & 0xFFF000);                     /* 4 5 6 8 9 10 */
        g[32 + s] = (x & 0xFFF) | (x >> 8 & 0xFF000) | (x >> 16 & 0xF00000);      /* 0 1 2 5 6 9 */
        g[40 + s] = (x & 0xFF) | (x >> 8 & 0xFFFF00);                             /* 0 1 4 5 6 7 */
        g[48 + s] = (x & 0xFF) | (x >> 12 & 0xFFF00) | (x >> 20 & 0xF00000);      /* 0 1 5 6 7 10 */
        g[56 + s] = (x >> 4 & 0xFFF) | (x >> 8 & 0xFF000) | (x >> 16 & 0xF00000); /* 1 2 3 5 6 9 */
    }
    for (int s = 0; s < 8; s++) {
        u64 x = turned[s];
        small[s] = S->small + (x & 0xFFFF);                                            /* 0 1 2 3 */
        small[8 + s] = S->small + 0x10000 + (x >> 16 & 0xFFFF);                        /* 4 5 6 7 */
        small[16 + s] = S->small + 0x20000 + ((x & 0xFF) | (x >> 8 & 0xFF00));         /* 0 1 4 5 */
        small[24 + s] = S->small + 0x30000 + ((x >> 4 & 0xFF) | (x >> 12 & 0xFF00));   /* 1 2 5 6 */
        small[32 + s] = S->small + 0x40000 + ((x >> 20 & 0xFF) | (x >> 28 & 0xFF00));  /* 5 6 9 10 */
    }
    u32 at = S->at;
    for (int p = 0; p < LARGE; p++, at += S->tab)
        for (int s = 0; s < 8; s++)
            ix[p * 8 + s] = at + S->digits[g[p * 8 + s] & 4095] * S->cube + S->digits[g[p * 8 + s] >> 12];
}
/* Start loading them into the cache. Not with __builtin_prefetch: that becomes a prfm with a shifted index, which
 * makes a Raspberry Pi 5 (Cortex-A76) load the wrong memory and costs a third of the speed. */
static inline void fetch_from(const void *c)
{
#ifdef __aarch64__
    __asm__ volatile("prfm pldl1keep, [%0]" : : "r"(c));
#else
    __builtin_prefetch(c);
#endif
}
static inline void fetch(const u32 *ix)
{
    for (int i = 0; i < LOOKUPS; i++)
        fetch_from(&cells[ix[i]]);
}

/* A weight nobody has learned yet counts as the same weight in the set before (weight promotion), so a new stage of
 * the game starts from what the earlier ones learned. A tile the earlier set has no room for counts as its largest. */
static float inherited(u32 i)
{
    if (i < sets[0].at) { /* a small pattern's */
        for (int s = i / (SMALL << 16) - 1; s >= 0; s--) {
            u32 from = 0, top = sets[s].base - 1;
            for (int k = 0; k < 16; k += 4)
                from |= ((i >> k & 15) < top ? i >> k & 15 : top) << k;
            float w = cells[sets[s].small + (i % (SMALL << 16) & 0xF0000) + from].w;
            if (w != 0)
                return w;
        }
        return 0;
    }
    int s = nsets - 1;
    while (i < sets[s].at)
        s--;
    u32 pattern = (i - sets[s].at) / sets[s].tab, x = (i - sets[s].at) % sets[s].tab, digit[6];
    for (int k = 0; k < 6; k++, x /= sets[s].base)
        digit[k] = x % sets[s].base;
    while (s--) {
        u32 base = sets[s].base, from = 0;
        for (int k = 5; k >= 0; k--)
            from = from * base + (digit[k] < base ? digit[k] : base - 1);
        float w = cells[sets[s].at + pattern * sets[s].tab + from].w;
        if (w != 0)
            return w;
    }
    return 0;
}
static __attribute__((noinline)) float value_inherited(const u32 *ix)
{
    float sum = unknown;
    for (int i = 0; i < LOOKUPS; i++) {
        float w = cells[ix[i]].w;
        sum += w != 0 ? w : inherited(ix[i]);
    }
    return sum;
}
/* what a board is worth; *fresh: it uses weights nobody has learned yet */
static inline float value(const u32 *ix, int *fresh)
{
#ifdef WITH_NEON
    float32x4_t sum = vdupq_n_f32(0);
    uint32x4_t none = vdupq_n_u32(0);
    for (int i = 0; i < LOOKUPS; i += 4) {
        float32x4_t w = vld1q_dup_f32(&cells[ix[i]].w);
        w = vld1q_lane_f32(&cells[ix[i + 1]].w, w, 1);
        w = vld1q_lane_f32(&cells[ix[i + 2]].w, w, 2);
        w = vld1q_lane_f32(&cells[ix[i + 3]].w, w, 3);
        none = vorrq_u32(none, vceqzq_f32(w));
        sum = vaddq_f32(sum, w);
    }
    *fresh = ix[0] >= sets[0].at + sets[0].tab * LARGE && vmaxvq_u32(none);
    return __builtin_expect(*fresh, 0) ? value_inherited(ix) : vaddvq_f32(sum) + unknown;
#else
    /* added up in the same order, so both ways give the same moves */
    float sum[4] = {0};
    int none = 0;
    for (int i = 0; i < LOOKUPS; i++) {
        float w = cells[ix[i]].w;
        none |= w == 0;
        sum[i & 3] += w;
    }
    *fresh = ix[0] >= sets[0].at + sets[0].tab * LARGE && none;
    return __builtin_expect(*fresh, 0) ? value_inherited(ix) : (sum[0] + sum[1]) + (sum[2] + sum[3]) + unknown;
#endif
}

/* ---- the end of a practice game ----
 * Practice stops at the first 16384. Play gets to see boards from there on with their large tiles halved, so practice
 * would learn nothing that play looks up. What such a board is worth is frozen: the weights that practice had learned
 * for boards with a 16384 when it still played on, in 2 bytes each. A weight that it doesn't have counts as the same
 * one for an 8192, as everywhere. */
#define END_AT 14
static _Float16 *frozen; /* only the trainer has it */

/* where the tables for those boards are among all of them, the small patterns' first */
static inline const set_t *end_set(void) { return &sets[set_of[END_AT - 11]]; }
static inline size_t frozen_count(void) { return (SMALL << 16) + (size_t)end_set()->tab * LARGE; }
static inline bool is_frozen(size_t i)
{
    const set_t *S = end_set();
    return i < sets[0].at ? i - S->small < SMALL << 16 : i - S->at < (size_t)S->tab * LARGE;
}
static inline size_t frozen_at(size_t i)
{
    const set_t *S = end_set();
    return i < sets[0].at ? i - S->small : i - S->at + (SMALL << 16);
}
static inline void room_for_the_end(void)
{
    if (frozen)
        return;
    void *room = mmap(NULL, frozen_count() * sizeof *frozen, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
    if (room == MAP_FAILED) {
        perror("no memory for the network");
        exit(1);
    }
    frozen = room;
}
/* what a board after a move that made the first 16384 is worth */
static float end_value(u64 b)
{
    u32 ix[LOOKUPS];
    float sum = unknown;
    look_up(b, ix);
    for (int i = 0; i < LOOKUPS; i++) {
        const float w = frozen ? (float)frozen[frozen_at(ix[i])] : 0;
        sum += w != 0 ? w : inherited(ix[i]);
    }
    return sum;
}
static inline bool ends_practice(u64 after, int reward) { return reward >= 1 << END_AT && max_tile(after) >= END_AT; }

/* the best of the moves with a reward, or -1: its points plus what the board after it is worth */
static inline int best_by_value(const u64 after[4], const int reward[4], const int points[4])
{
    int best = -1, fresh;
    u32 ix[4][LOOKUPS];
    float top = 0;
    for (int d = 0; d < 4; d++)
        if (reward[d] >= 0) {
            look_up(after[d], ix[d]);
            fetch(ix[d]);
        }
    for (int d = 0; d < 4; d++) {
        if (reward[d] < 0)
            continue;
        float v = points[d] + (ends_practice(after[d], points[d]) ? end_value(after[d]) : value(ix[d], &fresh));
        if (best < 0 || v > top)
            top = v, best = d;
    }
    return best;
}
/* The network's move without looking ahead. It gets to see large tiles halved, and the points to go with them. */
static inline int network_move(u64 board, const u64 after[4], const int reward[4])
{
    u64 small[4];
    int points[4];
    all_moves(halved_fast(board), small, points);
    for (int d = 0; d < 4; d++)
        small[d] = halved_fast(after[d]);
    return best_by_value(small, reward, points);
}
/* The same in practice, which sees the tiles as they are, up to the first 16384. That makes play misjudge a few moves: one that makes a 16384
 * looks 79,000 points better than making it one move later. But when practice halved them too, the average fell from
 * 380,000 to 350,000 and lower, in three different ways. Large boards are worth something else then, and while the
 * network learns that, the errors reach back to the start of every game. */
static inline int practice_move(const u64 after[4], const int reward[4]) { return best_by_value(after, reward, reward); }

/* One move of a practice game, which goes to boards[] and rewards[]. False if the game is over, and then *end is what
 * its end is worth to the board before: nothing if no move is left, or the points for a 16384 and what comes after it. */
static inline bool practice_step(u64 *board, u64 *boards, float *rewards, int *length, float *end, u64 *seed)
{
    u64 after[4];
    int reward[4], d;
    all_moves(*board, after, reward);
    d = practice_move(after, reward);
    *end = 0;
    if (d < 0)
        return false;
    *board = spawn_fast(after[d], seed);
    if (ends_practice(after[d], reward[d])) {
        *end = reward[d] + end_value(after[d]);
        return false;
    }
    boards[*length] = after[d];
    rewards[(*length)++] = reward[d];
    return true;
}

#ifdef WITH_NEON
/* ---- learning ---- */

/* before learning, write down what the new weights inherit */
static __attribute__((noinline)) void inherit(const u32 *ix)
{
    for (int i = 0; i < LOOKUPS; i++)
        if (cells[ix[i]].w == 0)
            cells[ix[i]].w = inherited(ix[i]);
}

static inline uint32x4_t noise(uint32x4_t *s)
{
    uint32x4_t x = *s;
    x = veorq_u32(x, vshlq_n_u32(x, 13));
    x = veorq_u32(x, vshrq_n_u32(x, 17));
    x = veorq_u32(x, vshlq_n_u32(x, 5));
    return *s = x;
}

/* Move a board's value towards `err` higher: each weight takes its share of alpha * err, times its own learning rate.
 * Returns how far the value moved. The new statistics are rounded up or down by chance, so small steps still count. */
static inline float learn_board(cell_t *cells, const u32 *ix, float err, float alpha, uint32x4_t *rnd)
{
    if (err == 0)
        return 0;
    const float32x4_t one = vdupq_n_f32(1), e = vdupq_n_f32(err), size = vabsq_f32(e), step = vdupq_n_f32(alpha * err / LOOKUPS);
    float32x4_t rates = vdupq_n_f32(0);
    for (int i = 0; i < LOOKUPS; i += 4) {
        u32 *c0 = (u32 *)&cells[ix[i]], *c1 = (u32 *)&cells[ix[i + 1]], *c2 = (u32 *)&cells[ix[i + 2]], *c3 = (u32 *)&cells[ix[i + 3]];
        uint32x4x2_t c = {{vdupq_n_u32(0), vdupq_n_u32(0)}};
        c = vld2q_lane_u32(c0, c, 0);
        c = vld2q_lane_u32(c1, c, 1);
        c = vld2q_lane_u32(c2, c, 2);
        c = vld2q_lane_u32(c3, c, 3);
        float32x4_t w = vreinterpretq_f32_u32(c.val[0]);
        float32x4_t a = vreinterpretq_f32_u32(vshlq_n_u32(c.val[1], 16));
        float32x4_t r = vmulq_n_f32(vcvtq_f32_s32(vshrq_n_s32(vreinterpretq_s32_u32(c.val[1]), 16)), 1 / 32767.0f);
        float32x4_t rate = vbslq_f32(vceqzq_f32(a), one, vabsq_f32(r));
        rates = vaddq_f32(rates, rate);
        w = vfmaq_f32(w, step, rate);
        a = vaddq_f32(a, size);
        r = vaddq_f32(r, vdivq_f32(vfmsq_f32(e, r, size), a));
        uint32x4_t n = noise(rnd);
        uint32x4_t a_out = vshrq_n_u32(vaddq_u32(vreinterpretq_u32_f32(a), vshrq_n_u32(n, 16)), 16);
        float32x4_t part = vmulq_n_f32(vcvtq_f32_u32(vandq_u32(n, vdupq_n_u32(0xffff))), 1 / 65536.0f);
        int32x4_t r_out = vcvtmq_s32_f32(vfmaq_n_f32(part, r, 32767));
        c.val[0] = vreinterpretq_u32_f32(w);
        c.val[1] = vorrq_u32(a_out, vshlq_n_u32(vreinterpretq_u32_s32(r_out), 16));
        vst2q_lane_u32(c0, c, 0);
        vst2q_lane_u32(c1, c, 1);
        vst2q_lane_u32(c2, c, 2);
        vst2q_lane_u32(c3, c, 3);
    }
    return alpha * err / LOOKUPS * vaddvq_f32(rates);
}

/* Learn from a finished game, last board first: a board is worth the next move's reward plus the value of the board
 * after that, and the last one what practice_step() says about the end. With lambda above 0, part of the later errors is passed on directly.
 * Returns the sum of the squared errors. */
static inline double learn_game(const u64 *boards, const float *rewards, int n, float end, float alpha, float lambda, u64 *seed)
{
    enum { AHEAD = 3 }; /* boards ahead to load weights for */
    u32 ring[4][LOOKUPS];
    u64 r1 = next_random64(seed), r2 = next_random64(seed);
    uint32x4_t rnd = {(u32)r1 | 1, (r1 >> 32) | 1, (u32)r2 | 1, (r2 >> 32) | 1};
    double squares = 0;
    float target = end;
    for (int t = n - 1; t >= 0 && t > n - 1 - AHEAD; t--) {
        look_up(boards[t], ring[t & 3]);
        fetch(ring[t & 3]);
    }
    for (int t = n - 1; t >= 0; t--) {
        if (t >= AHEAD) {
            look_up(boards[t - AHEAD], ring[(t - AHEAD) & 3]);
            fetch(ring[(t - AHEAD) & 3]);
        }
        int fresh;
        float v = value(ring[t & 3], &fresh), err = target - v;
        if (fresh)
            inherit(ring[t & 3]);
        v += learn_board(cells, ring[t & 3], err, alpha, &rnd);
        squares += (double)err * err;
        target = rewards[t] + (1 - lambda) * v + lambda * target;
    }
    return squares;
}

#endif /* WITH_NEON */
#endif
