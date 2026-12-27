/*
 * Trains a strong 2048 bot on a small computer such as a Raspberry Pi 5, in the background, for days.
 *
 *   gcc -O3 -mcpu=native -fno-strict-aliasing -o train train.c -lpthread -lm
 *   ./train --dir DIR --status FILE
 *
 * --dir         where the network is kept
 * --status      a small JSON file rewritten every 2 s (put it in memory)
 * --threads     how many processor cores to use (default 3)
 * --max-temp    pause at this processor temperature in C (default 70), carry on 8 lower
 * --save-hours  how often to save (default 2)
 * --round       practice moves between two tests, in millions (default 250)
 * --test-games  how many games a test has (default 2000)
 *
 * --late        how much of the practice goes to the roads to a 16384, a 32768 and a 65536 (default 0.5)
 * --tables      how many GB the exact endgame tables for those may take (default 0.75, 0 is none)
 * --alpha       how strongly it learns (default 1). For the last rounds before every save it learns more gently, because
 *               at full strength it keeps overshooting: --settle 0 leaves that out
 *
 * It plays practice games against itself and learns from each one: whole games, and for the last part of the network the
 * way to a 16384, a 32768 and a 65536 in pieces (late.h). After every round it plays the same whole games as a test, without
 * learning and without looking ahead. The first 128 are the site's own test games, so `site` in the status compares
 * directly with the champion on the site.
 *
 * Everything runs in memory. Every --save-hours it writes all it has learned to DIR/latest.net, and also when it is
 * stopped (SIGTERM), and a restart carries on from there. DIR/best.net is the best of the networks it has saved. Either
 * file is the whole network.
 *
 * For a window or a script that watches it, the folder of --status also holds history.json (every test so far), and
 * an empty file put there asks for something:
 *
 *   pause   wait, keeping everything in memory, until the file is removed
 *   save    save now (the program removes the file)
 */
#define _GNU_SOURCE
#include "late.h"
#include <libgen.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <time.h>

#define LONGEST (1 << 17) /* moves in a game */
#define SITE_GAMES 128

typedef struct {
    int score, tile, moves;
} result_t;

typedef struct {
    pthread_t thread;
    u64 seed;
    /* the practice game */
    u64 board, *boards;
    float *rewards;
    int length, score, chain[MAX_ROADS];
    /* the moves that the late part is behind */
    double owed;
    /* the test game, -1 if none */
    int test, test_score, test_moves, test_tile;
    u64 test_board;
    u32 test_seed;
    /* since the last look */
    _Atomic long moves, games, points;
} worker_t;

/* ---- settings and state ---- */
static const char *dir, *status_file;
static char latest_file[4096], best_file[4096], state_file[4096], history_file[4096], pause_file[4096], save_file[4096];
static int threads = 3, ntest = 2000;
static double max_temp = 70, save_hours = 2, round_moves = 250e6, late_part = 0.5, gigabytes = 0.75;
static float full_alpha = 1, alpha = 1, lambda = 0.5;
static bool settles = true;
static int goals[MAX_ROADS] = {14, 15, 16}, ngoals = 3;

static worker_t *workers;
static int64_t started_at, last_save;
static bool changed; /* learned something since the last save */
static char save_error[200];
static volatile sig_atomic_t stopping;

static int64_t now_ms(void)
{
    struct timespec t;
    clock_gettime(CLOCK_REALTIME, &t);
    return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}
static double seconds(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec + t.tv_nsec * 1e-9;
}
static void stop(int signal)
{
    (void)signal;
    stopping = 1;
}
static bool exists(const char *path) { return access(path, F_OK) == 0; }
static const char *points(double n) /* 1234567 -> "1,234,567"; good for four at a time */
{
    static char out[4][32];
    static int turn;
    char *s = out[turn++ & 3], digits[32];
    int len = snprintf(digits, sizeof digits, "%.0f", n), o = 0;
    for (int i = 0; i < len; i++) {
        s[o++] = digits[i];
        if ((len - i) % 3 == 1 && i + 1 < len && digits[i] != '-')
            s[o++] = ',';
    }
    s[o] = 0;
    return s;
}

/* ---- playing ---- */
static pthread_barrier_t gate; /* the threads and the main one meet here before and after working */
static atomic_bool go;
static bool testing;
static atomic_int next_test, tests_done;
static result_t *results;

