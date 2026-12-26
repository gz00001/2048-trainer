/*
 * Exact endgame tables: how likely is it to make the next big tile while the largest ones stay where they are?
 *
 *   six in place   A B C D     five in place   A B C D     seven in place   A B C D
 *                  E F . .                     E . . .                      E F G .
 *                  . . . .                     . . . .                      . . . .
 *                  . . . .                     . . . .                      . . . .
 *
 * With six or seven in place, a board is worth the chance of making tile T in the free cells. With five in place it is
 * the chance of making T twice: once in F's cell, and then again. No move may shift a tile that is in place, so the
 * chances are a little low: a player who may do that for a moment does better. Seven in place is the last step to a
 * 131072: 65536 32768 16384 8192 4096 2048 1024, and another 1024 to make in nine cells.
 *
 * Every board that can come up from an empty start is worked out once and kept. A new tile only ever adds to the sum of
 * the tiles, so no board can come back and a plain depth-first walk is enough.
 *
 * A chance takes 3 bytes: 11 bits to tell boards apart, 1 for "belongs in the bucket before" and 12 for the chance,
 * which is kept as 1 + 4094 times its square root: the chances of the last tiles are small, and need fine steps.
 * 21 of them and their number share the 64 bytes that memory is read in.
 */
#ifndef ENDGAME_H
#define ENDGAME_H

#include "engine.h"
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <time.h>

enum { FIVE, SIX, SEVEN, SHAPES }; /* how many are in place */
#define IN_PLACE(shape) (5 + (shape))
static const char *const SHAPE_NAME[SHAPES] = {"five in place, twice", "six in place", "seven in place"};
static const u64 FIXED[SHAPES] = {0xFFFFF, 0xFFFFFF, 0xFFFFFFF};
/* What they are while a table is made: none below 1024, and no two the same side by side. Seven don't fit 4 bits any
 * other way, and only their places matter. */
static const u64 STAND_IN[SHAPES] = {0xFEDCB, 0xFEDCBA, 0xFABCDEF};

/* Which T there are tables for: 256 and 512 with five in place, 128 up to 1024 with six, and 1024 with seven. No higher:
 * too many boards. */
static int lowest[SHAPES] = {8, 7, 10}, highest[SHAPES] = {9, 10, 10};

#define SLOTS 21
#define BUSY 128
typedef struct {
    uint8_t tag[SLOTS], mid[SLOTS], low[SLOTS];
    _Atomic uint8_t used; /* and BUSY while it is being written */
} bucket_t;
static bucket_t *buckets;
static u64 nbuckets, nkeys;
static int key_bits;
static u32 packed[11][65536]; /* four cells as one number, for each T */
static u64 first_key[SHAPES][11], pow4[11], pow8[11];
static _Atomic long long boards_kept, no_room;
static bool complete; /* all tables are made: a board that isn't there has no chance worth having */

/* Room for the tables. False if there is no memory, or if there would be so few buckets that two boards could look the
 * same. */
