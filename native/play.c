/*
 * Plays the trained network to see how far it gets. It learns nothing from it.
 *
 *   gcc -O3 -mcpu=native -fno-strict-aliasing -o play play.c -lpthread -lm
 *   ./play best.net --games 1000 --look 1
 *
 * --games    how many games (default 2000)
 * --look     how far it looks ahead: 0 not at all (default), 1 every tile that can come and the best move after it,
 *            2 and up that many tiles and moves
 * --threads  how many processor cores to use (default 4)
 * --seed     which games: 0 the trainer's own test games (default), another number other games
 *
 * A game ends once it reaches 65536, because the board has no room for larger tiles.
 */
#define _GNU_SOURCE
#include "net.h"
#include <pthread.h>
#include <stdatomic.h>
#include <time.h>

#define SEEN 14 /* bits: how many positions a search remembers */

typedef struct {
    u64 board;
    int look;
    float value;
} seen_t;
typedef struct {
    int score, tile, moves;
} result_t;

static int look, ngames = 2000, threads = 4;
static u32 which;
static atomic_int next_game, finished;
static result_t *results;

static float expect(seen_t *seen, u64 after, int look);

/* what the best move from here brings, its reward included; 0 if there is none */
static float best_move(seen_t *seen, u64 board, int look, int *move)
{
    u64 after[4];
    int reward[4], best = -1, fresh;
    float top = 0;
    u32 ix[4][LOOKUPS];
    all_moves(board, after, reward);
    if (!look)
        for (int d = 0; d < 4; d++)
            if (reward[d] >= 0) {
                look_up(after[d], ix[d]);
                fetch(ix[d]);
            }
    for (int d = 0; d < 4; d++) {
        if (reward[d] < 0)
            continue;
        float v = reward[d] + (look ? expect(seen, after[d], look) : value(ix[d], &fresh));
        if (best < 0 || v > top)
            top = v, best = d;
    }
    if (move)
        *move = best;
    return top;
}

/* the average over every tile that can come */
static float expect(seen_t *seen, u64 after, int look)
{
    seen_t *s = &seen[(after ^ (u64)look << 60) * 0x9E3779B97F4A7C15ULL >> (64 - SEEN)];
    if (s->board == after && s->look == look)
        return s->value;
    float twos = 0, fours = 0;
    u64 empty = empty_cells(after);
    for (u64 e = empty; e; e &= e - 1) {
        u64 cell = e & -e;
        twos += best_move(seen, after | cell, look - 1, NULL);
        fours += best_move(seen, after | cell << 1, look - 1, NULL);
    }
    float v = (0.9f * twos + 0.1f * fours) / __builtin_popcountll(empty);
    *s = (seen_t){after, look, v};
    return v;
}

static void *work(void *arg)
{
    seen_t *seen = calloc(1 << SEEN, sizeof *seen);
    for (int i; (i = atomic_fetch_add(&next_game, 1)) < ngames;) {
        u32 s = which ? mix_seed(which, 11, i) : mix_seed(20481, 7, i);
        u64 b = spawn(spawn(0, &s), &s), after[4];
        int reward[4], d;
        result_t r = {0, 0, 0};
        while (r.tile < 16) {
            best_move(seen, b, look, &d);
            if (d < 0)
                break;
            all_moves(b, after, reward);
            r.score += reward[d];
            r.moves++;
            if (reward[d] >= 65536)
                r.tile = 16;
            b = spawn(after[d], &s);
        }
        if (r.tile < 16)
            r.tile = max_tile(b);
        results[i] = r;
        atomic_fetch_add(&finished, 1);
    }
    free(seen);
    return arg;
}

int main(int argc, char **argv)
{
    for (int i = 2; i + 1 < argc; i += 2) {
        int v = atoi(argv[i + 1]);
        if (!strcmp(argv[i], "--games")) ngames = v;
        else if (!strcmp(argv[i], "--look")) look = v;
        else if (!strcmp(argv[i], "--threads")) threads = v;
        else if (!strcmp(argv[i], "--seed")) which = v;
        else argc = 0;
    }
    if (argc < 2 || argc % 2 || ngames < 1 || threads < 1 || threads > 64) {
        fprintf(stderr, "usage: play NETWORK [--games N] [--look N] [--threads N] [--seed N]\n");
        return 2;
    }
    build_rows();
    build_sets(STAGES, NSTAGES);
    tests = calloc(KEEP_TESTS + 1, sizeof *tests);
    int found = read_net(argv[1]);
    if (found < 1) {
        fprintf(stderr, found ? "%s is damaged\n" : "can't read %s\n", argv[1]);
        return 1;
    }
    printf("after %.2f billion practice moves, looking %d ahead, %d games\n", moves / 1e9, look, ngames);
    fflush(stdout);

    results = calloc(ngames, sizeof *results);
    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    pthread_t t[64];
    for (int i = 0; i < threads; i++)
        pthread_create(&t[i], NULL, work, NULL);
    for (int i = 0; i < threads; i++)
        pthread_join(t[i], NULL);
    clock_gettime(CLOCK_MONOTONIC, &t1);
    double time = t1.tv_sec - t0.tv_sec + (t1.tv_nsec - t0.tv_nsec) * 1e-9, avg = 0, squares = 0, played = 0;
    int reached[17] = {0}, top = 0;
    for (int i = 0; i < ngames; i++) {
        avg += (double)results[i].score / ngames;
        played += results[i].moves;
        top = results[i].score > top ? results[i].score : top;
        for (int k = 0; k <= results[i].tile; k++)
            reached[k]++;
    }
    for (int i = 0; i < ngames; i++)
        squares += (results[i].score - avg) * (results[i].score - avg);
    printf("average %.0f +-%.0f, best %d (%.0f s, %.0f moves a second)\n", avg, ngames > 1 ? sqrt(squares / (ngames - 1) / ngames) : 0, top, time, played / time);
    for (int k = 11; k <= 16; k++)
        printf("%6d in %6.2f%% of games (%d)\n", 1 << k, 100.0 * reached[k] / ngames, reached[k]);
    return 0;
}