/* the best move without looking ahead: its reward plus what the board after it is worth */
static inline int choose(u64 board, u64 after[4], int reward[4])
{
    u32 ix[4][LOOKUPS];
    all_moves(board, after, reward);
    for (int d = 0; d < 4; d++) {
        if (reward[d] < 0)
            continue;
        look_up(after[d], ix[d]);
        fetch(ix[d]);
    }
    int best = -1, fresh;
    float top = 0;
    for (int d = 0; d < 4; d++) {
        if (reward[d] < 0)
            continue;
        float v = reward[d] + value(ix[d], &fresh);
        if (best < 0 || v > top)
            top = v, best = d;
    }
    return best;
}

static void new_game(worker_t *w)
{
    w->board = spawn_fast(spawn_fast(0, &w->seed), &w->seed);
    w->length = w->score = 0;
    memset(w->chain, 0, sizeof w->chain);
}

static void practise(worker_t *w)
{
    u64 after[4];
    int reward[4], d = w->length < LONGEST ? choose(w->board, after, reward) : -1;
    if (d >= 0) {
        w->boards[w->length] = after[d];
        w->rewards[w->length++] = reward[d];
        w->score += reward[d];
        w->board = spawn_fast(after[d], &w->seed);
        for (int i = 0; i < nlate && reward[d] >= 16; i++)
            feed_whole_game(&late[i], w->board, &w->chain[i], &w->seed);
        return;
    }
    learn_game(w->boards, w->rewards, w->length, alpha, lambda, &w->seed);
    atomic_fetch_add_explicit(&w->moves, w->length, memory_order_relaxed);
    atomic_fetch_add_explicit(&w->games, 1, memory_order_relaxed);
    atomic_fetch_add_explicit(&w->points, w->score, memory_order_relaxed);
    new_game(w);
}

static bool next_test_game(worker_t *w)
{
    int i = atomic_load(&next_test);
    while (i < ntest && !atomic_compare_exchange_weak(&next_test, &i, i + 1))
        ;
    w->test = i < ntest ? i : -1;
    if (w->test < 0)
        return false;
    w->test_seed = mix_seed(20481, 7, i); /* the site's games, and on */
    w->test_board = spawn(spawn(0, &w->test_seed), &w->test_seed);
    w->test_score = w->test_moves = w->test_tile = 0;
    return true;
}

/* one move of a test game; false when there are none left */
static bool play_test(worker_t *w)
{
    if (w->test < 0 && !next_test_game(w))
        return false;
    u64 after[4];
    int reward[4], d = whole_move(w->test_board, after, reward);
    if (d >= 0) {
        w->test_score += reward[d];
        w->test_moves++;
        w->test_board = spawn(after[d], &w->test_seed);
        if (reward[d] < 65536)
            return true;
        w->test_tile = 16; /* a test game ends there: the board has no room for a larger tile */
    }
    int tile = max_tile(w->test_board);
    results[w->test] = (result_t){w->test_score, tile > w->test_tile ? tile : w->test_tile, w->test_moves};
    w->test = -1;
    atomic_fetch_add(&tests_done, 1);
    return true;
}

static void *work(void *arg)
{
    worker_t *w = arg;
    w->boards = malloc(LONGEST * sizeof *w->boards);
    w->rewards = malloc(LONGEST * sizeof *w->rewards);
    u64 *late_boards = malloc(STAGE_MOVES * sizeof *late_boards);
    w->test = -1;
    new_game(w);
    for (;;) {
        pthread_barrier_wait(&gate);
        bool more = true;
        while (more && atomic_load_explicit(&go, memory_order_relaxed))
            for (int i = 0; i < 100 && more; i++)
                if (testing)
                    more = play_test(w);
                else {
                    practise(w);
                    for (w->owed += late_part / (1 - late_part); w->owed > 0;) {
                        int n = practise_late(late_boards, alpha, lambda, &w->seed);
                        w->owed = n ? w->owed - n : 0;
                        atomic_fetch_add_explicit(&w->moves, n, memory_order_relaxed);
                    }
                }
        pthread_barrier_wait(&gate);
    }
    return NULL;
}

/* ---- telling the outside world ---- */
static const char *mode = "starting";
static double temp = NAN, speed, recent_avg;

static void say(const char *text, ...)
{
    va_list a;
    va_start(a, text);
    vprintf(text, a);
    va_end(a);
    putchar('\n');
    fflush(stdout);
}