static bool make_room(double gigabytes)
{
    nkeys = 0;
    for (int shape = 0; shape < SHAPES; shape++)
        for (int T = lowest[shape]; T <= highest[shape]; T++) {
            pow4[T] = T * T * T * T;
            pow8[T] = pow4[T] * pow4[T];
            for (u32 v = 0; v < 65536; v++)
                packed[T][v] = (v & 15) + T * ((v >> 4 & 15) + T * ((v >> 8 & 15) + T * (v >> 12)));
            first_key[shape][T] = nkeys;
            nkeys += pow8[T] * (shape == FIVE ? T * T * T : shape == SIX ? T * T : T); /* 11, 10 or 9 free cells */
        }
    for (key_bits = 20; nkeys > 1ULL << key_bits; key_bits++)
        ;
    nbuckets = gigabytes * (1 << 30) / sizeof *buckets;
    if (nbuckets < 2 || (1ULL << key_bits) / nbuckets >= 1 << 11)
        return false;
    buckets = mmap(NULL, nbuckets * sizeof *buckets, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
    boards_kept = no_room = 0;
    complete = false;
    return buckets != MAP_FAILED;
}

/* a different number for every board of every table, well mixed */
static inline u64 key(u64 b, int T, int shape)
{
    const u64 all = (1ULL << key_bits) - 1;
    u64 free_cells = b >> 4 * IN_PLACE(shape);
    u64 k = first_key[shape][T] + packed[T][free_cells & 0xffff] + pow4[T] * packed[T][free_cells >> 16 & 0xffff] + pow8[T] * packed[T][free_cells >> 32];
    k = k * 0x9E3779B97F4A7C15ULL & all;
    k ^= k >> key_bits / 2;
    k = k * 0xD6E8FEB86659FD93ULL & all;
    return k ^ k >> key_bits / 2;
}
static inline u64 bucket_of(u64 k) { return (unsigned __int128)k * nbuckets >> key_bits; }

static inline int encode(float chance) { return 1 + (int)(sqrtf(chance) * 4094 + 0.5f); }
static inline float decode(int c) { float root = (c - 1) / 4094.0f; return root * root; }

/* 0: not there, otherwise the chance, encoded */
static inline int find(u64 k)
{
    u64 at = bucket_of(k);
    for (int next = 0; next < 2; next++) {
        const bucket_t *b = &buckets[at + next < nbuckets ? at + next : 0];
        int n = atomic_load_explicit(&b->used, memory_order_acquire) & ~BUSY;
        uint8x16_t tag = vdupq_n_u8(k), mid = vdupq_n_u8((k >> 8 & 7) << 5 | next << 4), high = vdupq_n_u8(0xf0);
        for (int from = 0; from < n; from += 16) {
            int first = from ? SLOTS - 16 : 0;
            uint8x16_t same = vandq_u8(vceqq_u8(vld1q_u8(b->tag + first), tag), vceqq_u8(vandq_u8(vld1q_u8(b->mid + first), high), mid));
            for (u64 m = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(same), 4)), 0); m;) {
                int i = __builtin_ctzll(m) >> 2;
                if (first + i < n)
                    return (b->mid[first + i] & 15) << 8 | b->low[first + i];
                m &= ~(15ULL << 4 * i);
            }
        }
        if (n < SLOTS)
            return 0;
    }
    return 0;
}
static void keep(u64 k, int chance)
{
    u64 at = bucket_of(k);
    for (int next = 0; next < 2; next++) {
        bucket_t *b = &buckets[at + next < nbuckets ? at + next : 0];
        uint8_t n;
        while ((n = atomic_fetch_or_explicit(&b->used, BUSY, memory_order_acquire)) & BUSY)
            ;
        if (find(k)) { /* another thread was faster */
            atomic_store_explicit(&b->used, n, memory_order_release);
            return;
        }
        if (n < SLOTS) {
            b->tag[n] = k;
            b->mid[n] = (k >> 8 & 7) << 5 | next << 4 | chance >> 8;
            b->low[n] = chance;
            atomic_store_explicit(&b->used, n + 1, memory_order_release);
            atomic_fetch_add_explicit(&boards_kept, 1, memory_order_relaxed);
            return;
        }
        atomic_store_explicit(&b->used, n, memory_order_release);
    }
    atomic_fetch_add_explicit(&no_room, 1, memory_order_relaxed);
}

/* the top bit of every cell that holds a T or more */
static inline u64 at_least(u64 b, int T)
{
    const u64 top = 0x8888888888888888ULL, one = 0x1111111111111111ULL;
    u64 low = b & ~top, high = b & top;
    return (T <= 8 ? high | (low + one * (8 - T)) : high & (low + one * (16 - T))) & top;
}

/* Good play hardly ever has two pairs of half-built tiles at once. Without such boards the large tables are a third
 * smaller, and the chances come out only a little too low. */
static inline bool messy(u64 free_tiles, int T)
{
    if (T < 9)
        return false;
    u32 seen = 0;
    int pairs = 0;
    for (u64 x = free_tiles; x; x >>= 4)
        if ((x & 15) >= 5) {
            pairs += seen >> (x & 15) & 1;
            seen |= 1u << (x & 15);
        }
    return pairs > 1;
}

static float work_out(u64 b, u64 k, int T, int shape, u64 *rng);

/* the chance for a board after a move, with its large tiles in place and T not made yet */
static inline float chance(u64 b, int T, int shape, u64 *rng)
{
    b = (b & ~FIXED[shape]) | STAND_IN[shape];
    u64 k = key(b, T, shape);
    int c = find(k);
    return c ? decode(c) : complete ? 0 : work_out(b, k, T, shape, rng);
}

/* and once T has just been made: with six or seven in place that was all, with five it must be in F's cell, and one more
 * to go */
static inline float made(u64 b, int T, int shape, u64 *rng)
{
    if (shape != FIVE)
        return 1;
    return (at_least(b, T) & ~FIXED[FIVE]) == 8ULL << 20 ? chance(b, T, SIX, rng) : 0;
}

