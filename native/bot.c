/*
 * Plays 2048 for the largest tiles: the network, looking ahead, and exact endgame tables (endgame.h) once the five, six
 * or seven largest tiles are in place. Once there is a 65536 it stays where it is, as a wall, until a second one joins it.
 *
 *   gcc -O3 -mcpu=native -fno-strict-aliasing -o bot bot.c -lpthread -lm
 *   ./bot best.net --socket /run/user/1000/bot.sock     answers whoever connects: a board in, a move out
 *   ./bot best.net --games 300                          plays on its own copy of the game to see how far it gets
 *
 * --tables   how many GB the endgame tables may take (default 3.6, which holds all of them; 0 is none)
 * --keep-tables  the file to keep them in: making them takes a quarter of an hour, reading them a minute
 * --threads  how many processor cores to use (default 4)
 * --look     how many tiles to look ahead (default 1), and --road-look on the road to a 16384 or more (default 1)
 * --unlikely CHANCE  look no further from a board that is as unlikely as this or more, which is what makes more than three
 *            tiles ahead possible (default 0: look everywhere)
 * --poor PART  on the road to a 16384 or more, only follow moves with at least this part of the best one's odds at first
 *            glance (default 0: follow them all)
 * and with --games:
 * --seed     which games (default 1; 0 is the trainer's test games)
 * --start FILE              start from the boards in FILE, one a line, instead of an empty board
 * --until N                 stop a game once its tiles add up to N or more (below 32: once it has a tile of 2^N)
 * --keep-at N,... --pool P  add each game's board to P-N.txt when its tiles first add up to N or more (below 32, the
 *                           same as for --until)
 * --plan FILE               several of these one after the other, a line each (`--games 300 --look 2 ...`), with the
 *                           tables made only once
 * TRACE=1 in the environment prints every move of the first game.
 *
 * A board is 16 bytes, one for each cell in engine.h's order: the power of two of its tile, 0 if it is empty, 16 for a
 * 65536. In a file it is 16 digits in base 32, the last cell first. The answer is one character: 0 up, 1 right, 2 down,
 * 3 left, 4 no move left, and 8 more if the move is from the tables.
 */
#define _GNU_SOURCE
#include "play.h"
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
/* ---- the game ---- */

static int total_of(const uint8_t *b)
{
    int sum = 0;
    for (int k = 0; k < 16; k++)
        sum += b[k] ? 1 << b[k] : 0;
    return sum;
}
/* as the game does: an empty cell, each as likely, and a 4 one time in ten */
static void new_tile(uint8_t *b, u64 *rng)
{
    int empty[16], n = 0;
    for (int k = 0; k < 16; k++)
        if (!b[k])
            empty[n++] = k;
    u64 z = next_random64(rng);
    if (n)
        b[empty[(z >> 32) * n >> 32]] = (u32)z < FOURS ? 2 : 1;
}
static const char DIGITS[] = "0123456789abcdefghijklmnopqrstuv";
static bool read_board(const char *text, uint8_t *b)
{
    for (int k = 0; k < 16; k++) {
        const char *digit = text[k] ? strchr(DIGITS, text[k]) : NULL;
        if (!digit)
            return false;
        b[15 - k] = digit - DIGITS;
    }
    return true;
}
static void write_board(const uint8_t *b, char *text)
{
    for (int k = 0; k < 16; k++)
        text[k] = DIGITS[b[15 - k]];
    text[16] = 0;
}

/* ---- answering ---- */