typedef struct {
    char *s;
    size_t n, room;
} text_t;
static void add(text_t *t, const char *text, ...)
{
    va_list a;
    for (;;) {
        va_start(a, text);
        int n = vsnprintf(t->s + t->n, t->room - t->n, text, a);
        va_end(a);
        if (t->n + n < t->room) {
            t->n += n;
            return;
        }
        t->room = (t->room + n) * 2 + 1024;
        t->s = realloc(t->s, t->room);
        if (!t->s)
            exit(1);
    }
}
static void replace_file(const char *path, const text_t *t)
{
    char tmp[4200];
    snprintf(tmp, sizeof tmp, "%s.new", path);
    FILE *f = fopen(tmp, "w");
    if (!f)
        return;
    bool ok = fwrite(t->s, 1, t->n, f) == t->n;
    if (fclose(f) == 0 && ok)
        rename(tmp, path);
}

static void add_test(text_t *t, const test_t *x)
{
    add(t, "{\"gen\":%d,\"at\":%lld,\"moves\":%lld,\"alpha\":%.6g,\"avg\":%.3f,\"err\":%.1f,\"site\":%.3f,\"reach\":{", x->round, (long long)x->at, (long long)x->moves, x->alpha, x->avg, x->err, x->site);
    for (int i = 0; i < TILES && (i < 4 || x->reach[i] > 0); i++)
        add(t, "%s\"%d\":%.6g", i ? "," : "", 1 << (FIRST_TILE + i), x->reach[i]);
    add(t, "},\"best\":%s}", x->best & RECORD ? "true" : "false");
}
static void add_tests(text_t *t)
{
    add(t, "[");
    for (int i = 0; i < tests_made; i++) {
        if (i)
            add(t, ",");
        add_test(t, &tests[i]);
    }
    add(t, "]");
}
static const test_t *best_test(void)
{
    for (int i = tests_made - 1; i >= 0; i--)
        if (tests[i].best & RECORD)
            return &tests[i];
    return NULL;
}

static double progress(void)
{
    double p = testing ? (double)atomic_load(&tests_done) / ntest : done_in_round / round_moves;
    return p < 1 ? p : 1;
}

static void write_status(void)
{
    static text_t t;
    t.n = 0;
    add(&t, "{\"at\":%lld,\"startedAt\":%lld,\"mode\":\"%s\",\"temp\":", (long long)now_ms(), (long long)started_at, mode);
    if (isnan(temp))
        add(&t, "null");
    else
        add(&t, "%.1f", temp);
    add(&t, ",\"maxTemp\":%g,\"gen\":%d,\"threads\":%d,\"progress\":%.5f,\"movesPerSec\":%.0f,\"moves\":%lld,\"games\":%lld,\"alpha\":%.6g,\"recentAvg\":%.0f,\"testGames\":%d,\"saveEvery\":%.0f,", max_temp, round_now, threads,
        progress(), speed, (long long)moves, (long long)games, alpha, recent_avg, ntest, save_hours * 3600);
    const test_t *best = best_test();
    if (tests_made) {
        add(&t, "\"start\":");
        add_test(&t, &tests[0]);
        add(&t, ",\"last\":");
        add_test(&t, &tests[tests_made - 1]);
        add(&t, ",");
    }
    if (best) {
        add(&t, "\"best\":");
        add_test(&t, best);
        add(&t, ",");
    }
    add(&t, "\"unsaved\":%s,\"lastSave\":%lld,\"saveError\":", changed ? "true" : "false", (long long)last_save);
    add(&t, *save_error ? "\"%s\"}\n" : "null}\n", save_error);
    replace_file(status_file, &t);
}
static void write_history(void)
{
    static text_t t;
    t.n = 0;
    add_tests(&t);
    replace_file(history_file, &t);
}

/* ---- saving ---- */
static void save(void)
{
    const char *before = mode;
    mode = "saving";
    write_status();
    double start = seconds();
    u64 size = 0;
    bool better = beats_kept();
    if (better)
        tests[tests_made - 1].best |= KEPT;
    bool ok = write_net(latest_file, &size);
    if (ok && better) {
        char tmp[4200];
        snprintf(tmp, sizeof tmp, "%s.new", best_file);
        unlink(tmp);
        ok = link(latest_file, tmp) == 0 && rename(tmp, best_file) == 0; /* the same file under a second name */
    }
    int error = errno;
    if (!ok && better)
        tests[tests_made - 1].best &= ~KEPT;
    if (ok) {
        static text_t t; /* for the window while the trainer isn't running */
        t.n = 0;
        add(&t, "{\"run\":{\"gen\":%d,\"totals\":{\"games\":%lld,\"moves\":%lld}},\"tests\":", round_now, (long long)games, (long long)moves);
        add_tests(&t);
        add(&t, "}\n");
        replace_file(state_file, &t);
        changed = false;
        *save_error = 0;
        last_save = now_ms();
        say("saved everything it has learned: %.0f MB in %.1f s", size / 1e6, seconds() - start);
    } else {
        snprintf(save_error, sizeof save_error, "%s", strerror(error));
        last_save = now_ms() - (int64_t)((save_hours - 0.5) * 3600e3); /* again in half an hour */
        say("could not save: %s", save_error);
    }
    mode = before;
    write_status();
}

