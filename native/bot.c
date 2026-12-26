/*
 * Plays 2048 for the largest tiles: the network, looking ahead, and exact endgame tables (endgame.h) once the five, six
 * or seven largest tiles are in place. Once there is a 65536 it stays where it is, as a wall, until a second one joins it.
 *
 *   gcc -O3 -mcpu=native -fno-strict-aliasing -o bot bot.c -lpthread -lm
 *   ./bot best.net --socket /run/user/1000/bot.sock     answers whoever connects: a board in, a move out
 *   ./bot best.net --web /tmp/bot.sock                  answers many moves at once, for the web page in space/
 *   ./bot best.net --games 300                          plays on its own copy of the game to see how far it gets
 *
 * --tables   how many GB the endgame tables may take (default 3.6, which holds all of them; 0 is none)
 * --keep-tables  the file to keep them in: making them takes a quarter of an hour, reading them a minute
 * --road     a network of chain.c for the road to one big tile; once for each of them
 * --road-look  how many tiles to look ahead with those (default 1)
 * --threads  how many processor cores to use (default 4)
 * --look     how many tiles to look ahead (default 1)
 * and with --games:
 * --seed     which games (default 1)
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
#include "ends.h"
#include "net.h"
#include <sys/socket.h>
#include <sys/un.h>

static int threads = 4, look = 1, road_look = 1;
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
static inline int cell_of(u64 b, int k) { return b >> 4 * k & 15; }

/* ---- the game, with every tile there can be ---- */

/* Moves the tiles of b one way, as the game does (0 up, 1 right, 2 down, 3 left), and returns the points, or -1 if
 * nothing moves. Slow, but it knows every tile. */