static void *answer(void *arg)
{
    int line = (intptr_t)arg;
    mind_t m = new_mind();
    uint8_t cells[16];
    while (recv(line, cells, sizeof cells, MSG_WAITALL) == sizeof cells) {
        bool by_table;
        int d = decide(&m, cells, &by_table);
        char c = '0' + (d < 0 ? 4 : d + 8 * by_table);
        if (send(line, &c, 1, MSG_NOSIGNAL) != 1)
            break;
    }
    close(line);
    forget_mind(&m);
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

static int ngames, until, nstarts, nkeep, keep_at[16];
static uint8_t (*starts)[16];
static FILE *pool[16];
static pthread_mutex_t pool_lock = PTHREAD_MUTEX_INITIALIZER;
static atomic_int next_game;
static int *totals, *tops, *scores; /* each game's tiles at the end: their sum, and the largest. And its points */
static _Atomic long long played, by_tables;

static bool trace; /* every move of the first game, on stderr */
static bool reached(const uint8_t *b, int n) { return n < 32 ? largest(b) >= n : total_of(b) >= n; }

static void *play_games(void *arg)
{
    mind_t m = new_mind();
    for (int g; (g = atomic_fetch_add(&next_game, 1)) < ngames;) {
        u64 rng = which << 40 | (u64)g << 16 | 1;
        u32 test = mix_seed(20481, 7, g);
        uint8_t b[16] = {0};
        int n = 0, tabled = 0, kept = 0, points;
#define NEW_TILE() (which ? new_tile(b, &rng) : new_test_tile(b, &test))
        if (nstarts)
            memcpy(b, starts[g % nstarts], 16);
        else
            NEW_TILE(), NEW_TILE();
        while (largest(b) < 17 && (!until || !reached(b, until))) {
            bool by_table;
            int d = decide(&m, b, &by_table);
            if (d < 0 || (points = play_move(b, d, b)) < 0)
                break;
            NEW_TILE();
            scores[g] += points;
            n++, tabled += by_table;
            if (trace && !g) {
                char text[17];
                write_board(b, text);
                fprintf(stderr, "%5d %c%s %s\n", n, "urdl"[d], by_table ? " table" : "      ", text);
            }
            for (int i = 0; i < nkeep; i++)
                if (!(kept >> i & 1) && reached(b, keep_at[i])) {
                    char text[17];
                    write_board(b, text);
                    pthread_mutex_lock(&pool_lock);
                    fprintf(pool[i], "%s\n", text);
                    fflush(pool[i]);
                    pthread_mutex_unlock(&pool_lock);
                    kept |= 1 << i;
                }
        }
        totals[g] = total_of(b);
        tops[g] = largest(b);
        played += n;
        by_tables += tabled;
    }
    forget_mind(&m);
    return arg;
}
static int measure(void)
{
    static const int mark[] = {8192, 16384, 24576, 28672, 32768, 40960, 49152, 57344, 61440, 63488, 64512, 65536, 73728, 81920, 90112, 98304, 114688, 122880, 126976, 129024, 130048, 131072};
    double t = now(), average = 0;
    totals = calloc(ngames, sizeof *totals);
    tops = calloc(ngames, sizeof *tops);
    scores = calloc(ngames, sizeof *scores);
    next_game = 0;
    played = by_tables = 0;
    on_all_cores(play_games);
    t = now() - t;
    printf("%d games in %.0f s, %.0f moves a second, %.0f%% of them by the tables\n", ngames, t, played / t, 100.0 * by_tables / played);
    for (int g = 0; g < ngames; g++)
        average += (double)scores[g] / ngames;
    printf("average %.0f points\n", average);
    if (until) {
        int n = 0;
        for (int g = 0; g < ngames; g++)
            n += until < 32 ? tops[g] >= until : totals[g] >= until;
        printf("got to %d in %.2f%% of games (%d)\n", until < 32 ? 1 << until : until, 100.0 * n / ngames, n);
    }
    for (size_t i = 0; i < sizeof mark / sizeof *mark; i++) {
        int n = 0;
        for (int g = 0; g < ngames; g++)
            n += totals[g] >= mark[i];
        if (n)
            printf("a total of %6d in %6.2f%% of games (%d)\n", mark[i], 100.0 * n / ngames, n);
    }
    for (int tile = 13; tile <= 17; tile++) {
        int n = 0;
        for (int g = 0; g < ngames; g++)
            n += tops[g] >= tile;
        printf("a %6d in %6.2f%% of games (%d)\n", 1 << tile, 100.0 * n / ngames, n);
    }
    free(totals);
    free(tops);
    free(scores);
    return 0;
}
static int read_starts(const char *path)
{
    char line[100];
    FILE *f = fopen(path, "r");
    if (!f)
        return 0;
    free(starts);
    nstarts = 0;
    starts = malloc(sizeof *starts << 20);
    while (nstarts < 1 << 20 && fgets(line, sizeof line, f))
        nstarts += read_board(line, starts[nstarts]);
    fclose(f);
    return nstarts;
}

/* the options of one measurement, or of the whole program; false if one is wrong */
static const char *net_path, *socket_path;
static double gigabytes = 3.6;
static const char *tables_path;
static bool options(int argc, char **argv, bool first)
{
    const char *start = NULL, *keep = NULL;
    char *list = NULL;
    bool wrong = argc % 2;
    ngames = until = nkeep = 0;
    nstarts = 0;
    look = road_look = 1;
    unlikely = poor = 0;
    for (int i = 0; i + 1 < argc; i += 2) {
        char *v = argv[i + 1];
        if (first && !strcmp(argv[i], "--socket")) socket_path = v;
        else if (first && !strcmp(argv[i], "--tables")) gigabytes = atof(v);
        else if (first && !strcmp(argv[i], "--keep-tables")) tables_path = v;
        else if (!strcmp(argv[i], "--optimism")) optimism = atof(v);
        else if (first && !strcmp(argv[i], "--threads")) threads = atoi(v);
        else if (!strcmp(argv[i], "--games")) ngames = atoi(v);
        else if (!strcmp(argv[i], "--seed")) which = atoi(v);
        else if (!strcmp(argv[i], "--road-look")) road_look = atoi(v);
        else if (!strcmp(argv[i], "--look")) look = atoi(v);
        else if (!strcmp(argv[i], "--unlikely")) unlikely = atof(v);
        else if (!strcmp(argv[i], "--poor")) poor = atof(v);
        else if (!strcmp(argv[i], "--start")) start = v;
        else if (!strcmp(argv[i], "--until")) until = atoi(v);
        else if (!strcmp(argv[i], "--keep-at")) list = v;
        else if (!strcmp(argv[i], "--pool")) keep = v;
        else if (!strcmp(argv[i], "--plan") && first) ;
        else wrong = true;
    }
    const int furthest = unlikely > 0 ? 9 : 4; /* everywhere, or only from boards that are likely enough */
    if (wrong || threads < 1 || threads > 16 || look < 0 || look >= furthest || road_look < 0 || road_look > furthest || !(unlikely >= 0 && unlikely < 1) || !(poor >= 0 && poor <= 1) || !list != !keep)
        return false;
    if (start && !read_starts(start)) {
        fprintf(stderr, "no boards in %s\n", start);
        return false;
    }
    for (char *n = list ? strtok(list, ",") : NULL; n && nkeep < 16; n = strtok(NULL, ",")) {
        char path[4096];
        keep_at[nkeep] = atoi(n);
        snprintf(path, sizeof path, "%s-%d.txt", keep, keep_at[nkeep]);
        if (!(pool[nkeep++] = fopen(path, "a"))) {
            perror(path);
            return false;
        }
    }
    return true;
}
static void close_pools(void)
{
    for (int i = 0; i < nkeep; i++)
        fclose(pool[i]);
}
/* each line of a plan is one measurement */
static int follow(const char *plan)
{
    char line[2048];
    FILE *f = fopen(plan, "r");
    if (!f) {
        perror(plan);
        return 1;
    }
    while (fgets(line, sizeof line, f)) {
        char *argv[64];
        int argc = 0;
        for (char *w = strtok(line, " \t\n"); w && argc < 64; w = strtok(NULL, " \t\n"))
            argv[argc++] = w;
        if (!argc || argv[0][0] == '#')
            continue;
        for (int i = 0; i < argc; i++)
            printf("%s%s", i ? " " : "== ", argv[i]);
        printf("\n");
        if (!options(argc, argv, false) || ngames < 1) {
            printf("that line is wrong\n");
            continue;
        }
        measure();
        close_pools();
    }
    fclose(f);
    return 0;
}

int main(int argc, char **argv)
{
    const char *plan = NULL;
    for (int i = 2; i + 1 < argc; i += 2)
        if (!strcmp(argv[i], "--plan"))
            plan = argv[i + 1];
    net_path = argv[1];
    if (argc < 4 || !options(argc - 2, argv + 2, true) || !!socket_path + (ngames > 0) + !!plan != 1) {
        fprintf(stderr, "usage: bot NETWORK (--socket PATH | --games N | --plan FILE) [--tables GB [--keep-tables FILE]] [--threads N] [--look N] [--road-look N] [--unlikely CHANCE] [--poor PART] [--seed N] [--start FILE] [--until N] [--keep-at N,... --pool P]\n");
        return 2;
    }
    setvbuf(stdout, NULL, _IOLBF, 0);
    trace = getenv("TRACE");
    build_rows();
    build_sets(STAGES, NSTAGES);
    tests = calloc(KEEP_TESTS + 1, sizeof *tests);
    int found = read_net(net_path, false);
    if (found < 1) {
        fprintf(stderr, found ? "%s is damaged\n" : "can't read %s\n", net_path);
        return 1;
    }
    build_chain_rows();
    known = by_table;
    if (gigabytes > 0 && !make_room(gigabytes)) {
        fprintf(stderr, "%.2f GB is too little for the tables, or more than there is\n", gigabytes);
        return 1;
    }
    if (gigabytes > 0)
        make_tables(threads, tables_path);
    if (socket_path)
        return serve(socket_path);
    if (plan)
        return follow(plan);
    measure();
    close_pools();
    return 0;
}