/* ---- the main loop ---- */
static double temperature(void)
{
    double t = NAN;
    FILE *f = fopen("/sys/class/thermal/thermal_zone0/temp", "r");
    if (f) {
        if (fscanf(f, "%lf", &t) != 1)
            t = NAN;
        fclose(f);
    }
    return t / 1000;
}

static void count(void) /* what the threads have done since the last look */
{
    long m = 0, g = 0, p = 0;
    for (int i = 0; i < threads; i++) {
        m += atomic_exchange(&workers[i].moves, 0);
        g += atomic_exchange(&workers[i].games, 0);
        p += atomic_exchange(&workers[i].points, 0);
    }
    moves += m;
    games += g;
    done_in_round += m;
    changed |= m > 0;
    static double sum, n; /* an average over roughly the last 500 games */
    sum += p;
    n += g;
    if (n > 0)
        recent_avg = sum / n;
    if (n > 1000)
        sum /= 2, n /= 2;
}

/* Keep the threads at it until the round or the test is done, meanwhile reporting and doing what is asked.
 * Afterwards they stand still. */
static void keep_at(const char *name, bool test)
{
    testing = test;
    mode = name;
    double looked = 0, mark = seconds();
    int64_t mark_moves = moves;
    bool working = false;
#define OVER() (test ? atomic_load(&tests_done) >= ntest : done_in_round >= round_moves)
#define HALT()                          \
    do {                                \
        if (working) {                  \
            atomic_store(&go, false);   \
            pthread_barrier_wait(&gate); \
            working = false;            \
            count();                    \
        }                               \
    } while (0)
    while (!stopping && !OVER()) {
        double t = seconds();
        if (t - looked >= 2) {
            temp = temperature();
            if (t - mark >= 10) {
                if (!test)
                    speed = (moves - mark_moves) / (t - mark);
                mark = t;
                mark_moves = moves;
            }
            write_status();
            looked = t;
        }
        bool hot = temp >= (mode == name || !strcmp(mode, "paused") ? max_temp : max_temp - 8), paused = exists(pause_file);
        if (hot || paused) {
            const char *why = hot ? "cooling down" : "paused";
            HALT();
            if (strcmp(mode, why)) {
                mode = why;
                if (hot)
                    say("too hot (%.0f C), waiting", temp);
                else
                    say("paused");
                write_status();
            }
            mark = t; /* the wait doesn't count towards the speed */
            mark_moves = moves;
        } else if (!working) {
            if (mode != name)
                say("carrying on");
            mode = name;
            atomic_store(&go, true);
            pthread_barrier_wait(&gate);
            working = true;
        }
        late_t *next = test ? NULL : ready_to_start();
        if (next && working) {
            char report[200];
            HALT();
            mode = "starting a new part";
            write_status();
            start_stage(next, threads, report, sizeof report);
            say("%s", report);
            mode = name;
        }
        if (exists(save_file)) {
            HALT();
            unlink(save_file);
            save();
        }
        usleep(working ? 50000 : 500000);
        if (working && !test)
            count();
    }
    HALT();
#undef OVER
#undef HALT
}