typedef struct {
    u64 board, key;
    int spawn;
} child_t;
static float work_out(u64 b, u64 k, int T, int shape, u64 *rng)
{
    const u64 mask = FIXED[shape], fixed = b & mask;
    child_t todo[88]; /* eleven free cells, two tiles, four moves */
    float best[22], sum = 0;
    int n = 0, spawns = 0;
    for (u64 e = empty_cells(b); e; e &= e - 1)
        for (int tile = 1; tile <= 2; tile++, spawns++) {
            u64 after[4];
            int reward[4];
            best[spawns] = 0;
            all_moves(b | (e & -e) * tile, after, reward);
            for (int d = 0; d < 4; d++) {
                if (reward[d] < 0 || (after[d] & mask) != fixed)
                    continue;
                if (at_least(after[d], T) & ~mask)
                    best[spawns] = fmaxf(best[spawns], made(after[d], T, shape, rng));
                else if (!messy(after[d] & ~mask, T)) {
                    todo[n] = (child_t){after[d], key(after[d], T, shape), spawns};
                    __builtin_prefetch(&buckets[bucket_of(todo[n++].key)]);
                }
            }
        }
    /* first what is known already, then the rest, each thread in an order of its own so that they spread out */
    int left = 0;
    for (int i = 0; i < n; i++) {
        int c = find(todo[i].key);
        if (!c)
            todo[left++] = todo[i];
        else if (decode(c) > best[todo[i].spawn])
            best[todo[i].spawn] = decode(c);
    }
    for (int i = 0, turn = left ? next_random64(rng) % left : 0; i < left; i++) {
        child_t *t = &todo[(i + turn) % left];
        if (best[t->spawn] >= 1)
            continue;
        int c = find(t->key);
        float v = c ? decode(c) : work_out(t->board, t->key, T, shape, rng);
        if (v > best[t->spawn])
            best[t->spawn] = v;
    }
    for (int i = 0; i < spawns; i++)
        sum += best[i] * (i & 1 ? 0.1f : 0.9f);
    sum = spawns ? sum * 2 / spawns : 0;
    keep(k, encode(sum));
    return sum;
}

typedef struct {
    int T, shape, thread;
} job_t;
static void *solver(void *arg)
{
    const job_t *job = arg;
    u64 rng = 99 + 7919 * (u64)job->thread;
    chance(0, job->T, job->shape, &rng);
    return NULL;
}
static void build_table(int T, int shape, int threads)
{
    pthread_t t[16];
    job_t job[16];
    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setstacksize(&a, 64 << 20); /* it goes one board deeper for every new tile */
    for (int i = 0; i < threads; i++) {
        job[i] = (job_t){T, shape, i};
        if (pthread_create(&t[i], &a, solver, &job[i])) {
            perror("no thread for the tables");
            exit(1);
        }
    }
    for (int i = 0; i < threads; i++)
        pthread_join(t[i], NULL);
    pthread_attr_destroy(&a);
}

/* Forget the boards whose chance is below `least`. A search stops at a bucket that isn't full, so what didn't fit its
 * own bucket goes back there if there is room now. */
static void prune(float least)
{
    long long left = 0;
    for (u64 at = 0; at <= nbuckets; at++) { /* the first one twice: the last one's guests are in there */
        bucket_t *b = &buckets[at % nbuckets], *before = &buckets[(at + nbuckets - 1) % nbuckets];
        int n = 0;
        for (int j = 0; j < b->used; j++) {
            if (decode((b->mid[j] & 15) << 8 | b->low[j]) < least)
                continue;
            if (at && b->mid[j] & 16 && before->used < SLOTS) {
                int to = before->used++;
                before->tag[to] = b->tag[j];
                before->mid[to] = b->mid[j] & ~16;
                before->low[to] = b->low[j];
                continue;
            }
            b->tag[n] = b->tag[j];
            b->mid[n] = b->mid[j];
            b->low[n++] = b->low[j];
        }
        b->used = n;
    }
    for (u64 at = 0; at < nbuckets; at++)
        left += buckets[at].used;
    boards_kept = left;
}

/* All of them. The largest T first, because most of its boards have next to no chance and make room for the others; but
 * not the last step to a 131072, where every chance is small. And six in place before five, which need them. */
static void build_tables(int threads, bool tell)
{
    int top = 0, bottom = 15;
    for (int shape = 0; shape < SHAPES; shape++)
        top = highest[shape] > top ? highest[shape] : top, bottom = lowest[shape] < bottom ? lowest[shape] : bottom;
    for (int T = top; T >= bottom; T--)
        for (int i = 0; i < SHAPES; i++) {
            const int shape = (const int[]){SIX, SEVEN, FIVE}[i];
            struct timespec a, z;
            long long before = boards_kept;
            if (T < lowest[shape] || T > highest[shape])
                continue;
            clock_gettime(CLOCK_MONOTONIC, &a);
            build_table(T, shape, threads);
            if (T >= 10 && shape == SIX)
                prune(0.005f);
            clock_gettime(CLOCK_MONOTONIC, &z);
            if (tell)
                printf("%s, making %d: %.0f million boards in %ld s\n", SHAPE_NAME[shape], 1 << T, (boards_kept - before) / 1e6, (long)(z.tv_sec - a.tv_sec));
        }
    complete = true;
}

#endif