static int play_move(const uint8_t *b, int d, uint8_t *out)
{
    int points = 0;
    bool moved = false;
    for (int lane = 0; lane < 4; lane++) {
        int at[4], line[4], n = 0, m = 0;
        for (int i = 0; i < 4; i++) {
            at[i] = d == UP ? lane + 4 * i : d == DOWN ? lane + 4 * (3 - i) : d == LEFT ? 4 * lane + i : 4 * lane + 3 - i;
            if (b[at[i]])
                line[n++] = b[at[i]];
        }
        for (int i = 0; i < n; i++, m++)
            if (i + 1 < n && line[i] == line[i + 1])
                points += 1 << (line[i] + 1), line[m] = line[i++] + 1;
            else
                line[m] = line[i];
        for (int i = 0; i < 4; i++) {
            int tile = i < m ? line[i] : 0;
            moved |= b[at[i]] != tile;
            out[at[i]] = tile;
        }
    }
    return moved ? points : -1;
}
static int total_of(const uint8_t *b)
{
    int sum = 0;
    for (int k = 0; k < 16; k++)
        sum += b[k] ? 1 << b[k] : 0;
    return sum;
}
static int largest(const uint8_t *b)
{
    int top = 0;
    for (int k = 0; k < 16; k++)
        top = b[k] > top ? b[k] : top;
    return top;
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

/* ---- a 65536 ----
 * Nothing but another 65536 merges with it, so until the very end it is only in the way: it stays where it is, as a
 * wall, and the other 15 cells are played as usual. In its 4 bits it is written as a tile that is nowhere else on the
 * board, its label, and no move may change that cell. Not as a 32768 if it can be helped: two of those become a
 * 32768 again in engine.h, and the cell wouldn't change. */
typedef struct {
    int cell, label; /* cell -1: there is none */
} wall_t;
#define NO_WALL ((wall_t){-1, 0})
static inline bool allowed(u64 after, int reward, wall_t wall)
{
    return reward >= 0 && (wall.cell < 0 || cell_of(after, wall.cell) == wall.label);
}

/* 32768 16384 2048 looks like 16384 8192 2048, and like 8192 4096 2048: halving all tiles above a gap changes nothing
 * about which of them can be merged now. The network has practised most with an 8192, so from a 16384 on it gets to see
 * the board halved as often as that takes. Every round of the game, to 32768, 49152, 57344 and so on, then looks like
 * the one it knows best. */
#define HALVE_FROM 14
static u64 halved_fast(u64 b)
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

/* the same with a wall, which is a 65536 */
static u64 halved(u64 b, wall_t wall)
{
    if (wall.cell < 0)
        return halved_fast(b);
    int v[16];
    u64 small = 0;
    for (int k = 0; k < 16; k++)
        v[k] = k == wall.cell ? 16 : cell_of(b, k);
    for (;;) {
        int top = 0, gap;
        u32 there = 0;
        for (int k = 0; k < 16; k++)
            there |= 1u << v[k], top = v[k] > top ? v[k] : top;
        if (top < HALVE_FROM)
            break;
        for (gap = top - 1; gap && there >> gap & 1; gap--)
            ;
        if (!gap)
            break; /* every tile from 2 up: a full board, and nothing can move */
        for (int k = 0; k < 16; k++)
            v[k] -= v[k] > gap;
    }
    for (int k = 0; k < 16; k++)
        small |= (u64)(v[k] < 15 ? v[k] : 15) << 4 * k;
    return small;
}

/* ---- the network's move ---- */

#define SEEN 14 /* bits: how many positions a search remembers */
#define WON 1e9f /* a second 65536 beside the first */
typedef struct {
    u64 board;
    int look;
    float value;
} seen_t;
typedef struct { /* what one game's moves are worked out with */
    seen_t *seen;
    wall_t wall;
    chain_seen_t *road_seen;
    int road; /* the goal of the network that road_seen is about */
} mind_t;

static float after_move(mind_t *m, u64 b, int look);

/* What the best move from here brings, its reward included; 0 if there is none. Looks `look` tiles ahead. */
static float best_move(mind_t *m, u64 b, int look, int *move)
{
    u64 after[4], small[4];
    int reward[4], small_reward[4], best = -1;
    float top = 0;
    all_moves(b, after, reward);
    all_moves(halved(b, m->wall), small, small_reward); /* the same moves, with rewards that fit the network's values */
    for (int d = 0; d < 4; d++) {
        if (!allowed(after[d], reward[d], m->wall))
            continue;
        float v = m->wall.cell >= 0 && reward[d] >= 65536 ? WON : small_reward[d] + after_move(m, after[d], look);
        if (best < 0 || v > top)
            top = v, best = d;
    }
    if (move)
        *move = best;
    return top;
}
/* the network's value, or the average over every tile that can come */
static float after_move(mind_t *m, u64 b, int look)
{
    if (!look) {
        u32 ix[LOOKUPS];
        int fresh;
        look_up(halved(b, m->wall), ix);
        fetch(ix);
        return value(ix, &fresh);
    }
    seen_t *s = &m->seen[(b ^ (u64)look << 60) * 0x9E3779B97F4A7C15ULL >> (64 - SEEN)];
    if (s->board == b && s->look == look)
        return s->value;
    float twos = 0, fours = 0;
    u64 empty = empty_cells(b);
    for (u64 e = empty; e; e &= e - 1) {
        u64 cell = e & -e;
        twos += best_move(m, b | cell, look - 1, NULL);
        fours += best_move(m, b | cell << 1, look - 1, NULL);
    }
    float v = (0.9f * twos + 0.1f * fours) / __builtin_popcountll(empty);
    *s = (seen_t){b, look, v};
    return v;
}

/* ---- the tables' move ---- */

/* The best move by the tables: to a board with the five, six or seven largest tiles in place in one of its turns, all
 * different, the wall among them if there is one, and the smallest where another can get to it. Or away from one, if the
 * next move can put them back. If there are several plans, the one that makes the largest tile: the others are only steps
 * on the way to it, and have a better chance for that reason alone. Returns if there is one that is good enough to follow.
 * The last 1024 of a full row of big tiles is worth trying at a much smaller chance, and the very last step to a 131072
 * at any. */
#define FOLLOW 0.1f
#define FOLLOW_AT_THE_END 0.01f
typedef struct {
    int shape, T, last; /* the last cell in place */
    u32 big;            /* which tiles are, a bit for each, the wall as a 65536 */
} plan_t;

/* x in this turn, with the wall at a cell or at -1: are they in place? */
static bool in_place(const plan_t *p, u64 x, int at_wall)
{
    static const int REACHED[SHAPES] = {4, 2, 3}; /* the cells before are walled in by the others */
    const int smallest = p->shape == FIVE ? p->T + 1 : p->T;
    u32 seen = 0;
    bool reached = false;
    if (at_wall > p->last)
        return false;
    for (int i = 0; i <= p->last; i++) {
        int v = i == at_wall ? 16 : cell_of(x, i);
        seen |= 1u << v;
        reached |= v == smallest && i >= REACHED[p->shape];
    }
    return reached && seen == p->big;
}
static bool table_move(u64 b, const u64 after[4], const int reward[4], wall_t wall, int *move, float *its_chance)
{
    float best = -1;
    int making = 0;
    u64 none = 0;
    if (!atomic_load_explicit(&complete, memory_order_acquire))
        return false;
    for (int shape = 0; shape < SHAPES; shape++) {
        plan_t p = {shape, 0, IN_PLACE(shape) - 1, 0};
        int count[17] = {0}, v = 16, n = 0;
        for (int k = 0; k < 16; k++)
            count[k == wall.cell ? 16 : cell_of(b, k)]++;
        for (; v && n < IN_PLACE(shape) && count[v] < 2; v--) /* the largest ones, all different */
            n += count[v], p.big |= (u32)count[v] << v;
        if (n < IN_PLACE(shape))
            continue;
        /* the smallest is v + 1. Six or seven in place need one more like it, five two that are half as large */
        p.T = shape == FIVE ? v : v + 1;
        if (p.T < lowest[shape] || p.T > highest[shape] || (shape == FIVE && count[v]))
            continue;
        for (int turn = 0; turn < 8; turn++) {
            const u64 mask = FIXED[shape], x = turned(b, turn);
            const int at_wall = wall.cell < 0 ? -1 : __builtin_ctzll(turned(15ULL << 4 * wall.cell, turn)) / 4;
            const bool now = in_place(&p, x, at_wall);
            for (int d = 0; d < 4; d++) {
                u64 a = turned(after[d], turn);
                float c = 0;
                if (!allowed(after[d], reward[d], wall))
                    continue;
                if ((a & mask) == (x & mask) ? now : in_place(&p, a, at_wall))
                    c = at_least(a, p.T) & ~mask ? made(a, p.T, shape, &none) : chance(a, p.T, shape, &none);
                else if (now) { /* every large tile as the stand-in for its place */
                    u64 y = a;
                    for (int k = 0; k < 16; k++)
                        for (int i = 0; i <= p.last; i++)
                            if (cell_of(a, k) == cell_of(x, i))
                                y = (y & ~(15ULL << 4 * k)) | (STAND_IN[shape] >> 4 * i & 15) << 4 * k;
                    c = trip(y, p.T, shape, trips, &none);
                } else
                    continue;
                /* a plan with too little hope counts as none, but its move is better than nothing to say */
                int T = c > 0 && c >= (shape == SEVEN ? 0 : p.T == 10 ? FOLLOW_AT_THE_END : FOLLOW) ? p.T : 0;
                if (T > making || (T == making && c > best))
                    best = c, *move = d, making = T;
            }
        }
    }
    if (its_chance)
        *its_chance = best;
    return making > 0;
}

/* ---- the move of a network for the road to one big tile (chain.h) ---- */

static road_t *roads[18]; /* by their goal */

/* The road that a board is on: to the tile twice as large as its largest. Its chain has to be clean, each tile in it
 * only once: two of the same are about to merge, and the other network can do that. */
static int road_move(mind_t *m, const uint8_t *cells, float *its_chance)
{
    int top = 0, move;
    bool pair;
    u64 b;
    for (int k = 0; k < 16; k++)
        top = cells[k] > top ? cells[k] : top;
    const road_t *R = top < 16 ? roads[top + 1] : NULL;
    if (!R)
        return -1;
    int length = chain_of(R, cells, &b, &pair);
    if (pair || length < R->from)
        return -1;
    if (m->road != R->goal) {
        memset(m->road_seen, 0, sizeof *m->road_seen << CHAIN_SEEN);
        m->road = R->goal;
    }
    *its_chance = chain_best(R, m->road_seen, b, length, road_look, &move);
    return move;
}

/* the move for a board, or -1 */
static int choose(mind_t *m, u64 b, const u64 after[4], const int reward[4], bool *by_table)
{
    int move;
    *by_table = table_move(b, after, reward, m->wall, &move, NULL);
    if (!*by_table)
        best_move(m, b, look, &move);
    return move;
}

/* any move that is possible, the one with the most points first; -1 if there is none */
static int any_move(const uint8_t *b)
{
    uint8_t out[16];
    int best = -1, most = -1;
    for (int d = 0; d < 4; d++) {
        int points = play_move(b, d, out);
        if (points > most)
            most = points, best = d;
    }
    return best;
}

/* what the network hopes for against what the tables know */
static float optimism = 0.7f;

/* the move for a board with any tiles, or -1 */
static int decide(mind_t *m, const uint8_t *cells, bool *by_table)
{
    uint8_t b[16];
    int walls = 0;
    u32 there = 0;
    wall_t wall = NO_WALL;
    *by_table = false;
    memcpy(b, cells, 16);
    for (int k = 0; k < 16; k++)
        if (b[k] >= 16)
            walls++, wall.cell = k;
        else
            there |= 1u << b[k];
    if (walls > 1) /* two 65536 */
        return any_move(cells);
    if (walls) {
        for (wall.label = 14; wall.label && there >> wall.label & 1; wall.label--)
            ;
        if (!wall.label && !(there >> 15 & 1))
            wall.label = 15;
        if (!wall.label) /* the board is full of different tiles */
            return any_move(cells);
        b[wall.cell] = wall.label;
    }
    if (wall.cell != m->wall.cell || wall.label != m->wall.label) { /* a board can mean something else now */
        memset(m->seen, 0, sizeof *m->seen << SEEN);
        m->wall = wall;
    }
    u64 packed = 0, after[4];
    int reward[4];
    bool some = false;
    for (int k = 0; k < 16; k++)
        packed |= (u64)b[k] << 4 * k;
    all_moves(packed, after, reward);
    for (int d = 0; d < 4; d++)
        some |= allowed(after[d], reward[d], wall);
    if (!some) /* only the wall can move: too bad */
        return any_move(cells);
    if (!walls) {
        float road = 0, table = -1;
        int along = road_move(m, cells, &road), d;
        if (along >= 0) {
            table_move(packed, after, reward, wall, &d, &table);
            *by_table = table > 0 && table > optimism * road;
            return *by_table ? d : along;
        }
    }
    return choose(m, packed, after, reward, by_table);
}
static mind_t new_mind(void) { return (mind_t){.seen = calloc(1 << SEEN, sizeof(seen_t)), .wall = NO_WALL, .road_seen = calloc(1 << CHAIN_SEEN, sizeof(chain_seen_t))}; }
static void forget_mind(mind_t *m)
{
    free(m->seen);
    free(m->road_seen);
}

/* ---- answering ---- */

/* The new tile of the original game's page: first which tile, then where, counting the empty cells column by column.
 * `s` is where the page's random numbers are (space/bot.js makes them with next_random too). */
static void tile_of_the_page(uint8_t *b, u32 *s)
{
    int empty[16], n = 0, tile = next_random(s) / 4294967296.0 < 0.9 ? 1 : 2;
    for (int x = 0; x < 4; x++)
        for (int y = 0; y < 4; y++)
            if (!b[4 * y + x])
                empty[n++] = 4 * y + x;
    if (n)
        b[empty[(int)(next_random(s) / 4294967296.0 * n)]] = tile;
}
/* A web page asks for up to MANY moves at once: its board, its random numbers and how many. The answer is the board and
 * the random numbers after them, how many there are (fewer if the game is over), and a character for each, 0 to 3.
 * The moves don't depend on the random numbers, which only say what the page will do in between. */
#define MANY 1000
typedef struct {
    uint8_t cells[16];
    u32 random, count;
} page_t;
static void *answer_page(void *arg)
{
    int line = (intptr_t)arg;
    mind_t m = new_mind();
    struct {
        page_t page;
        char moves[MANY];
    } a;
    while (recv(line, &a.page, sizeof a.page, MSG_WAITALL) == sizeof a.page) {
        u32 n = 0, count = a.page.count < MANY ? a.page.count : MANY;
        bool fine = true;
        for (int k = 0; k < 16; k++)
            fine &= a.page.cells[k] < 18;
        for (; fine && n < count; n++) {
            bool by_table;
            int d = decide(&m, a.page.cells, &by_table);
            if (d < 0)
                break;
            play_move(a.page.cells, d, a.page.cells);
            tile_of_the_page(a.page.cells, &a.page.random);
            a.moves[n] = '0' + d;
        }
        a.page.count = n;
        if (send(line, &a, sizeof a.page + n, MSG_NOSIGNAL) != (ssize_t)(sizeof a.page + n))
            break;
    }
    close(line);
    forget_mind(&m);
    return NULL;
}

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
static int serve(const char *path, void *(*answer)(void *))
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
static int *totals, *tops; /* each game's tiles at the end: their sum, and the largest */
static _Atomic long long played, by_tables;

static bool trace; /* every move of the first game, on stderr */
static bool reached(const uint8_t *b, int n) { return n < 32 ? largest(b) >= n : total_of(b) >= n; }

static void *play_games(void *arg)
{
    mind_t m = new_mind();
    for (int g; (g = atomic_fetch_add(&next_game, 1)) < ngames;) {
        u64 rng = which << 40 | (u64)g << 16 | 1;
        uint8_t b[16] = {0};
        int n = 0, tabled = 0, kept = 0;
        if (nstarts)
            memcpy(b, starts[g % nstarts], 16);
        else
            new_tile(b, &rng), new_tile(b, &rng);
        while (largest(b) < 17 && (!until || !reached(b, until))) {
            bool by_table;
            int d = decide(&m, b, &by_table);
            if (d < 0 || play_move(b, d, b) < 0)
                break;
            new_tile(b, &rng);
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
    double t = now();
    totals = calloc(ngames, sizeof *totals);
    tops = calloc(ngames, sizeof *tops);
    next_game = 0;
    played = by_tables = 0;
    on_all_cores(play_games);
    t = now() - t;
    printf("%d games in %.0f s, %.0f moves a second, %.0f%% of them by the tables\n", ngames, t, played / t, 100.0 * by_tables / played);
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
static const char *net_path, *socket_path, *web_path, *road_paths[8];
static int nroads;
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
    for (int i = 0; i + 1 < argc; i += 2) {
        char *v = argv[i + 1];
        if (first && !strcmp(argv[i], "--socket")) socket_path = v;
        else if (first && !strcmp(argv[i], "--web")) web_path = v;
        else if (first && !strcmp(argv[i], "--tables")) gigabytes = atof(v);
        else if (first && !strcmp(argv[i], "--keep-tables")) tables_path = v;
        else if (!strcmp(argv[i], "--optimism")) optimism = atof(v);
        else if (first && !strcmp(argv[i], "--threads")) threads = atoi(v);
        else if (!strcmp(argv[i], "--games")) ngames = atoi(v);
        else if (!strcmp(argv[i], "--seed")) which = atoi(v);
        else if (first && !strcmp(argv[i], "--road") && nroads < 8) road_paths[nroads++] = v;
        else if (!strcmp(argv[i], "--road-look")) road_look = atoi(v);
        else if (!strcmp(argv[i], "--look")) look = atoi(v);
        else if (!strcmp(argv[i], "--start")) start = v;
        else if (!strcmp(argv[i], "--until")) until = atoi(v);
        else if (!strcmp(argv[i], "--keep-at")) list = v;
        else if (!strcmp(argv[i], "--pool")) keep = v;
        else if (!strcmp(argv[i], "--plan") && first) ;
        else wrong = true;
    }
    if (wrong || threads < 1 || threads > 16 || look < 0 || look > 3 || road_look < 0 || road_look > 4 || !list != !keep)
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

static void *tables_later(void *arg)
{
    make_tables(threads, tables_path);
    return arg;
}

int main(int argc, char **argv)
{
    const char *plan = NULL;
    for (int i = 2; i + 1 < argc; i += 2)
        if (!strcmp(argv[i], "--plan"))
            plan = argv[i + 1];
    net_path = argv[1];
    if (argc < 4 || !options(argc - 2, argv + 2, true) || !!socket_path + !!web_path + (ngames > 0) + !!plan != 1) {
        fprintf(stderr, "usage: bot NETWORK (--socket PATH | --web PATH | --games N | --plan FILE) [--tables GB [--keep-tables FILE]] [--threads N] [--look N] [--seed N] [--start FILE] [--until N] [--keep-at N,... --pool P]\n");
        return 2;
    }
    setvbuf(stdout, NULL, _IOLBF, 0);
    trace = getenv("TRACE");
    build_rows();
    build_sets(STAGES, NSTAGES);
    tests = calloc(KEEP_TESTS + 1, sizeof *tests);
    int found = read_net(net_path);
    if (found < 1) {
        fprintf(stderr, found ? "%s is damaged\n" : "can't read %s\n", net_path);
        return 1;
    }
    /* halved boards never need the tables for a 16384 and up: give their memory back */
    for (int i = 0; i < nsets; i++)
        if (sets[i].from >= HALVE_FROM) {
            const uintptr_t page = sysconf(_SC_PAGESIZE), from = (uintptr_t)(cells + sets[i].at), to = from + (size_t)sets[i].tab * LARGE * sizeof *cells;
            madvise((void *)((from + page - 1) / page * page), to / page * page - (from + page - 1) / page * page, MADV_DONTNEED);
        }
    build_chain_rows();
    known = by_table;
    for (int i = 0; i < nroads; i++) {
        u32 head[2] = {0};
        FILE *f = fopen(road_paths[i], "rb");
        road_t *R = malloc(sizeof *R);
        bool ok = f && fread(head, sizeof head, 1, f) == 1 && head[1] >= 13 && head[1] <= 16;
        if (f)
            fclose(f);
        if (ok)
            build_road(R, head[1], false);
        if (!ok || read_road(R, road_paths[i]) < 1) {
            fprintf(stderr, "can't read %s\n", road_paths[i]);
            return 1;
        }
        roads[R->goal] = R;
    }
    if (gigabytes > 0 && !make_room(gigabytes)) {
        fprintf(stderr, "%.2f GB is too little for the tables, or more than there is\n", gigabytes);
        return 1;
    }
    if (web_path) { /* visitors don't wait for the tables: until they are there the network plays alone */
        pthread_t t;
        if (gigabytes > 0 && !pthread_create(&t, NULL, tables_later, NULL))
            pthread_detach(t);
        return serve(web_path, answer_page);
    }
    if (gigabytes > 0)
        make_tables(threads, tables_path);
    if (socket_path)
        return serve(socket_path, answer);
    if (plan)
        return follow(plan);
    measure();
    close_pools();
    return 0;
}