/* play the test games; false if the program is stopping */
static int64_t moves_at_test; /* the last one */
static bool run_test(const char *name)
{
    for (int i = 0; i < nlate; i++) /* before the test, so that it tests what is saved */
        set_scales(&late[i]);
    if (!atomic_load(&tests_done))
        atomic_store(&next_test, 0);
    keep_at(name, true);
    if (stopping)
        return false;
    test_t t = {.at = now_ms(), .moves = moves, .alpha = alpha, .round = tests_made ? round_now : 0};
    double squares = 0;
    for (int i = 0; i < ntest; i++) {
        t.avg += (double)results[i].score / ntest;
        if (i < SITE_GAMES)
            t.site += (double)results[i].score / (ntest < SITE_GAMES ? ntest : SITE_GAMES);
        for (int k = 0; k < TILES; k++)
            t.reach[k] += (results[i].tile >= FIRST_TILE + k) / (double)ntest;
    }
    for (int i = 0; i < ntest; i++)
        squares += (results[i].score - t.avg) * (results[i].score - t.avg);
    t.err = ntest > 1 ? sqrt(squares / (ntest - 1) / ntest) : 0;
    atomic_store(&tests_done, 0);
    testing = false;

    const test_t *best = best_test();
    double top = best ? best->avg : 0;
    t.best = !best || t.avg > top;
    if (tests_made == KEEP_TESTS) /* forget the second: the window compares with the first */
        memmove(&tests[1], &tests[2], (--tests_made - 1) * sizeof *tests);
    tests[tests_made++] = t;
    write_history();
    char tiles[200] = "", against[60] = "the new best";
    for (int k = 3; k < TILES && t.reach[k] > 0; k++) /* from 8192 up */
        snprintf(tiles + strlen(tiles), sizeof tiles - strlen(tiles), ", %d in %.1f%% of games", 1 << (FIRST_TILE + k), t.reach[k] * 100);
    if (!t.best)
        snprintf(against, sizeof against, "best is still %s", points(top));
    if (!t.round)
        say("the start averages %s", points(t.avg));
    else if (moves == moves_at_test)
        say("round %d, without practice: %s, %s%s", t.round, points(t.avg), against, tiles);
    else
        say("round %d: %s, %s%s (%s moves/s%s)", t.round, points(t.avg), against, tiles, points(speed), alpha < full_alpha ? ", settling" : "");
    for (int i = 0; i < nlate; i++) {
        char text[500];
        report_late(&late[i], text, sizeof text);
        if (*text && moves > moves_at_test)
            say("%s", text);
    }
    moves_at_test = moves;
    return true;
}

/* The strength for the rounds before a save, the last one first. Learning at full strength keeps changing what it knows:
 * it gets better on the whole, but one round can be a few percent below the one before. A few gentle rounds average that
 * out, and best.net should be a network like that. */
static const float GENTLE[] = {0.03f, 0.1f, 0.1f};
#define NGENTLE 3
static float strength(double hours_a_round)
{
    if (!settles || hours_a_round <= 0 || save_hours <= 2 * NGENTLE * hours_a_round) /* too few rounds for both */
        return full_alpha;
    const double left = (save_hours - (now_ms() - last_save) / 3600e3) / hours_a_round;
    const int rounds = left > 1.1 ? (int)(left - 1.1) + 1 : 1; /* from now to the save, see main() */
    return rounds <= NGENTLE ? full_alpha * GENTLE[rounds - 1] : full_alpha;
}

static atomic_bool tables_wanted; /* and not there yet */
static void *work_out_tables(void *arg)
{
    make_tables(threads, NULL);
    atomic_store(&tables_wanted, false);
    return arg;
}

static void put_path(char out[4096], const char *folder, const char *name)
{
    if (snprintf(out, 4096, "%s/%s", folder, name) >= 4096)
        exit(1);
}

