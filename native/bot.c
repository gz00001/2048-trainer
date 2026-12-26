/*
 * Plays for the largest tiles: the network, looking one tile ahead, and exact endgame tables (endgame.h) once the five
 * or six largest tiles are in place.
 *
 *   gcc -O3 -mcpu=native -fno-strict-aliasing -o bot bot.c -lpthread -lm
 *   ./bot best.net --socket /run/user/1000/bot.sock     answers whoever connects: a board in, a move out
 *   ./bot best.net --games 300                          plays on its own copy of the game to see how far it gets
 *
 * --tables   how many GB the endgame tables may take (default 3.1, which holds all of them; 0 is none)
 * --threads  how many processor cores to use (default 4)
 * --seed     which games (default 1)
 *
 * On the socket a board is 8 bytes, 4 bits for each cell as in engine.h. The answer is one character: 0 up, 1 right,
 * 2 down, 3 left, 4 no move left, and 8 more if the move is from the tables.
 */
#define _GNU_SOURCE
#include "endgame.h"
#include "net.h"
#include <sys/socket.h>
#include <sys/un.h>

static int threads = 4;
static u64 which = 1;

static double now(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec + t.tv_nsec * 1e-9;
}
static void on_all_cores(void *(*work)(void *))
{
    pthread_t t[64];
    for (intptr_t i = 0; i < threads; i++)
        pthread_create(&t[i], NULL, work, (void *)i);
    for (int i = 0; i < threads; i++)
        pthread_join(t[i], NULL);
}
static int sum_of(u64 b)
{
    int sum = 0;
    for (; b; b >>= 4)
        sum += b & 15 ? 1 << (b & 15) : 0;
    return sum;
}

/* 32768 16384 2048 looks like 16384 8192 2048, and like 8192 4096 2048: halving all tiles above a gap changes nothing
 * about which of them can be merged now. The network has practised most with an 8192, so from a 16384 on it gets to see
 * the board halved as often as that takes. Every round of the game, to 32768, 49152, 57344 and so on, then looks like
 * the one it knows best. */
#define HALVE_FROM 14
static u64 halved(u64 b)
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

/* ---- the network's move ---- */

#define SEEN 14 /* bits: how many positions a search remembers */
typedef struct {
    u64 board;
    int look;
    float value;
} seen_t;

static float after_move(seen_t *seen, u64 b, int look);

/* What the best move from here brings, its reward included; 0 if there is none. Looks `look` tiles ahead. */
static float best_move(seen_t *seen, u64 b, int look, int *move)
{
    u64 after[4], small[4];
    int reward[4], small_reward[4], best = -1;
    float top = 0;
    all_moves(b, after, reward);
    all_moves(halved(b), small, small_reward); /* the same moves, with rewards that fit the network's values */
    for (int d = 0; d < 4; d++) {
        if (reward[d] < 0)
            continue;
        float v = small_reward[d] + after_move(seen, after[d], look);
        if (best < 0 || v > top)
            top = v, best = d;
    }
    if (move)
        *move = best;
    return top;
}
/* the network's value, or the average over every tile that can come */
static float after_move(seen_t *seen, u64 b, int look)
{
    if (!look) {
        u32 ix[LOOKUPS];
        int fresh;
        look_up(halved(b), ix);
        fetch(ix);
        return value(ix, &fresh);
    }
    seen_t *s = &seen[(b ^ (u64)look << 60) * 0x9E3779B97F4A7C15ULL >> (64 - SEEN)];
    if (s->board == b && s->look == look)
        return s->value;
    float twos = 0, fours = 0;
    u64 empty = empty_cells(b);
    for (u64 e = empty; e; e &= e - 1) {
        u64 cell = e & -e;
        twos += best_move(seen, b | cell, look - 1, NULL);
        fours += best_move(seen, b | cell << 1, look - 1, NULL);
    }
    float v = (0.9f * twos + 0.1f * fours) / __builtin_popcountll(empty);
    *s = (seen_t){b, look, v};
    return v;
}

