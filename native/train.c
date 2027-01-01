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
 * --look-games  and the test before a save (default 400, 0 is none)
 *
 * --late        how much of the practice goes to the roads to a 16384, a 32768 and a 65536 (default 0.5)
 * --tables      how many GB the exact endgame tables for those may take (default 0.75, 0 is none)
 * --alpha       how strongly it learns (default 1). For the last rounds before every save it learns more gently, because
 *               at full strength it keeps overshooting: --settle 0 leaves that out
 * --steps       ROUND:STRENGTH,... from this round on it learns with this part of --alpha, for good: 400:0.1,1800:0.03.
 *               Without it, going back to full strength after a save undoes what the gentle rounds had won
 * --early-steps the same for the first three lengths of the last road that has them: they came last, and have more to learn
 * --older-steps the same for the first three lengths of the roads before it. 0 is allowed here: they stay as they are
 *
 * It plays practice games against itself and learns from each one: whole games, and for the last part of the network the
 * way to a 16384, a 32768 and a 65536 in pieces (late.h). After every round it plays the same whole games as a test, without
 * learning and without looking ahead. The first 128 are the site's own test games, so `site` in the status compares
 * directly with the champion on the site.
 *
 * Everything runs in memory. Every --save-hours it writes all it has learned to DIR/latest.net, and also when it is
 * stopped (SIGTERM), and a restart carries on from there. Either file is the whole network. Before a save it also plays
 * games looking one tile ahead, as bot.c does, because more practice can help those and not the others. DIR/best.net is
 * the newest network that wasn't clearly worse there than the ones before it.
 *
 * For a window or a script that watches it, the folder of --status also holds history.json (every test so far), and
 * an empty file put there asks for something:
 *
 *   pause   wait, keeping everything in memory, until the file is removed
 *   save    save now (the program removes the file)
 */
#define _GNU_SOURCE
#include "late.h"
#include "play.h"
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
    uint8_t test_cells[16]; /* the board of a game that looks ahead: it can have a 65536 */
    mind_t mind;
    /* since the last look */
    _Atomic long moves, games, points;
} worker_t;

/* ---- settings and state ---- */
static const char *dir, *status_file;
static char latest_file[4096], best_file[4096], state_file[4096], history_file[4096], pause_file[4096], save_file[4096];
static int threads = 3, ntest = 2000, nlook = 400;
static double max_temp = 70, save_hours = 2, round_moves = 250e6, late_part = 0.5, gigabytes = 0.75;
static float full_alpha = 1, alpha = 1, lambda = 0.5;
static bool settles = true;
typedef struct {
    struct {
        int round;
        float part;
    } at[16];
    int n;
} steps_t;
static steps_t steps, early_steps, older_steps;
static int goals[MAX_ROADS] = {14, 15, 16}, firsts[MAX_ROADS] = {EARLY, 1, 1}, ngoals = 3;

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
static enum { PRACTICE, PLAIN_TEST, LOOK_TEST } job;
static int games_to_test;
static atomic_int next_test, tests_done;
static result_t *results;

static void new_game(worker_t *w)
{
    w->board = spawn_fast(spawn_fast(0, &w->seed), &w->seed);
    w->length = w->score = 0;
    memset(w->chain, 0, sizeof w->chain);
}

static void practise(worker_t *w)
{
    float end = 0;
    const int before = w->length;
    const bool more = before < LONGEST && practice_step(&w->board, w->boards, w->rewards, &w->length, &end, &w->seed);
    const float points = more ? w->rewards[before] : end;
    for (int i = 0; i < nlate && points >= 16; i++)
        feed_whole_game(&late[i], w->board, &w->chain[i], &w->seed);
    w->score += points; /* and what it still expects, if it ends with a 16384 */
    if (more)
        return;
    learn_game(w->boards, w->rewards, w->length, end, alpha, lambda, &w->seed);
    atomic_fetch_add_explicit(&w->moves, w->length, memory_order_relaxed);
    atomic_fetch_add_explicit(&w->games, 1, memory_order_relaxed);
    atomic_fetch_add_explicit(&w->points, w->score, memory_order_relaxed);
    new_game(w);
}

