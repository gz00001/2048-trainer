/*
 * The whole network in one file, for train.c, bot.c and check.c.
 *
 * The file has a header, the tests so far, then every weight that has been learned, in blocks of 4096: which block,
 * which of its weights, and 6 bytes for each of those (the weight itself exactly, its learning rate less so). Then the
 * same for the roads to a 16384, a 32768 and a 65536 (chain.h), with 4 bytes for a weight. A checksum ends it. It is written
 * beside the old file and swapped in, so a power cut leaves one whole file, old or new.
 */
#ifndef NET_H
#define NET_H

#include "chain.h"
#include <errno.h>
#include <fcntl.h>
#include <stdbool.h>
#include <sys/stat.h>
#include <unistd.h>

/* the stages of the game that have tables of their own: from the start, and once there is a 4096, 8192, 16384, 32768 */
static const int STAGES[] = {0, 12, 13, 14, 15};
#define NSTAGES 5

#define FIRST_TILE 10 /* tests count the games that reach 1024 and up */
#define TILES 7       /* up to 65536 */
#define KEEP_TESTS 5000

typedef struct {
    int64_t at, moves; /* when, in ms since 1970, and after how many practice moves */
    double avg, err, site, alpha, reach[TILES];
    int32_t round, best; /* RECORD, KEPT, both or 0 */
} test_t;
#define RECORD 1 /* the best score so far */
#define KEPT 2   /* best.net is the network that was saved after this test */
#define LOOKED 4  /* a test that looks ahead, as the player does, right before a save */

/* what the file holds besides the weights */
static test_t *tests;
static int tests_made, round_now = 1;
static int64_t moves, games;
static double done_in_round;

/* Is the network better than the one in best.net, going by the last test of each? Not the same as a record: most
 * records are never saved, because there are many tests between two saves. */
static inline test_t *last_plain(void) /* the last test that doesn't look ahead, or NULL */
{
    for (int i = tests_made; i--;)
        if (!(tests[i].best & LOOKED))
            return &tests[i];
    return NULL;
}
static inline bool some_kept(void) /* there is a best network */
{
    for (int i = 0; i < tests_made; i++)
        if (tests[i].best & KEPT)
            return true;
    return false;
}
static inline bool beats_kept(void)
{
    const test_t *last = last_plain();
    if (!last)
        return false;
    for (int i = tests_made; i--;)
        if (tests[i].best & KEPT)
            return last->avg > tests[i].avg;
    return true;
}
/* The same for a network that was just tested looking ahead. Between two saves there is less to win than such a test can
 * tell, and the best of many tests is only the luckiest. So it is the newest network, unless that is clearly worse than the
 * last few that were saved. */
static inline bool worth_keeping(void)
{
    const test_t *t = &tests[tests_made - 1];
    double sum = 0, squares = 0;
    int n = 0;
    for (int i = tests_made - 1; i-- && n < 5;)
        if (tests[i].best & LOOKED)
            sum += tests[i].avg, squares += tests[i].err * tests[i].err, n++;
    return n ? t->avg > sum / n - sqrt(squares / n / n + t->err * t->err) : beats_kept();
}

#define MAGIC 0x3254454E38343032ULL     /* "2048NET2" */
#define MAGIC_OLD 0x3154454E38343032ULL /* "2048NET1": without roads */
#define BLOCK 4096
#define PIECE (4u << 20) /* read, written and summed in pieces of this size */

typedef struct {
    u64 magic;
    int32_t nsets, from[MAX_SETS], round, tests;
    u32 ncells;
    float unknown;
    int64_t moves, games;
    double done_in_round;
} header_t;
typedef struct { /* one for each road, before its weights */
    int32_t goal, first, from;
    u32 ncells;
    float scale[CHAINS + 1], rest[CHAINS + 1], apart;
} road_header_t;

typedef struct {
    int fd;
    bool failed;
    unsigned char *buf;
    size_t n, at; /* bytes in buf, and how many of them have been read */
    u64 sum, left; /* bytes left to read before the checksum */
} file_t;

