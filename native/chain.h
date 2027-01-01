/*
 * The part of the network for the road to one big tile, a 16384, 32768 or 65536. It says how likely it is to get there.
 *
 * On the way to a 65536 the board holds a 32768, then a 16384 too, then an 8192 and so on: a chain, each half the one
 * before. None of these can merge until a second one of the smallest is made, and then everything falls together. So
 * how many there are says what is still missing: with five of them (32768 down to 2048) that is a 1024, a sixth. On the
 * board they are written as codes: 13 is the smallest of the chain, which the next one has to be built beside, 14 the
 * one before it, and 15 any other. With two of them it is 14 and 15, with one it is 15.
 *
 * There are tables for each length of the chain, from the road's `first` on: until then the other part plays (engine.h).
 * Its weights add up to a number x, and the chance is
 * scale / (1 + e^-x). The scale is about the best chance that boards with that chain have: early on that is small, and
 * without it the network would hardly see a difference between a good board and a lost one.
 *
 * It can't tell the tiles written as 15 apart. So a tile that isn't beside the one before it in the chain when the chain
 * gets longer costs a part of the chance right then (`apart`).
 *
 * With six tiles of the chain in place the tables of endgame.h know the exact chance (ends.h), and with five sometimes.
 * That is what the network learns from: how good are the boards on which the tables take over?
 *
 * late.h has the practice for it. A road_t is the part for one goal.
 */
#ifndef CHAIN_H
#define CHAIN_H

#include "engine.h"
#include <stdbool.h>

#define SMALLEST 5 /* the chain never goes below a 64: the last few tiles are played as they are */
#define CHAINS 11
#define DONE -1
#define EARLY 4 /* shorter chains than this came to a road later than the others */

typedef struct {
    u32 at, small, tab, small_tab, cube, square, base;
    u16 digits[4096];
} chain_set_t;
/* Playing needs only the weights, in steps of 1/FINE. Training needs how every weight learns too, as in a cell_t
 * (engine.h), but there are so many that they get 5 bytes with everything. In `rate`, from the top: 5 bits for the power
 * of two that `a` is nearest to (0: it never learned), 1 for the sign of `r`, and 10 for the root of its size, which
 * makes the steps finer the closer it is to 0. `more` has 5 more bits of the weight and then 3 more of that root.
 *
 * `root`, with those 5 bits, is the root of the weight in UNITs, with the weight's sign, for the same reason: nearly all
 * weights are below 0.125. What a weight learns is rounded up or down by chance, and at a low strength that moves it
 * further than what it learned. Without `more`, weights that should be the same were four to nine times as far apart. */