int main(int argc, char **argv)
{
    for (int i = 1; i + 1 < argc; i += 2) {
        const char *k = argv[i], *v = argv[i + 1];
        if (!strcmp(k, "--dir")) dir = v;
        else if (!strcmp(k, "--status")) status_file = v;
        else if (!strcmp(k, "--threads")) threads = atoi(v);
        else if (!strcmp(k, "--max-temp")) max_temp = atof(v);
        else if (!strcmp(k, "--save-hours")) save_hours = atof(v);
        else if (!strcmp(k, "--round")) round_moves = atof(v) * 1e6;
        else if (!strcmp(k, "--test-games")) ntest = atoi(v);
        else if (!strcmp(k, "--alpha")) alpha = full_alpha = atof(v);
        else if (!strcmp(k, "--settle")) settles = atoi(v);
        else if (!strcmp(k, "--late")) late_part = atof(v);
        else if (!strcmp(k, "--tables")) gigabytes = atof(v);
        else if (!strcmp(k, "--head-start")) head_start = atof(v);
        else if (!strcmp(k, "--roads")) /* to other tiles, for the tests: 10 is a 1024 */
            ngoals = sscanf(v, "%d,%d,%d", &goals[0], &goals[1], &goals[2]);
        else if (!strcmp(k, "--lambda")) lambda = atof(v);
        else if (!strcmp(k, "--unknown")) unknown = atof(v);
        else {
            fprintf(stderr, "unknown option %s\n", k);
            return 2;
        }
    }
    if (!dir || !status_file || threads < 1 || threads > 16 || ntest < 1 || late_part < 0 || late_part >= 1) {
        fprintf(stderr, "usage: train --dir DIR --status FILE (more at the top of train.c)\n");
        return 2;
    }
    char copy[4096];
    snprintf(copy, sizeof copy, "%s", status_file);
    const char *run = dirname(copy);
    put_path(latest_file, dir, "latest.net");
    put_path(best_file, dir, "best.net");
    put_path(state_file, dir, "state.json");
    put_path(history_file, run, "history.json");
    put_path(pause_file, run, "pause");
    put_path(save_file, run, "save");
    mkdir(dir, 0755);
    struct sigaction act = {.sa_handler = stop};
    sigaction(SIGTERM, &act, NULL);
    sigaction(SIGINT, &act, NULL);

    started_at = last_save = now_ms();
    build_rows();
    build_chain_rows();
    build_sets(STAGES, NSTAGES);
    for (int i = 0; i < ngoals && late_part > 0; i++)
        build_road(goals[i], true);
    tests = calloc(KEEP_TESTS + 1, sizeof *tests);
    results = calloc(ntest, sizeof *results);
    workers = calloc(threads, sizeof *workers);
    double t = seconds();
    int found = read_net(latest_file, true);
    if (found < 0) {
        say("%s is damaged, trying the best network", latest_file);
        found = read_net(best_file, true) == 1 ? 1 : -1; /* never start over with a damaged one there */
    }
    if (found < 0) {
        say("%s can't be read either. Move them away to start over.", best_file);
        return 1;
    }
    if (found)
        say("carrying on from round %d after %s moves (loaded in %.0f s)", round_now, points(moves), seconds() - t);
    else
        say("starting with a network that knows nothing");
    write_history();
    for (int goal = 0; goal <= 16 && late_part > 0; goal++)
        if (roads[goal])
            add_late(roads[goal]);
    if (gigabytes > 0 && nlate) { /* the exact chances with six tiles in place, while it already trains */
        pthread_t t;
        /* not for the first of three roads: it does without, and they need the room */
        lowest[SIX] = late[nlate > 2 ? nlate - 2 : 0].net->goal - 6, highest[SIX] = late[nlate - 1].net->goal - 6;
        lowest[FIVE] = lowest[SEVEN] = 1, highest[FIVE] = highest[SEVEN] = 0;
        atomic_store(&tables_wanted, true);
        if (make_room(gigabytes) && !pthread_create(&t, NULL, work_out_tables, NULL))
            known = by_table;
        else {
            atomic_store(&tables_wanted, false);
            say("no room for the endgame tables: it goes without");
        }
    }

    pthread_barrier_init(&gate, NULL, threads + 1);
    for (int i = 0; i < threads; i++) {
        workers[i].seed = (u64)now_ms() * 0x9E3779B97F4A7C15ULL + i * 0xD1B54A32D192ED03ULL;
        if (pthread_create(&workers[i].thread, NULL, work, &workers[i])) {
            say("can't start a thread");
            return 1;
        }
    }
    bool known_as_kept = false;
    for (int i = 0; i < tests_made; i++)
        known_as_kept |= tests[i].best & KEPT;
    moves_at_test = moves;
    if (!tests_made)
        run_test("testing the start");
    else if (!known_as_kept) {
        /* Parts of it were put together, so no test says how well it plays, and the next round would become the best network
         * even if it is worse. So this counts as a round without practice, with the tables that later tests have too. */
        while (atomic_load(&tables_wanted) && !stopping) {
            write_status();
            usleep(500000);
        }
        if (run_test("testing the start")) {
            round_now++;
            save();
        }
    }
    double round = 0; /* how long the last one took, in hours: 0 if that isn't known */
    while (!stopping) {
        const bool whole = done_in_round == 0; /* and not begun before a restart */
        const double start = seconds();
        alpha = strength(round);
        keep_at("training", false);
        if (stopping || !run_test("testing"))
            break;
        done_in_round = 0;
        round_now++;
        round = whole ? (seconds() - start) / 3600 : 0;
        /* the next chance is a round away: save now if that would be too late */
        if (changed && (now_ms() - last_save) / 3600e3 + round * 1.1 > save_hours)
            save();
    }
    if (changed)
        save();
    mode = "stopped";
    say("stopped");
    return 0;
}
