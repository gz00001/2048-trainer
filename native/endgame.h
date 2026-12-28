/*
 * Exact endgame tables: how likely is it to make the next big tile while the largest ones stay where they are?
 *
 *   six in place   A B C D     five in place   A B C D     seven in place   A B C D
 *                  E F . .                     E . . .                      E F G .
 *                  . . . .                     . . . .                      . . . .
 *                  . . . .                     . . . .                      . . . .
 *
 * With six or seven in place, the last of them, F or G, is the smallest, a T. A board is worth the chance of joining
 * another T with it. That counts once the new one is beside it, to its right or below: the next move joins them. A T made
 * anywhere else counts for the chance that it gets there with one more tile on the board. With five in place it is the
 * chance of making T twice: once in F's cell, and then again. A move may shift a tile that is in place if the next one
 * puts it back: often the only way out. Seven in place is the last step to a 131072: 65536 32768 16384 8192 4096 2048 1024, and another 1024 to make in nine cells.
 *
 * Every board that can come up from an empty start is worked out once and kept. A new tile only ever adds to the sum of
 * the tiles, so no board can come back and a plain depth-first walk is enough.
 *
 * A chance takes 3 bytes: 12 bits to tell boards apart, 1 for "belongs in the bucket before" and 11 for the chance,
 * which is kept as 1 + 2046 times its square root: the chances of the last tiles are small, and need fine steps.
 * 21 of them and their number share the 64 bytes that memory is read in.
 */
#ifndef ENDGAME_H
#define ENDGAME_H

#include "engine.h"
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <time.h>
#include <unistd.h>

enum { FIVE, SIX, SEVEN, SHAPES }; /* how many are in place */
#define IN_PLACE(shape) (5 + (shape))
static const char *const SHAPE_NAME[SHAPES] = {"five in place, twice", "six in place", "seven in place"};
static const u64 FIXED[SHAPES] = {0xFFFFF, 0xFFFFFF, 0xFFFFFFF};
/* What they are while a table is made: none below 1024, and no two the same side by side. Seven don't fit 4 bits any
 * other way, and only their places matter. */
static const u64 STAND_IN[SHAPES] = {0xFEDCB, 0xFEDCBA, 0xFABCDEF};

/* Which T there are tables for: 256 up to 1024 with five in place, 128 up to 1024 with six, and 1024 with seven. */
static int lowest[SHAPES] = {8, 7, 10}, highest[SHAPES] = {10, 10, 10};

#define SLOTS 21
#define BUSY 128
typedef struct {
    uint8_t tag[SLOTS], mid[SLOTS], low[SLOTS];
    _Atomic uint8_t used; /* and BUSY while it is being written */
} bucket_t;
static bucket_t *buckets;
static u64 nbuckets, nkeys, per_key; /* buckets for a key, as a part of 2^64 */
static int key_bits;
static u32 packed[11][65536]; /* four cells as one number, for each T */
static u64 first_key[SHAPES][11], pow4[11], pow8[11];
static _Atomic long long boards_kept, no_room;
static atomic_bool complete; /* all tables are made: a board that isn't there has no chance worth having */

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
    if (nbuckets < 2 || nkeys / nbuckets >= (1 << 12) - 1)
        return false;
    per_key = (u64)(((unsigned __int128)nbuckets << 64) / nkeys);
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
    do { /* each step can be undone, so this ends at another number below nkeys for every one that it starts with */
        k = k * 0x9E3779B97F4A7C15ULL & all;
        k ^= k >> key_bits / 2;
        k = k * 0xD6E8FEB86659FD93ULL & all;
        k ^= k >> key_bits / 2;
    } while (k >= nkeys);
    return k;
}
/* fewer than 4096 keys in a row share a bucket, so 12 bits tell them apart */
static inline u64 bucket_of(u64 k) { return (u64)(((unsigned __int128)k * per_key) >> 64); }