/* ---- the tables' move ---- */

static inline u64 turned(u64 b, int turn)
{
    if (turn & 4)
        b = transpose(b);
    if (turn & 1)
        b = flip(b);
    return turn & 2 ? mirror(b) : b;
}

/* The best move by the tables, if in one of the turns of the board the five or six largest tiles are in place: all
 * different, and the smallest one where another can get to it, so not in the corner or beside it in the row. Returns if its chance is good enough to follow it.
 * The last step to a 65536, a second 1024 beside 32768 16384 8192 4096 2048 1024, is worth trying at any chance. */
#define FOLLOW 0.1f
#define FOLLOW_AT_THE_END 0.01f
static bool table_move(u64 b, const u64 after[4], const int reward[4], int *move)
{
    float best = -1;
    bool end = false;
    if (!buckets)
        return false;
    for (int shape = 0; shape < SHAPES; shape++)
        for (int turn = 0; turn < 8; turn++) {
            const u64 mask = FIXED[shape], x = turned(b, turn);
            const int last = IN_PLACE(shape) - 1;
            int smallest = 16, where = 0, T;
            u32 seen = 0;
            for (int i = 0; i <= last; i++) {
                int v = x >> 4 * i & 15;
                seen |= 1u << v;
                if (v < smallest)
                    smallest = v, where = i;
            }
            /* six in place need one more like the last, five two that are half as large */
            T = shape == SIX ? smallest : smallest - 1;
            T = T < highest[shape] ? T : highest[shape];
            if (T < lowest[shape] || __builtin_popcount(seen) != last + 1 || at_least(x, T) & ~mask)
                continue;
            if (where < (shape == SIX ? 2 : 4))
                continue;
            for (int d = 0; d < 4; d++) {
                u64 a = turned(after[d], turn), none = 0;
                if (reward[d] < 0)
                    continue;
                float p = (a & mask) != (x & mask) ? 0 : at_least(a, T) & ~mask ? made(a, T, shape, &none) : chance(a, T, shape, &none);
                if (p > best)
                    best = p, *move = d, end = shape == SIX && smallest == 10;
            }
        }
    return best >= (end ? FOLLOW_AT_THE_END : FOLLOW);
}

/* the move for a board, or -1 */
static int choose(seen_t *seen, u64 b, const u64 after[4], const int reward[4], bool *by_table)
{
    int move;
    *by_table = table_move(b, after, reward, &move);
    if (!*by_table)
        best_move(seen, b, 1, &move);
    return move;
}

/* ---- answering ---- */

static void *answer(void *arg)
{
    int line = (intptr_t)arg;
    seen_t *seen = calloc(1 << SEEN, sizeof *seen);
    u64 b, after[4];
    int reward[4];
    while (recv(line, &b, sizeof b, MSG_WAITALL) == sizeof b) {
        bool by_table;
        all_moves(b, after, reward);
        int d = choose(seen, b, after, reward, &by_table);
        char c = '0' + (d < 0 ? 4 : d + 8 * by_table);
        if (send(line, &c, 1, MSG_NOSIGNAL) != 1)
            break;
    }
    close(line);
    free(seen);
    return NULL;
}
static int serve(const char *path)
{
    struct sockaddr_un at = {.sun_family = AF_UNIX};
    int s = socket(AF_UNIX, SOCK_STREAM, 0);
    if (strlen(path) >= sizeof at.sun_path) {
        fprintf(stderr, "that path is too long for a socket\n");
        return 1;
    }
    strcpy(at.sun_path, path);
    unlink(path);
    if (s < 0 || bind(s, (struct sockaddr *)&at, sizeof at) || listen(s, 8)) {
        perror(path);
        return 1;
    }
    printf("ready\n");
    fflush(stdout);
    for (;;) {
        pthread_t t;
        int line = accept(s, NULL, NULL);
        if (line >= 0 && !pthread_create(&t, NULL, answer, (void *)(intptr_t)line))
            pthread_detach(t);
    }
}

/* ---- how far does it get? ---- */