static void sum_piece(file_t *f)
{
    size_t i = 0;
    for (; i + 8 <= f->n; i += 8) {
        u64 x;
        memcpy(&x, f->buf + i, 8);
        f->sum = (f->sum ^ x) * 0x9E3779B97F4A7C15ULL;
        f->sum ^= f->sum >> 32;
    }
    for (; i < f->n; i++)
        f->sum = (f->sum ^ f->buf[i]) * 0x100000001B3ULL;
}
static void write_out(file_t *f, const void *p, size_t n)
{
    for (const char *c = p; n && !f->failed;) {
        ssize_t got = write(f->fd, c, n);
        if (got > 0)
            c += got, n -= got;
        else if (errno != EINTR)
            f->failed = true;
    }
}
static void put(file_t *f, const void *p, size_t n)
{
    for (const unsigned char *c = p; n;) {
        size_t some = n < PIECE - f->n ? n : PIECE - f->n;
        memcpy(f->buf + f->n, c, some);
        f->n += some, c += some, n -= some;
        if (f->n == PIECE) {
            sum_piece(f);
            write_out(f, f->buf, f->n);
            f->n = 0;
        }
    }
}
static bool get(file_t *f, void *p, size_t n)
{
    for (unsigned char *c = p; n;) {
        if (f->at == f->n) {
            f->at = f->n = 0;
            size_t want = f->left < PIECE ? f->left : PIECE;
            while (f->n < want) {
                ssize_t got = read(f->fd, f->buf + f->n, want - f->n);
                if (got == 0 || (got < 0 && errno != EINTR))
                    return false;
                if (got > 0)
                    f->n += got;
            }
            if (!want)
                return false;
            f->left -= want;
            sum_piece(f);
        }
        size_t some = n < f->n - f->at ? n : f->n - f->at;
        memcpy(c, f->buf + f->at, some);
        f->at += some, c += some, n -= some;
    }
    return true;
}

/* A learning rate in 2 bytes: the size of its errors to about 10%, and r finer the closer it is to 0. */
static void squeeze_rate(const cell_t *c, unsigned char out[2])
{
    int a = (c->a - (120 << 7)) >> 5, r = sqrtf(fabsf(c->r / 32767.0f)) * 127 + 0.5f;
    out[0] = a < 1 ? 1 : a > 255 ? 255 : a;
    out[1] = c->r < 0 ? 256 - r : r;
}
static void unsqueeze_rate(const unsigned char in[2], cell_t *c)
{
    c->a = (in[0] << 5) + (120 << 7) + 16;
    int r = in[1] < 128 ? in[1] : in[1] - 256;
    c->r = r * abs(r) * (32767.0f / (127 * 127));
}

/* A block of the general part's weights, with those for the end of a practice game out of `frozen`. In the file they look
 * like any other weight, with next to nothing that they have learned from. */
static const cell_t *with_frozen(const cell_t *all, size_t at, size_t n, cell_t *room)
{
    if (!frozen || (!is_frozen(at) && !is_frozen(at + n - 1)))
        return &all[at];
    for (size_t i = 0; i < n; i++) {
        const float w = is_frozen(at + i) ? (float)frozen[frozen_at(at + i)] : 0;
        room[i] = is_frozen(at + i) ? (cell_t){.w = w, .a = w != 0} : all[at + i];
    }
    return room;
}

/* a weight of this stage that nobody has learned */
static road_cell_t rest_of(const road_t *R, int w) { return small_cell((cell_t){.w = R->rest[w]}); }
static const cell_t *in_full(const road_cell_t *all, size_t n, cell_t *room)
{
    for (size_t i = 0; i < n; i++)
        room[i] = full_cell(all[i]);
    return room;
}

/* The weights that aren't what they are in a network that knows nothing, and a block with the number ~0 to end them. For
 * a road that is `rest`, which differs from stage to stage. */
static void put_weights(file_t *f, const road_t *R)
{
    const size_t count = R ? R->ncells : ncells;
    const int size = R ? 2 : 4;
    size_t next = R ? 0 : count; /* where the next stage starts */
    int rest = 0;
    static cell_t room[BLOCK];
    for (size_t at = 0; at < count && !f->failed; at += BLOCK) {
        u64 which[BLOCK / 64] = {0}, any = 0;
        size_t n = count - at < BLOCK ? count - at : BLOCK;
        const cell_t *now = R ? in_full(&R->cells[at], n, room) : with_frozen(cells, at, n, room);
        for (size_t i = 0; i < n; i++) {
            const cell_t *c = &now[i];
            if (at + i == next) {
                const int w = stage_of(R, next);
                rest = in_steps(full_cell(rest_of(R, w)).w);
                next += stage_cells(R, w);
            }
            if (R ? c->r != 0 || in_steps(c->w) != rest : c->a != 0)
                which[i / 64] |= 1ull << i % 64, any = 1;
        }
        if (!any)
            continue;
        u32 block = at / BLOCK;
        put(f, &block, sizeof block);
        put(f, which, sizeof which);
        for (size_t i = 0; i < n; i++) {
            const cell_t *c = &now[i];
            unsigned char out[6];
            if (!(which[i / 64] >> i % 64 & 1))
                continue;
            memcpy(out, R ? (const void *)&(int16_t){in_steps(c->w)} : &c->w, size);
            squeeze_rate(c, out + size);
            put(f, out, size + 2);
        }
    }
    put(f, &(u32){~0u}, 4);
}
/* To cells, or to a road's weights without how they learn. Of the general part's for boards with a 16384 or more, the
 * trainer only keeps those for the end of a practice game, frozen, and the player none (engine.h). */