#define FINE 2048
#define MOST 4 /* the largest weight */
#define ROOT_MOST 1048575 /* the largest root: 20 bits */
#define UNIT (MOST / ((float)ROOT_MOST * ROOT_MOST))
typedef struct __attribute__((packed)) {
    int16_t root;
    u16 rate;
    uint8_t more;
} road_cell_t;
#define ROOTS 8191
#define SEEN_FROM 122 /* 1 in those 5 bits is a float with an exponent of this + 1: 2^-4. 31 is 2^26 */
typedef struct {
    int goal; /* the tile on the way: 16 is a 65536 */
    int first; /* it has tables for chains with at least this many tiles */
    int from;  /* it plays boards with at least this many: those stages have started to learn */
    size_t ncells;
    road_cell_t *cells;
    int16_t *weights;
    float scale[CHAINS + 1];
    float rest[CHAINS + 1]; /* what a weight that nobody has learned counts as */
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

static inline void build_chain_rows(void)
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

static road_t *roads[17]; /* by their goal */
static int shortest = 17; /* the goal of the first one */

/* besides its weights */
static void know_nothing(road_t *R)
{
    R->from = CHAINS;
    R->apart = 0.6f;
    for (int w = 0; w <= CHAINS; w++)
        R->scale[w] = 1, R->rest[w] = 0;
}
/* how many weights there are for one length of the chain, and which length a weight is for */
static inline size_t stage_cells(const road_t *R, int w) { return (size_t)R->sets[w].tab * LARGE + (size_t)R->sets[w].small_tab * SMALL; }
static inline int stage_of(const road_t *R, size_t i)
{
    int w = R->first;
    while (i < R->sets[w].at || i - R->sets[w].at >= stage_cells(R, w))
        w++;
    return w;
}
/* The tables of the early lengths come after all others, the longest first: a road that didn't have them yet can get them,
 * and what it knows stays where it is. */
static road_t *build_road(int goal, int first, bool to_learn)
{
    size_t at = 0;
    road_t *R = calloc(1, sizeof *R);
    R->goal = goal;
    R->first = first;
    know_nothing(R);
    for (int k = EARLY; k <= longest(R) + EARLY - first; k++) {
        const int w = k <= longest(R) ? k : longest(R) + EARLY - k;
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
    shortest = goal < shortest ? goal : shortest;
    return roads[goal] = R;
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
static inline int root_of(const road_cell_t *c) { return c->root * 32 + (c->more >> 3); }
static inline float chain_sum(const road_t *R, const u32 *ix)
{
    int64_t sum = 0;
    if (!R->cells) {
        for (int i = 0; i < LOOKUPS; i++)
            sum += R->weights[ix[i]];
        return sum * (1.0f / FINE);
    }
    for (int i = 0; i < LOOKUPS; i++) {
        const int64_t root = root_of(&R->cells[ix[i]]);
        sum += root * (root < 0 ? -root : root);
    }
    return sum * UNIT;
}

static inline int16_t in_steps(float w) { return lrintf(fminf(fmaxf(w * FINE, -32767), 32767)); }
static inline cell_t full_cell(road_cell_t c)
{
    const int seen = c.rate >> 11, root = (c.rate & 1023) << 3 | (c.more & 7), r = lrintf((float)root * root * (32767.0f / ((float)ROOTS * ROOTS)));
    const float w = root_of(&c);
    return (cell_t){.w = w * fabsf(w) * UNIT, .a = seen ? (seen + SEEN_FROM) << 7 : 0, .r = c.rate >> 10 & 1 ? -r : r};
}
static inline road_cell_t small_cell(cell_t c)
{
    const int seen = ((c.a + 64) >> 7) - SEEN_FROM, root = lrintf(sqrtf(abs(c.r) / 32767.0f) * ROOTS);
    const int w = lrintf(copysignf(fminf(sqrtf(fabsf(c.w) / UNIT), ROOT_MOST), c.w));
    return (road_cell_t){w >> 5, (c.a ? seen < 1 ? 1 : seen > 31 ? 31 : seen : 0) << 11 | (c.r < 0) << 10 | root >> 3, (w & 31) << 3 | (root & 7)};
}
#ifdef WITH_NEON
/* learn_board() of engine.h for a road. All three numbers are rounded up or down by chance, so that on average they come
 * out as they would in full, however small the step. */
static inline float learn_road_board(road_cell_t *all, const u32 *ix, float err, float alpha, uint32x4_t *rnd)
{
    if (err == 0)
        return 0;
    const float32x4_t one = vdupq_n_f32(1), e = vdupq_n_f32(err), size = vabsq_f32(e);
    const uint32x4_t low = vdupq_n_u32(0xffff), zero = vdupq_n_u32(0);
    float32x4_t rates = vdupq_n_f32(0);
#define CHANCE(n) vmulq_n_f32(vaddq_f32(vcvtq_f32_u32(n), vdupq_n_f32(0.5f)), 1 / 65536.0f) /* of 16 bits */
/* the root of x: the whole number below it, or the next as often as x is on its way to that one's square */
#define ROOT(x, n, most)                                                                                                \
    ({                                                                                                                  \
        const float32x4_t x_ = (x), under = vrndmq_f32(vsqrtq_f32(x_)), chance = CHANCE(n);                             \
        const uint32x4_t up = vcltq_f32(vmulq_f32(chance, vfmaq_n_f32(one, under, 2)), vfmsq_f32(x_, under, under));    \
        vminq_u32(vsubq_u32(vcvtq_u32_f32(under), up), vdupq_n_u32(most));                                              \
    })
    for (int i = 0; i < LOOKUPS; i += 4) {
        uint8_t *c0 = (uint8_t *)&all[ix[i]], *c1 = (uint8_t *)&all[ix[i + 1]], *c2 = (uint8_t *)&all[ix[i + 2]], *c3 = (uint8_t *)&all[ix[i + 3]];
        uint32x4_t c = vld1q_lane_u32((u32 *)c3, vld1q_lane_u32((u32 *)c2, vld1q_lane_u32((u32 *)c1, vld1q_lane_u32((u32 *)c0, zero, 0), 1), 2), 3);
        uint8x16_t more = vreinterpretq_u8_u32(zero);
        more = vld1q_lane_u8(c3 + 4, vld1q_lane_u8(c2 + 4, vld1q_lane_u8(c1 + 4, vld1q_lane_u8(c0 + 4, more, 0), 4), 8), 12);
        const uint32x4_t m = vreinterpretq_u32_u8(more), seen = vshrq_n_u32(c, 27), never = vceqzq_u32(seen);
        const int32x4_t high = vshrq_n_s32(vshlq_n_s32(vreinterpretq_s32_u32(c), 16), 16);
        float32x4_t w = vcvtq_f32_s32(vorrq_s32(vshlq_n_s32(high, 5), vreinterpretq_s32_u32(vshrq_n_u32(m, 3))));
        w = vmulq_f32(w, vabsq_f32(w));
        float32x4_t a = vreinterpretq_f32_u32(vbicq_u32(vshlq_n_u32(vaddq_u32(seen, vdupq_n_u32(SEEN_FROM)), 23), never));
        float32x4_t root = vcvtq_f32_u32(vorrq_u32(vshlq_n_u32(vandq_u32(vshrq_n_u32(c, 16), vdupq_n_u32(1023)), 3), vandq_u32(m, vdupq_n_u32(7))));
        float32x4_t rate = vmulq_n_f32(vmulq_f32(root, root), 1 / ((float)ROOTS * ROOTS));
        float32x4_t r = vreinterpretq_f32_u32(vorrq_u32(vreinterpretq_u32_f32(rate), vandq_u32(vshlq_n_u32(c, 5), vdupq_n_u32(1u << 31))));
        rate = vbslq_f32(never, one, rate);
        rates = vaddq_f32(rates, rate);
        a = vaddq_f32(a, size);
        r = vaddq_f32(r, vdivq_f32(vfmsq_f32(e, r, size), a));
        const uint32x4_t n = noise(rnd), n2 = noise(rnd);
        w = vfmaq_n_f32(w, rate, alpha * err / LOOKUPS / UNIT);
        const int32x4_t w_size = vreinterpretq_s32_u32(ROOT(vabsq_f32(w), vandq_u32(n, low), ROOT_MOST));
        const int32x4_t w_out = vbslq_s32(vcltzq_f32(w), vnegq_s32(w_size), w_size);
        /* the next power of two up as often as `a` is on its way there */
        int32x4_t seen_out = vsubq_s32(vreinterpretq_s32_u32(vshrq_n_u32(vaddq_u32(vreinterpretq_u32_f32(a), vshrq_n_u32(n2, 9)), 23)), vdupq_n_s32(SEEN_FROM));
        seen_out = vmaxq_s32(vminq_s32(seen_out, vdupq_n_s32(31)), vdupq_n_s32(1));
        const uint32x4_t root_out = ROOT(vmulq_n_f32(vabsq_f32(r), (float)ROOTS * ROOTS), vshrq_n_u32(n, 16), ROOTS);
        c = vorrq_u32(vandq_u32(vreinterpretq_u32_s32(vshrq_n_s32(w_out, 5)), low), vshlq_n_u32(vshrq_n_u32(root_out, 3), 16));
        c = vorrq_u32(c, vshrq_n_u32(vandq_u32(vreinterpretq_u32_f32(r), vdupq_n_u32(1u << 31)), 5));
        c = vorrq_u32(c, vshlq_n_u32(vreinterpretq_u32_s32(seen_out), 27));
        more = vreinterpretq_u8_u32(vorrq_u32(vshlq_n_u32(vandq_u32(vreinterpretq_u32_s32(w_out), vdupq_n_u32(31)), 3), vandq_u32(root_out, vdupq_n_u32(7))));
        vst1q_lane_u32((u32 *)c0, c, 0), vst1q_lane_u8(c0 + 4, more, 0);
        vst1q_lane_u32((u32 *)c1, c, 1), vst1q_lane_u8(c1 + 4, more, 4);
        vst1q_lane_u32((u32 *)c2, c, 2), vst1q_lane_u8(c2 + 4, more, 8);
        vst1q_lane_u32((u32 *)c3, c, 3), vst1q_lane_u8(c3 + 4, more, 12);
    }
#undef ROOT
#undef CHANCE
    return alpha * err / LOOKUPS * vaddvq_f32(rates);
}
#endif
static inline float as_part(float x) { return 1 / (1 + expf(-x)); } /* of the scale */
static inline float as_chance(const road_t *R, float x, int length) { return R->scale[length] * as_part(x); }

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
    float left[4] = {0}, top = 0;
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

static inline const road_t *if_on_it(const road_t *R, const uint8_t *cells16, u64 *board, int *length)
{
    bool pair;
    if (!R || R->from == CHAINS)
        return NULL;
    *length = chain_of(R, cells16, board, &pair);
    return pair || *length < R->from ? NULL : R;
}
/* The road that a board is on: to the tile twice as large as its largest. NULL if there is none, if its chain is too
 * short, or if one of its tiles is there twice: those are about to merge, and the other part of the network can do that.
 *
 * If that road can't help, a shorter one often can: with 32768 4096 2048 1024 the next thing to make is an 8192, and with
 * 32768 16384 4096 2048 too. The road to a 32768 does just that from 16384 8192 4096 2048 on, before anything else
 * merges. So it gets to see the tiles above the first gap halved, and the road to a 16384 after that.
 * `seen` is the board, and then those tiles are halved in it. */
static inline const road_t *road_of(uint8_t *seen, u64 *board, int *length)
{
    int top = 0, there[32] = {0};
    for (int k = 0; k < 16; k++)
        top = seen[k] > top ? seen[k] : top, there[seen[k]]++;
    for (; top + 1 >= shortest; top--) {
        const road_t *R = if_on_it(top < 16 ? roads[top + 1] : NULL, seen, board, length);
        if (R)
            return R;
        int gap = top;
        while (gap && there[gap] == 1)
            gap--;
        if (!gap || there[gap])
            return NULL;
        for (int v = gap; v < top; v++)
            there[v] = 1;
        there[top] = 0;
        for (int k = 0; k < 16; k++)
            seen[k] -= seen[k] > gap;
    }
    return NULL;
}

/* ---- looking ahead ----
 * The same, over every tile that can come. `likely` is the chance of the tiles on the way to a board, and from one that
 * is as unlikely as `unlikely` it looks no further. So it gets to look further where that matters: when few cells are
 * empty, and after a 2. */
static float unlikely = 0;
/* A move is only followed if its odds at first glance are at least this part of those of the best one. Where one move is
 * clearly best, which is most of the time, that leaves far less to look at, and so more time to look further. */
static float poor = 0;
#define CHAIN_SEEN 16 /* bits: how many boards a search remembers */
typedef struct {
    u64 board; /* mixed with the road, its length, and how far it looked from there */
    float chance, likely;
} chain_seen_t;
/* What it remembers of a board. The road and the length are part of what that means: 14 and 15 are other tiles in a
 * longer chain. */
static inline chain_seen_t *chain_slot(const road_t *R, chain_seen_t *seen, u64 *b, int length, int look)
{
    *b = (*b ^ (u64)(R->goal << 8 | look << 4 | length) * 0xD6E8FEB86659FD93ULL) * 0x9E3779B97F4A7C15ULL;
    return &seen[*b >> (64 - CHAIN_SEEN)];
}
static float chain_after(const road_t *R, chain_seen_t *seen, u64 b, int length, int look, float likely);
static float chain_best(const road_t *R, chain_seen_t *seen, u64 b, int length, int look, float likely, int *move)
{
    float top = -1, left[4];
    if (move)
        *move = -1;
    if (!look) {
        u64 next, key = b;
        int w;
        chain_seen_t *s = chain_slot(R, seen, &key, length, 0);
        if (!move && s->board == key)
            return s->chance;
        const int d = chain_choose(R, b, length, &next, &w, left);
        if (move)
            *move = d;
        const float v = d < 0 ? 0 : left[0] * chain_worth(R, next, w, w != length);
        *s = (chain_seen_t){key, v, 1};
        return v;
    }
    u64 after[4];
    u32 ix[4][LOOKUPS];
    int w[4];
    float glance[4] = {0}, first = 0;
    chain_moves(R, b, length, after);
    for (int d = 0; d < 4; d++) {
        w[d] = after[d] == b ? -2 : settle(R, b, &after[d], length, &left[d]);
        if (poor > 0 && w[d] >= 0) {
            chain_look_up(R, after[d], w[d], ix[d]);
            chain_fetch(R, ix[d]);
        }
    }
    for (int d = 0; d < 4 && poor > 0; d++)
        if (w[d] != -2) {
            glance[d] = left[d];
            if (w[d] != DONE)
                glance[d] *= fmaxf(as_chance(R, chain_sum(R, ix[d]), w[d]), w[d] != length ? known(R, after[d], w[d]) : -1);
            first = fmaxf(first, glance[d]);
        }
    for (int d = 0; d < 4; d++) {
        if (w[d] == -2 || glance[d] * (1 - first) < poor * first * (1 - glance[d]))
            continue;
        float v = left[d];
        if (w[d] != DONE)
            v *= fmaxf(chain_after(R, seen, after[d], w[d], look, likely), w[d] != length ? known(R, after[d], w[d]) : -1);
        if (v > top) {
            top = v;
            if (move)
                *move = d;
        }
    }
    return top < 0 ? 0 : top;
}
static float chain_after(const road_t *R, chain_seen_t *seen, u64 b, int length, int look, float likely)
{
    if (!look)
        return chain_worth(R, b, length, false);
    u64 key = b;
    chain_seen_t *s = chain_slot(R, seen, &key, length, look);
    if (s->board == key && s->likely >= likely)
        return s->chance;
    const u64 empty = empty_cells(b);
    const float part = likely / __builtin_popcountll(empty), two = 0.9f * part, four = 0.1f * part;
    float twos = 0, fours = 0;
    for (u64 e = empty; e; e &= e - 1) {
        u64 cell = e & -e;
        twos += chain_best(R, seen, b | cell, length, two <= unlikely ? 0 : look - 1, two, NULL);
        fours += chain_best(R, seen, b | cell << 1, length, four <= unlikely ? 0 : look - 1, four, NULL);
    }
    float v = (0.9f * twos + 0.1f * fours) / __builtin_popcountll(empty);
    *s = (chain_seen_t){key, v, likely};
    return v;
}

#endif
