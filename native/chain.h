/*
 * A network for the road to one big tile, which says how likely it is to get there.
 *
 * On the way to a 65536 the board holds a 32768, then a 16384 too, then an 8192 and so on: a chain, each half the one
 * before. None of these can merge until a second one of the smallest is made, and then everything falls together. So
 * how many there are says what is still missing: with five of them (32768 down to 2048) that is a 1024, a sixth. On the
 * board they are written as codes: 13 is the smallest of the chain, which the next one has to be built beside, 14 the
 * one before it, and 15 any other. With two of them it is 14 and 15, with one it is 15.
 *
 * The network has tables of its own for each length of the chain. Its weights add up to a number x, and the chance is
 * scale / (1 + e^-x). The scale is about the best chance that boards with that chain have: early on that is small, and
 * without it the network would hardly see a difference between a good board and a lost one.
 *
 * It can't tell the tiles written as 15 apart. So a tile that isn't beside the one before it in the chain when the chain
 * gets longer costs a part of the chance right then (`apart`).
 *
 * With six tiles of the chain in place the tables of endgame.h know the exact chance (ends.h), and with five sometimes.
 * That is what the network learns from: how good are the boards on which the tables take over?
 *
 * chain.c trains it and bot.c plays with it: one network, a road_t, for each goal.
 */
#ifndef CHAIN_H
#define CHAIN_H

#include "engine.h"
#include <stdbool.h>

#define SMALLEST 5 /* the chain never goes below a 64: the last few tiles are played as they are */
#define CHAINS 11
#define DONE -1

typedef struct {
    u32 at, small, tab, small_tab, cube, square, base;
    u16 digits[4096];
} chain_set_t;
/* Training needs how every weight learns (cells). Playing needs only the weights, in steps of 1/FINE: a quarter of the
 * memory. */
#define FINE 2048
typedef struct {
    int goal; /* the tile on the way: 16 is a 65536 */
    int from; /* it knows boards with at least this many tiles of the chain */
    size_t ncells;
    cell_t *cells;
    int16_t *weights;
    float scale[CHAINS + 1];
    float apart; /* what is left of the chance when two tiles of the chain that follow each other aren't side by side */
    chain_set_t sets[CHAINS];
} road_t;
static inline int wanted(const road_t *R, int length) { return R->goal - 1 - length; }
static inline int longest(const road_t *R) { return R->goal - 1 - SMALLEST; }

/* ---- the game ---- */

/* How a row moves: with a chain of one, two, or more tiles, and with the longest, where two 32 make its last tile */
#define KINDS 4
static u16 chain_left[KINDS][65536], chain_right[KINDS][65536];
static inline int kind_of(const road_t *R, int length) { return length == longest(R) ? 3 : length < 3 ? length - 1 : 2; }
static inline int last_code(int length) { return length < 3 ? 16 - length : 13; } /* of the smallest one */