static inline int encode(float chance) { return 1 + (int)(sqrtf(chance) * 2046 + 0.5f); }
static inline float decode(int c) { float root = (c - 1) / 2046.0f; return root * root; }

/* 0: not there, otherwise the chance, encoded */
static inline int find(u64 k)
{
    u64 at = bucket_of(k);
    for (int next = 0; next < 2; next++) {
        const bucket_t *b = &buckets[at + next < nbuckets ? at + next : 0];
        int n = atomic_load_explicit(&b->used, memory_order_acquire) & ~BUSY;
#ifdef WITH_NEON
        uint8x16_t tag = vdupq_n_u8(k), mid = vdupq_n_u8((k >> 8 & 15) << 4 | next << 3), high = vdupq_n_u8(0xf8);
        for (int from = 0; from < n; from += 16) {
            int first = from ? SLOTS - 16 : 0;
            uint8x16_t same = vandq_u8(vceqq_u8(vld1q_u8(b->tag + first), tag), vceqq_u8(vandq_u8(vld1q_u8(b->mid + first), high), mid));
            for (u64 m = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(same), 4)), 0); m;) {
                int i = __builtin_ctzll(m) >> 2;
                if (first + i < n)
                    return (b->mid[first + i] & 7) << 8 | b->low[first + i];
                m &= ~(15ULL << 4 * i);
            }
        }
#else
        const uint8_t tag = k, mid = (k >> 8 & 15) << 4 | next << 3;
        for (int i = 0; i < n; i++)
            if (b->tag[i] == tag && (b->mid[i] & 0xf8) == mid)
                return (b->mid[i] & 7) << 8 | b->low[i];
#endif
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
            b->mid[n] = (k >> 8 & 15) << 4 | next << 3 | chance >> 8;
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

/* Two pairs of half-built tiles at once are rare in good play. Without such boards a table is a quarter smaller, and the
 * chances come out a little too low: 63% instead of 67% for making 512 with six in place. */