static bool get_weights(file_t *f, road_t *R)
{
    const size_t count = R ? R->ncells : ncells;
    const int size = R ? 2 : 4;
    for (;;) {
        u32 block;
        u64 which[BLOCK / 64];
        if (!get(f, &block, sizeof block))
            return false;
        if (block == ~0u)
            return true;
        if (block >= (count + BLOCK - 1) / BLOCK || !get(f, which, sizeof which))
            return false;
        for (int i = 0; i < BLOCK; i++) {
            const size_t at = (size_t)block * BLOCK + i;
            unsigned char in[6];
            int16_t steps;
            if (!(which[i / 64] >> i % 64 & 1))
                continue;
            if (at >= count || !get(f, in, size + 2))
                return false;
            if (!R && at >= (at < sets[0].at ? end_set()->small : end_set()->at)) {
                float w;
                memcpy(&w, in, 4);
                if (frozen && is_frozen(at)) {
                    _Float16 rounded = fminf(fmaxf(w, -65504), 65504);
                    frozen[frozen_at(at)] = rounded == 0 && w != 0 ? copysignf(1e-7f, w) : rounded; /* 0 is a weight that it doesn't have */
                }
                continue;
            }
            memcpy(&steps, in, 2);
            if (R && R->weights) {
                R->weights[at] = steps;
                continue;
            }
            cell_t c = {.w = steps * (1.0f / FINE)};
            if (!R)
                memcpy(&c.w, in, 4);
            unsqueeze_rate(in + size, &c);
            if (R)
                R->cells[at] = small_cell(c);
            else
                cells[at] = c;
        }
    }
}
static void put_road(file_t *f, const road_t *R)
{
    road_header_t h = {.goal = R->goal, .first = R->first, .from = R->from, .ncells = R->ncells, .apart = R->apart};
    memcpy(h.scale, R->scale, sizeof h.scale);
    memcpy(h.rest, R->rest, sizeof h.rest);
    put(f, &h, sizeof h);
    put_weights(f, R);
}
static bool get_road(file_t *f, bool to_learn)
{
    road_header_t h;
    if (!get(f, &h, sizeof h) || h.goal <= SMALLEST + EARLY || h.goal > 16 || h.first < 1 || h.first > EARLY)
        return false;
    road_t *R = roads[h.goal] ? roads[h.goal] : build_road(h.goal, h.first, to_learn);
    /* a road that is longer now has more weights, after those in the file */
    if (h.first < R->first || h.ncells != (h.first > R->first ? R->sets[h.first - 1].at : R->ncells) || h.from < h.first || h.from > longest(R))
        return false;
    R->from = h.from, R->apart = h.apart;
    memcpy(R->scale, h.scale, sizeof h.scale);
    memcpy(R->rest, h.rest, sizeof h.rest);
    for (int w = h.from; w <= longest(R); w++) {
        const chain_set_t *S = &R->sets[w];
        const size_t end = S->at + stage_cells(R, w);
        for (size_t i = S->at; i < end && R->rest[w] != 0; i++)
            if (R->cells)
                R->cells[i] = rest_of(R, w);
            else
                R->weights[i] = in_steps(R->rest[w]);
    }
    return get_weights(f, R);
}

