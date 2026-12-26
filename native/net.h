/*
 * The network on the card, for train.c, play.c and check.c.
 *
 * The file has a header, the tests so far, then every weight that has been learned, in blocks of 4096: which block,
 * which of its weights, and 6 bytes for each of those (the weight itself exactly, its learning rate less so). A
 * checksum ends it. It is written beside the old file and swapped in, so a power cut leaves one whole file, old or new.
 */
#ifndef NET_H
#define NET_H

#include "engine.h"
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

/* what the file holds besides the weights */
static test_t *tests;
static int tests_made, round_now = 1;
static int64_t moves, games;
static double done_in_round;

/* Is the network better than the one in best.net, going by the last test of each? Not the same as a record: most
 * records are never saved, because there are many tests between two saves. */
static inline bool beats_kept(void)
{
    if (!tests_made)
        return false;
    for (int i = tests_made; i--;)
        if (tests[i].best & KEPT)
            return tests[tests_made - 1].avg > tests[i].avg;
    return true;
}

#define MAGIC 0x3154454E38343032ULL /* "2048NET1" */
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
static void squeeze(const cell_t *c, unsigned char out[6])
{
    memcpy(out, &c->w, 4);
    int a = (c->a - (120 << 7)) >> 5, r = sqrtf(fabsf(c->r / 32767.0f)) * 127 + 0.5f;
    out[4] = a < 1 ? 1 : a > 255 ? 255 : a;
    out[5] = c->r < 0 ? 256 - r : r;
}
static cell_t unsqueeze(const unsigned char in[6])
{
    cell_t c;
    memcpy(&c.w, in, 4);
    c.a = (in[4] << 5) + (120 << 7) + 16;
    int r = in[5] < 128 ? in[5] : in[5] - 256;
    c.r = r * abs(r) * (32767.0f / (127 * 127));
    return c;
}

static inline bool write_net(const char *path, u64 *size)
{
    char tmp[4200];
    snprintf(tmp, sizeof tmp, "%s.new", path);
    file_t f = {.fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644), .buf = malloc(PIECE)};
    f.failed = f.fd < 0 || !f.buf;
    if (!f.failed) {
        header_t h = {.magic = MAGIC, .nsets = nsets, .ncells = ncells, .round = round_now, .tests = tests_made, .unknown = unknown, .moves = moves, .games = games, .done_in_round = done_in_round};
        for (int i = 0; i < nsets; i++)
            h.from[i] = sets[i].from;
        put(&f, &h, sizeof h);
        put(&f, tests, tests_made * sizeof *tests);
        for (size_t at = 0; at < ncells && !f.failed; at += BLOCK) {
            u64 which[BLOCK / 64] = {0}, any = 0;
            size_t n = ncells - at < BLOCK ? ncells - at : BLOCK;
            for (size_t i = 0; i < n; i++)
                if (cells[at + i].a)
                    which[i / 64] |= 1ull << i % 64, any = 1;
            if (!any)
                continue;
            u32 block = at / BLOCK;
            put(&f, &block, sizeof block);
            put(&f, which, sizeof which);
            for (size_t i = 0; i < n; i++)
                if (cells[at + i].a) {
                    unsigned char c[6];
                    squeeze(&cells[at + i], c);
                    put(&f, c, 6);
                }
        }
        put(&f, &(u32){~0u}, 4);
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

/* 1 if loaded, 0 if there is no such file, -1 if it is damaged or for another network */
static inline int read_net(const char *path)
{
    struct stat st;
    file_t f = {.fd = open(path, O_RDONLY), .buf = malloc(PIECE)};
    if (f.fd < 0 || !f.buf)
        return 0;
    bool ok = fstat(f.fd, &st) == 0 && st.st_size > (off_t)(sizeof(header_t) + 8);
    f.left = ok ? st.st_size - 8 : 0;
    header_t h;
    ok = ok && get(&f, &h, sizeof h) && h.magic == MAGIC && h.nsets == nsets && h.ncells == ncells && h.tests >= 0 && h.tests <= KEEP_TESTS;
    for (int i = 0; ok && i < nsets; i++)
        ok = h.from[i] == sets[i].from;
    ok = ok && get(&f, tests, h.tests * sizeof *tests);
    while (ok) {
        u32 block;
        u64 which[BLOCK / 64];
        ok = get(&f, &block, sizeof block);
        if (!ok || block == ~0u)
            break;
        ok = block < (ncells + BLOCK - 1) / BLOCK && get(&f, which, sizeof which);
        for (int i = 0; ok && i < BLOCK; i++)
            if (which[i / 64] >> i % 64 & 1) {
                unsigned char c[6];
                ok = (size_t)block * BLOCK + i < ncells && get(&f, c, 6);
                if (ok)
                    cells[(size_t)block * BLOCK + i] = unsqueeze(c);
            }
    }
    u64 sum;
    ok = ok && f.left == 0 && f.at == f.n && read(f.fd, &sum, 8) == 8 && sum == f.sum;
    posix_fadvise(f.fd, 0, 0, POSIX_FADV_DONTNEED);
    close(f.fd);
    free(f.buf);
    if (!ok) {
        madvise(cells, ncells * sizeof *cells, MADV_DONTNEED); /* all zeros again */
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