static int tidy_from[SHAPES] = {9, 12, 12}; /* the lowest T for which they are left out */
static inline bool messy(u64 free_tiles, int T, int shape)
{
    if (T < tidy_from[shape])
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
static int trips = 1; /* how many new tiles may come while a large tile is out of place */
static float trip(u64 b, int T, int shape, int more, u64 *rng);

/* the chance for a board after a move, with its large tiles in place and T not made yet */
static inline float chance(u64 b, int T, int shape, u64 *rng)
{
    b = (b & ~FIXED[shape]) | STAND_IN[shape];
    u64 k = key(b, T, shape);
    int c = find(k);
    return c ? decode(c) : atomic_load_explicit(&complete, memory_order_relaxed) ? 0 : work_out(b, k, T, shape, rng);
}

/* Is there a T beside the last cell in place? */
static inline bool beside(u64 b, int T, int shape)
{
    const int last = IN_PLACE(shape) - 1;
    return at_least(b, T) & (8ULL << 4 * (last + 1) | 8ULL << 4 * (last + 4));
}
/* and if it was made somewhere else: the chance that it gets there with one more tile on the board */
static float finish(u64 b, int T, int shape)
{
    const u64 mask = FIXED[shape];
    float sum = 0;
    int n = 0;
    if (beside(b, T, shape))
        return 1;
    for (u64 e = empty_cells(b); e; e &= e - 1, n++)
        for (int tile = 1; tile <= 2; tile++) {
            u64 after[4];
            int reward[4];
            bool can = false;
            all_moves(b | (e & -e) * tile, after, reward);
            for (int d = 0; d < 4; d++)
                can |= reward[d] >= 0 && !((after[d] ^ b) & mask) && beside(after[d], T, shape);
            sum += can ? tile == 1 ? 0.9f : 0.1f : 0;
        }
    return n ? sum / n : 0;
}
/* and once T has just been made: with five in place it must be in F's cell, and one more to go */
static inline float made(u64 b, int T, int shape, u64 *rng)
{
    if (shape != FIVE)
        return finish(b, T, shape);
    return (at_least(b, T) & ~FIXED[FIVE]) == 8ULL << 20 ? chance(b, T, SIX, rng) : 0;
}

/* Are all large tiles in place after a move, as they were or, with five of them, as in a mirror? The fifth often ends up
 * that way when its row slides across. With more of them the smallest would no longer be the last one. *b becomes the
 * board as the tables have it. */
static inline bool at_home(u64 *b, int shape)
{
    const u64 all = FIXED[shape] & 0x8888888888888888ULL;
    if ((*b & FIXED[shape]) == STAND_IN[shape])
        return true;
    if (shape != FIVE)
        return false;
    u64 m = mirror(*b);
    if ((at_least(m, 11) & all) != all)
        return false;
    *b = (m & ~FIXED[shape]) | STAND_IN[shape];
    return true;
}

/* After a move that shifted large tiles: the chance if they go back where they belong within `more` new tiles. */
static float trip(u64 b, int T, int shape, int more, u64 *rng)
{
    const u64 mask = FIXED[shape];
    float sum = 0;
    int n = 0;
    for (u64 e = empty_cells(b); e; e &= e - 1, n++)
        for (int tile = 1; tile <= 2; tile++) {
            u64 after[4];
            int reward[4];
            float best = 0;
            all_moves(b | (e & -e) * tile, after, reward);
            for (int d = 0; d < 4 && best < 1; d++) {
                float v = 0;
                if (reward[d] < 0)
                    continue;
                if (at_home(&after[d], shape))
                    v = at_least(after[d], T) & ~mask ? made(after[d], T, shape, rng) : messy(after[d] & ~mask, T, shape) ? 0 : chance(after[d], T, shape, rng);
                else if (more > 1)
                    v = trip(after[d], T, shape, more - 1, rng);
                if (v > best)
                    best = v;
            }
            sum += best * (tile == 1 ? 0.9f : 0.1f);
        }
    return n ? sum / n : 0;
}

typedef struct {
    u64 board, key;
    int spawn;
} child_t;
static float work_out(u64 b, u64 k, int T, int shape, u64 *rng)
{
    const u64 mask = FIXED[shape];
    child_t todo[88]; /* eleven free cells, two tiles, four moves */
    struct {
        u64 board;
        int spawn;
    } out[88];
    float best[22], sum = 0;
    int n = 0, spawns = 0, nout = 0;
    for (u64 e = empty_cells(b); e; e &= e - 1)
        for (int tile = 1; tile <= 2; tile++, spawns++) {
            u64 after[4];
            int reward[4];
            best[spawns] = 0;
            all_moves(b | (e & -e) * tile, after, reward);
            for (int d = 0; d < 4; d++) {
                if (reward[d] < 0)
                    continue;
                if (!at_home(&after[d], shape)) {
                    if (trips)
                        out[nout].board = after[d], out[nout++].spawn = spawns;
                } else if (at_least(after[d], T) & ~mask)
                    best[spawns] = fmaxf(best[spawns], made(after[d], T, shape, rng));
                else if (!messy(after[d] & ~mask, T, shape)) {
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
    for (int i = 0; i < nout; i++)
        if (best[out[i].spawn] < 1) {
            float v = trip(out[i].board, T, shape, trips, rng);
            if (v > best[out[i].spawn])
                best[out[i].spawn] = v;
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
            if (decode((b->mid[j] & 7) << 8 | b->low[j]) < least)
                continue;
            if (at && b->mid[j] & 8 && before->used < SLOTS) {
                int to = before->used++;
                before->tag[to] = b->tag[j];
                before->mid[to] = b->mid[j] & ~8;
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

/* All of them, six in place before five, which need them. The largest T first, because most of its boards have next to no
 * chance and make room for the others; but the last step to a 131072, where every chance is small, at the end. */
static float hopeless = 0.003f;
static void build_tables(int threads, bool tell)
{
    static const int ORDER[SHAPES] = {SIX, FIVE, SEVEN};
    for (int turn = 0; turn < 2; turn++)
        for (int T = 15; T; T--)
            for (int i = turn ? 2 : 0; i < (turn ? 3 : 2); i++) {
                const int shape = ORDER[i];
                struct timespec a, z;
                long long before = boards_kept, all;
                if (T < lowest[shape] || T > highest[shape])
                    continue;
                clock_gettime(CLOCK_MONOTONIC, &a);
                build_table(T, shape, threads);
                all = boards_kept;
                if (shape == FIVE)
                    prune(hopeless);
                clock_gettime(CLOCK_MONOTONIC, &z);
                if (tell)
                    printf("%s, making %d: %.0f million boards in %ld s, %.0f million in all\n", SHAPE_NAME[shape], 1 << T, (all - before) / 1e6, (long)(z.tv_sec - a.tv_sec), boards_kept / 1e6), fflush(stdout);
            }
    complete = true;
}

/* The tables in a file, so that they are only made once. They are used right from there: whatever doesn't fit the memory
 * any more is read again. */
static void what_tables(u32 *head)
{
    u32 n = 0;
    memset(head, 0, 4096);
    head[n++] = 0x4C424154; /* "TABL" */
    head[n++] = 3;          /* what a chance means: change it with the way they are made */
    head[n++] = nbuckets, head[n++] = nbuckets >> 32, head[n++] = trips;
    for (int shape = 0; shape < SHAPES; shape++)
        head[n++] = lowest[shape], head[n++] = highest[shape], head[n++] = tidy_from[shape];
}
static bool use_tables(const char *path)
{
    static u32 head[1024], want[1024];
    int f = open(path, O_RDONLY);
    if (f < 0)
        return false;
    what_tables(want);
    void *all = MAP_FAILED;
    if (read(f, head, sizeof head) == sizeof head && !memcmp(head, want, sizeof head) && lseek(f, 0, SEEK_END) == (off_t)(sizeof head + nbuckets * sizeof *buckets))
        all = mmap(NULL, sizeof head + nbuckets * sizeof *buckets, PROT_READ, MAP_SHARED | MAP_POPULATE, f, 0);
    close(f);
    if (all == MAP_FAILED)
        return false;
    munmap(buckets, nbuckets * sizeof *buckets);
    buckets = (bucket_t *)((char *)all + sizeof head);
    madvise(all, sizeof head + nbuckets * sizeof *buckets, MADV_RANDOM);
    complete = true;
    return true;
}
static bool save_tables(const char *path)
{
    static u32 head[1024];
    char tmp[4096];
    const size_t size = nbuckets * sizeof *buckets, part = 32 << 20;
    snprintf(tmp, sizeof tmp, "%s.new", path);
    int f = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (f < 0)
        return false;
    what_tables(head);
    bool ok = write(f, head, sizeof head) == sizeof head;
    for (size_t at = 0; ok && at < size; at += part) { /* bit by bit, so that it never fills the memory a second time */
        const size_t n = size - at < part ? size - at : part;
        ok = write(f, (char *)buckets + at, n) == (ssize_t)n && !fdatasync(f);
        posix_fadvise(f, 0, 0, POSIX_FADV_DONTNEED);
    }
    ok = !close(f) && ok;
    if (ok && !rename(tmp, path))
        return true;
    unlink(tmp);
    return false;
}

/* The tables from the file, or if it doesn't have them, made now and written there. Without a path: only made. */
static __attribute__((unused)) void make_tables(int threads, const char *path)
{
    if (path && use_tables(path)) {
        printf("the tables are those in %s\n", path);
        return;
    }
    build_tables(threads, true);
    printf("%.0f million boards in the tables, %.2f million without room\n", boards_kept / 1e6, no_room / 1e6);
    if (path && !save_tables(path))
        perror(path);
}

#endif