static void build_chain_rows(void)
{
    for (int kind = 0; kind < KINDS; kind++) {
        const u32 last = last_code(kind + 1);
        for (u32 v = 0; v < 65536; v++) {
            u32 out[4] = {0}, n = 0, waiting = 0;
            for (int k = 0; k < 4; k++) {
                u32 x = v >> 4 * k & 15;
                if (!x)
                    continue;
                if (waiting == x && x <= last) {
                    out[n++] = kind == 3 && x == SMALLEST ? last : x < 15 ? x + 1 : 15;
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
            chain_left[kind][v] = to;
            chain_right[kind][mirror_row(v)] = mirror_row(to);
        }
    }
}
static inline void chain_moves(const road_t *R, u64 b, int length, u64 after[4])
{
    const int kind = kind_of(R, length);
    u64 t = transpose(b);
    after[UP] = transpose(slide(chain_left[kind], t));
    after[RIGHT] = slide(chain_right[kind], b);
    after[DOWN] = transpose(slide(chain_right[kind], t));
    after[LEFT] = slide(chain_left[kind], b);
}
/* the lowest bit of every cell that holds v */
static inline u64 cells_with(u64 b, int v) { return empty_cells(b ^ v * 0x1111111111111111ULL); }
static inline bool two(u64 m) { return m & (m - 1); }

/* is one tile v beside a tile w? */
static inline bool side_by_side(u64 b, int v, int w)
{
    u64 m = cells_with(b, v), n = cells_with(b, w);
    return n & (m << 16 | m >> 16 | (m & 0x0FFF0FFF0FFF0FFFULL) << 4 | (m & 0xFFF0FFF0FFF0FFF0ULL) >> 4);
}
/* After a move from `before` to *b: has the chain got longer? Returns its length, or DONE if its smallest tile was
 * there twice and those two have merged. *left is the part of the chance that is left (see above). */
static inline int settle(const road_t *R, u64 before, u64 *b, int length, float *left)
{
    const int last = last_code(length);
    u64 m = cells_with(*b, last);
    *left = 1;
    if (!m || two(m)) { /* two of them: they have to merge first */
        if (!m && length > 1 && !side_by_side(*b, last + 1, last + 1))
            *left = R->apart;
        return m ? length : DONE;
    }
    if (__builtin_expect(two(cells_with(before, last)), 0))
        return DONE;
    while (length < longest(R) && (m = cells_with(*b, wanted(R, length)))) {
        *b &= ~(m * 15);
        if (length > 1 && !side_by_side(*b, last_code(length), last_code(length) + 1))
            *left *= R->apart;
        if (length >= 3) /* 14 becomes 15, 13 becomes 14 */
            *b += cells_with(*b, 14) | cells_with(*b, 13);
        length++;
        *b |= m * last_code(length);
        if (two(m))
            break;
    }
    return length;
}

/* A board with its real tiles, as this network sees it: its largest tile is the start of the chain, whatever its size.
 * Returns how long the chain is. It ends at a tile that is there twice (*pair). */
static inline int chain_of(const road_t *R, const uint8_t *cells16, u64 *board, bool *pair)
{
    int top = 0, length = 0, there[32] = {0};
    u64 b = 0;
    for (int k = 0; k < 16; k++) {
        top = cells16[k] > top ? cells16[k] : top;
        there[cells16[k]]++;
    }
    *pair = false;
    while (length < longest(R) && top > length && there[top - length] && !*pair)
        *pair = there[top - length++] > 1;
    const int last = top - length + 1, code = last_code(length);
    for (int k = 0; k < 16; k++) {
        int v = cells16[k];
        b |= (u64)(v < last ? v : code + v - last < 15 ? code + v - last : 15) << 4 * k;
    }
    *board = b;
    return length;
}

/* ---- the network ---- */

static void build_road(road_t *R, int goal, bool to_learn)
{
    size_t at = 0;
    memset(R, 0, sizeof *R);
    R->goal = goal;
    R->from = CHAINS;
    R->apart = 0.6f;
    for (int w = 0; w <= CHAINS; w++)
        R->scale[w] = 1;
    for (int w = 1; w <= longest(R); w++) {
        chain_set_t *s = &R->sets[w];
        const u32 codes = w < 3 ? w : 3, small = wanted(R, w) + (w == longest(R)); /* nothing, and the tiles before the one wanted */
        s->base = small + codes;
        s->square = s->base * s->base;
        s->cube = s->square * s->base;
        s->tab = s->cube * s->cube;
        s->small_tab = s->square * s->square;
        s->at = at;
        at += (size_t)s->tab * LARGE;
        s->small = at;
        at += (size_t)s->small_tab * SMALL;
        for (u32 g = 0; g < 4096; g++) {
            u32 n = 0;
            for (int k = 0; k < 12; k += 4) {
                u32 v = g >> k & 15;
                n = n * s->base + (v >= 16 - codes ? s->base - 16 + v : v < small ? v : small - 1);
            }
            s->digits[g] = n;
        }
    }
    R->ncells = at;
    void *room = mmap(NULL, at * (to_learn ? sizeof *R->cells : sizeof *R->weights), PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
    if (room == MAP_FAILED) {
        perror("no memory for the network");
        exit(1);
    }
    R->cells = to_learn ? room : NULL;
    R->weights = to_learn ? NULL : room;
}

/* where a board's weights are; the patterns are those of engine.h */
static inline void chain_look_up(const road_t *R, u64 b, int length, u32 *restrict ix)
{
    const chain_set_t *S = &R->sets[length];
    u64 v = flip(b), t = transpose(b), h = mirror(t);
    u64 turned[8] = {b, v, mirror(b), mirror(v), t, h, flip(t), flip(h)};
    u32 g[LARGE], f[SMALL];
    for (int s = 0; s < 8; s++) {
        u64 x = turned[s];
        g[0] = x & 0xFFFFFF;
        g[1] = x >> 16 & 0xFFFFFF;
        g[2] = (x & 0xFFF) | (x >> 4 & 0xFFF000);
        g[3] = (x >> 16 & 0xFFF) | (x >> 20 & 0xFFF000);
        g[4] = (x & 0xFFF) | (x >> 8 & 0xFF000) | (x >> 16 & 0xF00000);
        g[5] = (x & 0xFF) | (x >> 8 & 0xFFFF00);
        g[6] = (x & 0xFF) | (x >> 12 & 0xFFF00) | (x >> 20 & 0xF00000);
        g[7] = (x >> 4 & 0xFFF) | (x >> 8 & 0xFF000) | (x >> 16 & 0xF00000);
        f[0] = x & 0xFFFF;
        f[1] = x >> 16 & 0xFFFF;
        f[2] = (x & 0xFF) | (x >> 8 & 0xFF00);
        f[3] = (x >> 4 & 0xFF) | (x >> 12 & 0xFF00);
        f[4] = (x >> 20 & 0xFF) | (x >> 28 & 0xFF00);
        for (int p = 0; p < LARGE; p++)
            ix[p * 8 + s] = S->at + p * S->tab + S->digits[g[p] & 4095] * S->cube + S->digits[g[p] >> 12];
        for (int p = 0; p < SMALL; p++) /* the fourth cell as if two empty ones came after it */
            ix[(LARGE + p) * 8 + s] = S->small + p * S->small_tab + S->digits[f[p] & 4095] * S->base + S->digits[f[p] >> 12] / S->square;
    }
}
static inline void chain_fetch(const road_t *R, const u32 *ix)
{
    if (R->cells)
        for (int i = 0; i < LOOKUPS; i++)
            fetch_from(&R->cells[ix[i]]);
    else
        for (int i = 0; i < LOOKUPS; i++)
            fetch_from(&R->weights[ix[i]]);
}
static inline float chain_sum(const road_t *R, const u32 *ix)
{
    if (!R->cells) {
        int sum = 0;
        for (int i = 0; i < LOOKUPS; i++)
            sum += R->weights[ix[i]];
        return sum * (1.0f / FINE);
    }
    float sum[4] = {0};
    for (int i = 0; i < LOOKUPS; i++)
        sum[i & 3] += R->cells[ix[i]].w;
    return (sum[0] + sum[1]) + (sum[2] + sum[3]);
}
static inline float as_part(float x) { return 1 / (1 + expf(-x)); } /* of the scale */
static inline float as_chance(const road_t *R, float x, int length) { return R->scale[length] * as_part(x); }

/* The file: a header, the scales, and the blocks of weights that were learned */
#define ROAD_MAGIC 0x32414F52 /* "ROA2" */
#define ROAD_BLOCK 4096
static inline size_t road_block(const road_t *R, u32 block)
{
    size_t left = R->ncells - (size_t)block * ROAD_BLOCK;
    return left < ROAD_BLOCK ? left : ROAD_BLOCK;
}
static inline bool write_road(const road_t *R, const char *path)
{
    char tmp[4096];
    snprintf(tmp, sizeof tmp, "%s.new", path);
    FILE *f = fopen(tmp, "wb");
    if (!f)
        return false;
    u32 head[4] = {ROAD_MAGIC, R->goal, R->ncells, R->from};
    bool ok = fwrite(head, sizeof head, 1, f) == 1 && fwrite(R->scale, sizeof R->scale, 1, f) == 1 && fwrite(&R->apart, sizeof R->apart, 1, f) == 1;
    for (u32 block = 0; ok && block < (R->ncells + ROAD_BLOCK - 1) / ROAD_BLOCK; block++) {
        const cell_t *c = R->cells + (size_t)block * ROAD_BLOCK;
        size_t n = road_block(R, block);
        u32 any = 0;
        for (size_t i = 0; i < n; i++)
            any |= c[i].r != 0; /* a weight that is only what it started as doesn't count */
        if (any)
            ok = fwrite(&block, sizeof block, 1, f) == 1 && fwrite(c, sizeof *c, n, f) == n;
    }
    ok = fclose(f) == 0 && ok;
    return ok && rename(tmp, path) == 0;
}
/* 1: read, 0: there is no such file, -1: it is damaged or for another goal */
static inline int read_road(road_t *R, const char *path)
{
    static cell_t c[ROAD_BLOCK];
    FILE *f = fopen(path, "rb");
    u32 head[4], block;
    if (!f)
        return 0;
    bool ok = fread(head, sizeof head, 1, f) == 1 && head[0] == ROAD_MAGIC && head[1] == (u32)R->goal && head[2] == (u32)R->ncells && fread(R->scale, sizeof R->scale, 1, f) == 1 && fread(&R->apart, sizeof R->apart, 1, f) == 1;
    if (ok)
        R->from = head[3];
    while (ok && fread(&block, sizeof block, 1, f) == 1) {
        size_t at = (size_t)block * ROAD_BLOCK, n = at < R->ncells ? road_block(R, block) : 0;
        ok = n && fread(c, sizeof *c, n, f) == n;
        if (ok && R->cells)
            memcpy(R->cells + at, c, n * sizeof *c);
        for (size_t i = 0; ok && R->weights && i < n; i++)
            R->weights[at + i] = lrintf(fminf(fmaxf(c[i].w * FINE, -32767), 32767));
    }
    fclose(f);
    return ok ? 1 : -1;
}

/* ---- playing ---- */

/* The tables' chance for a board after a move, whose chain has just got as long as this; below 0 if they don't know it.
 * It is the least that the board is worth: in the tables the chain has to stay where it is, or come right back. */
typedef float (*known_t)(const road_t *R, u64 b, int length);
static float nothing_known(const road_t *R, u64 b, int length) { return (void)R, (void)b, (void)length, -1; }
static known_t known = nothing_known;

/* what a board after a move is worth: 1 if the last two have merged, or by the tables or the network */
static inline float chain_worth(const road_t *R, u64 b, int length, bool longer)
{
    u32 ix[LOOKUPS];
    float v;
    if (length == DONE)
        return 1;
    chain_look_up(R, b, length, ix);
    chain_fetch(R, ix);
    v = as_chance(R, chain_sum(R, ix), length);
    return longer ? fmaxf(v, known(R, b, length)) : v;
}

/* The best move without looking ahead: the board after it, how long its chain is and what is left of the chance (see
 * settle). Returns the move, or -1 if there is none. */
static inline int chain_choose(const road_t *R, u64 b, int length, u64 *next, int *next_length, float *next_left)
{
    u64 after[4];
    u32 ix[4][LOOKUPS];
    float left[4], top = 0;
    int w[4], best = -1;
    bool differ = false;
    chain_moves(R, b, length, after);
    for (int d = 0; d < 4; d++) {
        w[d] = -2;
        if (after[d] == b)
            continue;
        w[d] = settle(R, b, &after[d], length, &left[d]);
        differ |= w[d] != length;
        if (w[d] == length) {
            chain_look_up(R, after[d], length, ix[d]);
            chain_fetch(R, ix[d]);
        }
    }
    for (int d = 0; d < 4; d++) {
        if (w[d] == -2)
            continue;
        float v = w[d] != length ? left[d] * chain_worth(R, after[d], w[d], true) : chain_sum(R, ix[d]);
        if (differ && w[d] == length)
            v = as_chance(R, v, length);
        if (best < 0 || v > top)
            top = v, best = d;
    }
    if (best >= 0)
        *next = after[best], *next_length = w[best], *next_left = left[best];
    return best;
}

/* the same looking ahead: the chance, over every tile that can come */
#define CHAIN_SEEN 14
typedef struct {
    u64 board;
    int look;
    float chance;
} chain_seen_t;
static float chain_after(const road_t *R, chain_seen_t *seen, u64 b, int length, int look);
static float chain_best(const road_t *R, chain_seen_t *seen, u64 b, int length, int look, int *move)
{
    float top = -1, left[4];
    if (move)
        *move = -1;
    if (!look) {
        u64 next;
        int w;
        int d = chain_choose(R, b, length, &next, &w, left);
        if (move)
            *move = d;
        return d < 0 ? 0 : left[0] * chain_worth(R, next, w, w != length);
    }
    u64 after[4];
    chain_moves(R, b, length, after);
    for (int d = 0; d < 4; d++) {
        if (after[d] == b)
            continue;
        int w = settle(R, b, &after[d], length, &left[d]);
        float v = left[d];
        if (w != DONE)
            v *= fmaxf(chain_after(R, seen, after[d], w, look), w != length ? known(R, after[d], w) : -1);
        if (v > top) {
            top = v;
            if (move)
                *move = d;
        }
    }
    return top < 0 ? 0 : top;
}
static float chain_after(const road_t *R, chain_seen_t *seen, u64 b, int length, int look)
{
    if (!look)
        return chain_worth(R, b, length, false);
    /* the length is part of what the board means: 14 and 15 are other tiles in a longer chain */
    chain_seen_t *s = &seen[(b ^ (u64)(look << 4 | length) << 56) * 0x9E3779B97F4A7C15ULL >> (64 - CHAIN_SEEN)];
    if (s->board == b && s->look == (look << 4 | length))
        return s->chance;
    float twos = 0, fours = 0;
    u64 empty = empty_cells(b);
    for (u64 e = empty; e; e &= e - 1) {
        u64 cell = e & -e;
        twos += chain_best(R, seen, b | cell, length, look - 1, NULL);
        fours += chain_best(R, seen, b | cell << 1, length, look - 1, NULL);
    }
    float v = (0.9f * twos + 0.1f * fours) / __builtin_popcountll(empty);
    *s = (chain_seen_t){b, look << 4 | length, v};
    return v;
}

#endif