static inline bool write_net(const char *path, u64 *size)
{
    char tmp[4200];
    snprintf(tmp, sizeof tmp, "%s.new", path);
    file_t f = {.fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644), .buf = malloc(PIECE)};
    f.failed = f.fd < 0 || !f.buf;
    if (!f.failed) {
        header_t h = {.magic = MAGIC, .nsets = nsets, .ncells = ncells, .round = round_now, .tests = tests_made, .unknown = unknown, .moves = moves, .games = games, .done_in_round = done_in_round};
        u32 started = 0;
        for (int i = 0; i < nsets; i++)
            h.from[i] = sets[i].from;
        put(&f, &h, sizeof h);
        put(&f, tests, tests_made * sizeof *tests);
        put_weights(&f, NULL);
        for (int goal = 0; goal <= 16; goal++)
            started += roads[goal] && roads[goal]->from < CHAINS;
        put(&f, &started, sizeof started);
        for (int goal = 0; goal <= 16; goal++)
            if (roads[goal] && roads[goal]->from < CHAINS)
                put_road(&f, roads[goal]);
        sum_piece(&f);
        write_out(&f, f.buf, f.n);
        write_out(&f, &f.sum, sizeof f.sum);
        f.failed = f.failed || fsync(f.fd);
    }
    int why = errno;
    if (f.fd >= 0) {
        *size = lseek(f.fd, 0, SEEK_CUR);
        posix_fadvise(f.fd, 0, 0, POSIX_FADV_DONTNEED); /* that memory is for others */
        close(f.fd);
    }
    free(f.buf);
    if (!f.failed && rename(tmp, path) == 0) {
        *(strrchr(tmp, '/') ?: tmp) = 0;
        int d = open(*tmp ? tmp : ".", O_RDONLY | O_DIRECTORY); /* and the new name */
        if (d >= 0) {
            fsync(d);
            close(d);
        }
        return true;
    }
    if (!f.failed)
        why = errno;
    unlink(tmp); /* half a file on a full card helps nobody */
    errno = why;
    return false;
}

/* nothing is learned any more */
static inline void forget_all(void)
{
    madvise(cells, ncells * sizeof *cells, MADV_DONTNEED); /* all zeros again */
    if (frozen)
        madvise(frozen, frozen_count() * sizeof *frozen, MADV_DONTNEED);
    for (int goal = 0; goal <= 16; goal++)
        if (roads[goal]) {
            road_t *R = roads[goal];
            madvise(R->cells ? (void *)R->cells : (void *)R->weights, R->ncells * (R->cells ? sizeof *R->cells : sizeof *R->weights), MADV_DONTNEED);
            know_nothing(R);
        }
}

/* 1 if loaded, 0 if there is no such file, -1 if it is damaged or for another network. Roads that aren't built yet are
 * built as they are in the file, with how every weight learns if they are `to_learn`. */
static inline int read_net(const char *path, bool to_learn)
{
    struct stat st;
    file_t f = {.fd = open(path, O_RDONLY)};
    if (f.fd < 0)
        return errno == ENOENT ? 0 : -1;
    if (to_learn)
        room_for_the_end();
    f.buf = malloc(PIECE);
    road_t *before[17];
    memcpy(before, roads, sizeof before);
    bool ok = f.buf && fstat(f.fd, &st) == 0 && st.st_size > (off_t)(sizeof(header_t) + 8);
    f.left = ok ? st.st_size - 8 : 0;
    header_t h;
    u32 more = 0;
    ok = ok && get(&f, &h, sizeof h) && (h.magic == MAGIC || h.magic == MAGIC_OLD) && h.nsets == nsets && h.ncells == ncells && h.tests >= 0 && h.tests <= KEEP_TESTS;
    for (int i = 0; ok && i < nsets; i++)
        ok = h.from[i] == sets[i].from;
    ok = ok && get(&f, tests, h.tests * sizeof *tests) && get_weights(&f, NULL);
    ok = ok && (h.magic == MAGIC_OLD || get(&f, &more, sizeof more));
    while (ok && more--)
        ok = get_road(&f, to_learn);
    u64 sum;
    ok = ok && f.left == 0 && f.at == f.n && read(f.fd, &sum, 8) == 8 && sum == f.sum;
    posix_fadvise(f.fd, 0, 0, POSIX_FADV_DONTNEED);
    close(f.fd);
    free(f.buf);
    if (!ok) {
        forget_all();
        memcpy(roads, before, sizeof before); /* a damaged file can have a road in it that nobody asked for */
        return -1;
    }
    unknown = h.unknown;
    round_now = h.round;
    tests_made = h.tests;
    moves = h.moves;
    games = h.games;
    done_in_round = h.done_in_round;
    return 1;
}

#endif