static int ngames;
static atomic_int next_game;
static int *totals; /* the sum of the tiles at the end; 65536 once it has made one */
static _Atomic long long played, by_tables;

static void *play_games(void *arg)
{
    seen_t *seen = calloc(1 << SEEN, sizeof *seen);
    for (int g; (g = atomic_fetch_add(&next_game, 1)) < ngames;) {
        u64 seed = which << 40 | (u64)g << 16, b = spawn_fast(spawn_fast(0, &seed), &seed), after[4];
        int reward[4], n = 0, tabled = 0;
        while (!totals[g]) {
            bool by_table;
            all_moves(b, after, reward);
            int d = choose(seen, b, after, reward, &by_table);
            if (d < 0 || reward[d] >= 65536)
                totals[g] = d < 0 ? sum_of(b) : 65536;
            else
                b = spawn_fast(after[d], &seed);
            n++, tabled += by_table;
        }
        played += n;
        by_tables += tabled;
    }
    free(seen);
    return arg;
}
static int measure(void)
{
    static const int mark[] = {8192, 16384, 24576, 28672, 32768, 49152, 57344, 61440, 63488, 64512, 65536};
    double t = now();
    totals = calloc(ngames, sizeof *totals);
    on_all_cores(play_games);
    t = now() - t;
    printf("%d games in %.0f s, %.0f moves a second, %.0f%% of them by the tables\n", ngames, t, played / t, 100.0 * by_tables / played);
    for (size_t i = 0; i < sizeof mark / sizeof *mark; i++) {
        int n = 0;
        for (int g = 0; g < ngames; g++)
            n += totals[g] >= mark[i];
        printf("a total of %5d in %6.2f%% of games (%d)\n", mark[i], 100.0 * n / ngames, n);
    }
    return 0;
}

int main(int argc, char **argv)
{
    const char *path = NULL;
    double gigabytes = 3.1;
    bool wrong = argc < 4 || argc % 2;
    for (int i = 2; i + 1 < argc; i += 2) {
        const char *v = argv[i + 1];
        if (!strcmp(argv[i], "--socket")) path = v;
        else if (!strcmp(argv[i], "--games")) ngames = atoi(v);
        else if (!strcmp(argv[i], "--tables")) gigabytes = atof(v);
        else if (!strcmp(argv[i], "--threads")) threads = atoi(v);
        else if (!strcmp(argv[i], "--seed")) which = atoi(v);
        else wrong = true;
    }
    if (wrong || !path == !(ngames > 0) || threads < 1 || threads > 16) {
        fprintf(stderr, "usage: bot NETWORK (--socket PATH | --games N) [--tables GB] [--threads N] [--seed N]\n");
        return 2;
    }
    setvbuf(stdout, NULL, _IOLBF, 0);
    build_rows();
    build_sets(STAGES, NSTAGES);
    tests = calloc(KEEP_TESTS + 1, sizeof *tests);
    int found = read_net(argv[1]);
    if (found < 1) {
        fprintf(stderr, found ? "%s is damaged\n" : "can't read %s\n", argv[1]);
        return 1;
    }
    /* halved boards never need the tables for a 16384 and up: give their memory back */
    for (int i = 0; i < nsets; i++)
        if (sets[i].from >= HALVE_FROM) {
            const uintptr_t page = sysconf(_SC_PAGESIZE), from = (uintptr_t)(cells + sets[i].at), to = from + (size_t)sets[i].tab * LARGE * sizeof *cells;
            madvise((void *)((from + page - 1) / page * page), to / page * page - (from + page - 1) / page * page, MADV_DONTNEED);
        }
    if (gigabytes > 0) {
        if (!make_room(gigabytes)) {
            fprintf(stderr, "%.2f GB is too little for the tables, or more than there is\n", gigabytes);
            return 1;
        }
        build_tables(threads, true);
        printf("%.0f million boards in the tables, %.2f million without room\n", boards_kept / 1e6, no_room / 1e6);
    }
    return path ? serve(path) : measure();
}