static bool next_test_game(worker_t *w)
{
    int i = atomic_load(&next_test);
    while (i < games_to_test && !atomic_compare_exchange_weak(&next_test, &i, i + 1))
        ;
    w->test = i < games_to_test ? i : -1;
    if (w->test < 0)
        return false;
    w->test_seed = mix_seed(20481, 7, i); /* the site's games, and on */
    w->test_board = spawn(spawn(0, &w->test_seed), &w->test_seed);
    for (int k = 0; k < 16; k++)
        w->test_cells[k] = w->test_board >> 4 * k & 15;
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

/* the same with the player's lookahead, tables and all */
static bool play_look_test(worker_t *w)
{
    if (w->test < 0 && !next_test_game(w))
        return false;
    bool by_table;
    int d = decide(&w->mind, w->test_cells, &by_table), points = d < 0 ? -1 : play_move(w->test_cells, d, w->test_cells);
    if (points >= 0) {
        w->test_score += points;
        w->test_moves++;
        new_test_tile(w->test_cells, &w->test_seed);
        return true;
    }
    results[w->test] = (result_t){w->test_score, largest(w->test_cells), w->test_moves};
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
    w->mind = new_mind();
    new_game(w);
    for (;;) {
        pthread_barrier_wait(&gate);
        bool more = true;
        if (job == LOOK_TEST && w->test < 0) /* what it remembers about positions is from another network */
            forget_positions(&w->mind);
        while (more && atomic_load_explicit(&go, memory_order_relaxed))
            for (int i = 0; i < 100 && more; i++)
                if (job == PLAIN_TEST)
                    more = play_test(w);
                else if (job == LOOK_TEST)
                    more = play_look_test(w);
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
    bool some = false;
    add(t, "[");
    for (int i = 0; i < tests_made; i++) {
        if (tests[i].best & LOOKED)
            continue;
        if (some)
            add(t, ",");
        add_test(t, &tests[i]);
        some = true;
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
static const test_t *look_test(void) /* the last one */
{
    for (int i = tests_made - 1; i >= 0; i--)
        if (tests[i].best & LOOKED)
            return &tests[i];
    return NULL;
}

static double progress(void)
{
    double p = job != PRACTICE ? (double)atomic_load(&tests_done) / games_to_test : done_in_round / round_moves;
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
    add(&t, ",\"maxTemp\":%g,\"gen\":%d,\"threads\":%d,\"progress\":%.5f,\"movesPerSec\":%.0f,\"moves\":%lld,\"games\":%lld,\"alpha\":%.6g,\"earlyAlpha\":%.6g,\"olderAlpha\":%.6g,\"recentAvg\":%.0f,\"testGames\":%d,\"saveEvery\":%.0f,", max_temp, round_now, threads,
        progress(), speed, (long long)moves, (long long)games, alpha, early_alpha, older_alpha, recent_avg, ntest, save_hours * 3600);
    add(&t, "\"lookGames\":%d,\"looking\":%s,", nlook, job == LOOK_TEST ? "true" : "false");
    const test_t *best = best_test();
    if (tests_made) {
        add(&t, "\"start\":");
        add_test(&t, &tests[0]);
        add(&t, ",\"last\":");
        add_test(&t, last_plain());
        add(&t, ",");
    }
    if (look_test()) {
        add(&t, "\"look\":");
        add_test(&t, look_test());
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
    /* A network that has practised since the test that looks ahead isn't the one that was tested. But any network is better
     * than none. */
    const bool looked = tests_made && tests[tests_made - 1].best & LOOKED && tests[tests_made - 1].moves == moves;
    const bool better = looked ? worth_keeping() : nlook && some_kept() ? false : beats_kept();
    if (better)
        last_plain()->best |= KEPT;
    bool ok = write_net(latest_file, &size);
    if (ok && better) {
        char tmp[4200];
        snprintf(tmp, sizeof tmp, "%s.new", best_file);
        unlink(tmp);
        ok = link(latest_file, tmp) == 0 && rename(tmp, best_file) == 0; /* the same file under a second name */
    }
    int error = errno;
    if (!ok && better)
        last_plain()->best &= ~KEPT;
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
static void keep_at(const char *name, int what)
{
    const bool test = what != PRACTICE;
    job = what;
    mode = name;
    double looked = 0, mark = seconds();
    int64_t mark_moves = moves;
    bool working = false;
#define OVER() (test ? atomic_load(&tests_done) >= games_to_test : done_in_round >= round_moves)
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
        next = test ? NULL : ready_to_play();
        if (next && working) {
            char report[200];
            HALT();
            end_trial(next, report, sizeof report);
            say("%s", report);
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

/* play n test games of one kind; false if the program is stopping */
static bool play_tests(const char *name, int what, int n, test_t *t)
{
    games_to_test = n;
    atomic_store(&tests_done, 0);
    atomic_store(&next_test, 0);
    keep_at(name, what);
    if (stopping)
        return false;
    *t = (test_t){.at = now_ms(), .moves = moves, .alpha = alpha, .round = tests_made ? round_now : 0};
    double squares = 0;
    for (int i = 0; i < n; i++) {
        t->avg += (double)results[i].score / n;
        if (i < SITE_GAMES)
            t->site += (double)results[i].score / (n < SITE_GAMES ? n : SITE_GAMES);
        for (int k = 0; k < TILES; k++)
            t->reach[k] += (results[i].tile >= FIRST_TILE + k) / (double)n;
    }
    for (int i = 0; i < n; i++)
        squares += (results[i].score - t->avg) * (results[i].score - t->avg);
    t->err = n > 1 ? sqrt(squares / (n - 1) / n) : 0;
    job = PRACTICE;
    return true;
}
static void remember_test(test_t t)
{
    if (tests_made == KEEP_TESTS) /* forget the second: the window compares with the first */
        memmove(&tests[1], &tests[2], (--tests_made - 1) * sizeof *tests);
    tests[tests_made++] = t;
}
static const char *tiles_of(const test_t *t) /* from 8192 up */
{
    static char tiles[200];
    *tiles = 0;
    for (int k = 3; k < TILES && t->reach[k] > 0; k++)
        snprintf(tiles + strlen(tiles), sizeof tiles - strlen(tiles), ", %d in %.1f%% of games", 1 << (FIRST_TILE + k), t->reach[k] * 100);
    return tiles;
}

/* the test after a round; false if the program is stopping */
static int64_t moves_at_test; /* the last one */
static bool run_test(const char *name)
{
    test_t t;
    for (int i = 0; i < nlate; i++) /* before the test, so that it tests what is saved */
        set_scales(&late[i]);
    if (!play_tests(name, PLAIN_TEST, ntest, &t))
        return false;
    const test_t *best = best_test();
    double top = best ? best->avg : 0;
    t.best = !best || t.avg > top;
    remember_test(t);
    write_history();
    const char *tiles = tiles_of(&t);
    char against[60] = "the new best";
    if (!t.best)
        snprintf(against, sizeof against, "best is still %s", points(top));
    if (!t.round)
        say("the start averages %s", points(t.avg));
    else if (moves == moves_at_test)
        say("round %d, without practice: %s, %s%s", t.round, points(t.avg), against, tiles);
    else
        say("round %d: %s, %s%s (%s moves/s%s)", t.round, points(t.avg), against, tiles, points(speed), alpha < full_alpha ? ", learning gently" : "");
    for (int i = 0; i < nlate; i++) {
        char text[500];
        report_late(&late[i], text, sizeof text);
        if (*text && moves > moves_at_test)
            say("%s", text);
    }
    moves_at_test = moves;
    return true;
}

/* the test before a save, looking ahead */
static bool run_look_test(void)
{
    test_t t;
    const double start = seconds();
    if (!play_tests("testing", LOOK_TEST, nlook, &t))
        return false;
    t.best = LOOKED;
    remember_test(t);
    say("looking one tile ahead: %s +- %s in %d games%s (%.0f s)", points(t.avg), points(t.err), nlook, tiles_of(&t), seconds() - start);
    return true;
}

/* The strength for the rounds before a save, the last one first. Learning at full strength keeps changing what it knows:
 * it gets better on the whole, but one round can be a few percent below the one before. A few gentle rounds average that
 * out, and best.net should be a network like that. */
static const float GENTLE[] = {0.03f, 0.1f, 0.1f};
#define NGENTLE 3
static float part_now(const steps_t *s)
{
    float part = 1;
    for (int i = 0; i < s->n && s->at[i].round <= round_now; i++)
        part = s->at[i].part;
    return part;
}
static float strength(double hours_a_round)
{
    const float part = part_now(&steps);
    if (part < 1)
        return full_alpha * part;
    if (!settles || hours_a_round <= 0 || save_hours <= 2 * NGENTLE * hours_a_round) /* too few rounds for both */
        return full_alpha;
    const double left = (save_hours - (now_ms() - last_save) / 3600e3) / hours_a_round;
    const int rounds = left > 1.1 ? (int)(left - 1.1) + 1 : 1; /* from now to the save, see main() */
    return rounds <= NGENTLE ? full_alpha * GENTLE[rounds - 1] : full_alpha;
}

/* the text of --steps; false if it isn't rounds that go up, each with a strength up to 1, above 0 or with `zero` also 0 */
static bool read_steps(const char *text, steps_t *s, bool zero)
{
    for (int used; s->n < (int)(sizeof s->at / sizeof *s->at); text++, s->n++) {
        if (sscanf(text, "%d:%f%n", &s->at[s->n].round, &s->at[s->n].part, &used) != 2)
            return false;
        if (!((s->at[s->n].part > 0 || (zero && s->at[s->n].part == 0)) && s->at[s->n].part <= 1) || (s->n && s->at[s->n].round <= s->at[s->n - 1].round))
            return false;
        text += used;
        if (*text != ',')
            return s->n++, !*text;
    }
    return false;
}
/* the text of --roads: up to three goals, each with the length of the chain that its road starts with, if it isn't EARLY */
static bool read_roads(const char *text)
{
    for (ngoals = 0; ngoals < MAX_ROADS; text++) {
        int *goal = &goals[ngoals], *first = &firsts[ngoals], used;
        *first = EARLY;
        if (sscanf(text, "%d%n", goal, &used) != 1 || *goal <= SMALLEST + EARLY || *goal > 16)
            return false;
        text += used;
        if (*text == ':') {
            if (sscanf(++text, "%d%n", first, &used) != 1 || *first < 1 || *first > EARLY)
                return false;
            text += used;
        }
        ngoals++;
        if (*text != ',')
            return !*text;
    }
    return false;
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
        else if (!strcmp(k, "--look-games")) nlook = atoi(v);
        else if (!strcmp(k, "--alpha")) alpha = full_alpha = atof(v);
        else if (!strcmp(k, "--settle")) settles = atoi(v);
        else if (!strcmp(k, "--steps") || !strcmp(k, "--early-steps") || !strcmp(k, "--older-steps")) {
            if (!read_steps(v, k[2] == 's' ? &steps : k[2] == 'e' ? &early_steps : &older_steps, k[2] == 'o')) {
                fprintf(stderr, "wrong %s %s: it goes like 400:0.1,1800:0.03\n", k, v);
                return 2;
            }
        }
        else if (!strcmp(k, "--late")) late_part = atof(v);
        else if (!strcmp(k, "--tables")) gigabytes = atof(v);
        else if (!strcmp(k, "--head-start")) head_start = atof(v);
        else if (!strcmp(k, "--roads")) { /* to other tiles, for the tests: 10 is a 1024. 14,15:1,16:1 is what it does without */
            if (!read_roads(v)) {
                fprintf(stderr, "wrong --roads %s: it goes like 14,15:1,16:1\n", v);
                return 2;
            }
        }
        else if (!strcmp(k, "--lambda")) lambda = atof(v);
        else if (!strcmp(k, "--unknown")) unknown = atof(v);
        else {
            fprintf(stderr, "unknown option %s\n", k);
            return 2;
        }
    }
    if (!dir || !status_file || threads < 1 || threads > 16 || ntest < 1 || nlook < 0 || late_part < 0 || late_part >= 1) {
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
        build_road(goals[i], firsts[i], true);
    tests = calloc(KEEP_TESTS + 1, sizeof *tests);
    results = calloc(ntest > nlook ? ntest : nlook, sizeof *results);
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
    moves_at_test = moves;
    if (!tests_made)
        run_test("testing the start");
    else if (!some_kept()) {
        /* Parts of it were put together, so no test says how well it plays, and the next round would become the best network
         * even if it is worse. So this counts as a round without practice, with the tables that later tests have too. */
        while (atomic_load(&tables_wanted) && !stopping) {
            write_status();
            usleep(500000);
        }
        if (run_test("testing the start")) {
            round_now++;
            if (!nlook || run_look_test())
                save();
        }
    }
    double round = 0; /* how long the last one took, in hours: 0 if that isn't known */
    while (!stopping) {
        const bool whole = done_in_round == 0; /* and not begun before a restart */
        const double start = seconds();
        alpha = strength(round);
        early_alpha = early_steps.n ? full_alpha * part_now(&early_steps) : alpha;
        older_alpha = older_steps.n ? full_alpha * part_now(&older_steps) : alpha;
        keep_at("training", PRACTICE);
        if (stopping || !run_test("testing"))
            break;
        done_in_round = 0;
        round_now++;
        round = whole ? (seconds() - start) / 3600 : 0;
        /* the next chance is a round away: save now if that would be too late */
        if (changed && (now_ms() - last_save) / 3600e3 + round * 1.1 > save_hours) {
            if (nlook && !run_look_test())
                break;
            save();
        }
    }
    if (changed)
        save();
    mode = "stopped";
    say("stopped");
    return 0;
}
