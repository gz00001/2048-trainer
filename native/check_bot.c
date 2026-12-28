/*
 * Checks how bot.c chooses its moves.
 *   gcc -O2 -mcpu=native -fno-strict-aliasing -o check_bot check_bot.c -lpthread -lm && ./check_bot
 */
#define main bot_main
#include "bot.c"
#undef main

#define OK(what, ...)                                    \
    do {                                                 \
        if (!(what)) {                                   \
            printf("line %d: ", __LINE__);               \
            printf(__VA_ARGS__);                         \
            printf("\n");                                \
            exit(1);                                     \
        }                                                \
    } while (0)

static u64 seed = 4321;

/* tiles by their size, from the top left corner */
static u64 board(const int *tile, int n)
{
    u64 b = 0;
    for (int i = 0; i < n; i++)
        for (int v = tile[i]; v > 1; v /= 2)
            b += 1ull << 4 * i;
    return b;
}
#define BOARD(...) board((int[]){__VA_ARGS__}, sizeof((int[]){__VA_ARGS__}) / sizeof(int))

/* the same with a 65536 at `wall`, written as `label` */
static u64 walled(u64 b, int wall, int label) { return (b & ~(15ULL << 4 * wall)) | (u64)label << 4 * wall; }

static u64 halved(u64 b, wall_t wall, int *which) { return halved_fast(as_practised(b, wall), which); }

static void check_halving(void)
{
    int which, as;
    OK(halved(BOARD(8192, 4096, 2, 0, 2), NO_WALL, &which) == BOARD(8192, 4096, 2, 0, 2) && !which, "an 8192 stays");
    OK(halved(BOARD(16384, 8192, 2048, 4), NO_WALL, &which) == BOARD(8192, 4096, 2048, 4), "above the gap");
    OK(halved(BOARD(32768, 16384, 2048, 4), NO_WALL, &which) == BOARD(8192, 4096, 2048, 4), "twice");
    OK(halved(BOARD(32768, 16384, 8192, 4096, 2048, 512), NO_WALL, &which) == BOARD(8192, 4096, 2048, 1024, 512, 256), "gap after gap");
    OK(halved(BOARD(16384, 8192, 8192, 4096, 2048), NO_WALL, &which) == BOARD(8192, 4096, 4096, 2048, 1024), "a pair stays a pair");
    for (int n = 0; n < 200000; n++) { /* the same moves are possible, and they do the same to the halved board */
        u64 b = 0, after[4], small[4];
        int reward[4], small_reward[4];
        for (int k = 0; k < 16; k++) {
            u64 z = next_random64(&seed);
            b |= (z % 3 ? z >> 8 & 7 : (z >> 8) % 16) << 4 * k;
        }
        u64 h = halved(b, NO_WALL, &which);
        all_moves(b, after, reward);
        all_moves(h, small, small_reward);
        for (int d = 0; d < 4; d++) {
            OK((reward[d] < 0) == (small_reward[d] < 0), "move %d of %016llx", d, (long long)b);
            OK(empty_cells(after[d]) == empty_cells(small[d]), "move %d of %016llx, halved %016llx", d, (long long)b, (long long)h);
        }
    }
    /* a 65536 is halved too, whatever its label */
    OK(halved(walled(BOARD(0, 32768, 2048, 4), 0, 3), (wall_t){0, 3}, &which) == BOARD(8192, 4096, 2048, 4), "a 65536");
    halved(BOARD(32768, 16384, 2048, 4), NO_WALL, &as);
    OK(which == as && which, "its large tiles are %x, not %x", which, as); /* practice has no 65536, so it counts as a 32768 */
    OK(halved(walled(BOARD(0, 32768, 16384, 8192, 512, 2), 0, 14), (wall_t){0, 14}, &which) == BOARD(8192, 4096, 2048, 1024, 512, 2), "a 65536 and its row");
    halved(BOARD(32768, 16384, 8192, 4096, 512, 2), NO_WALL, &as);
    OK(which == as && which, "its large tiles are %x, not %x", which, as);

    /* what the large tiles add counts in play too, also when it looks ahead */
    mind_t m = new_mind();
    const u64 b = BOARD(16384, 8192, 2048, 4);
    halved(b, NO_WALL, &which);
    OK(which, "it isn't halved");
    tall[which].w = 1000;
    OK(after_move(&m, b, 0) == 1000, "it isn't counted");
    const float ahead = after_move(&m, b, 1);
    OK(ahead > 1000 && ahead < 1010, "looking ahead a board is worth %f", ahead);
    memset(tall, 0, sizeof tall);
    free(m.seen);
}

/* the slow game that knows every tile against the fast one */
static void check_slide(void)
{
    for (int n = 0; n < 200000; n++) {
        uint8_t cells[16], out[16];
        u64 b = 0, after[4];
        int reward[4];
        for (int k = 0; k < 16; k++) {
            u64 z = next_random64(&seed);
            cells[k] = z % 3 ? z >> 8 & 7 : (z >> 8) % 15; /* no two 32768, which make a 65536 */
            b |= (u64)cells[k] << 4 * k;
        }
        all_moves(b, after, reward);
        for (int d = 0; d < 4; d++) {
            int points = play_move(cells, d, out);
            u64 mine = 0;
            for (int k = 0; k < 16; k++)
                mine |= (u64)out[k] << 4 * k;
            OK(points == reward[d] && (points < 0 || mine == after[d]), "move %d of %016llx", d, (long long)b);
        }
    }
    uint8_t two[16] = {15, 15}, out[16];
    OK(play_move(two, LEFT, out) == 65536 && out[0] == 16 && !out[1], "two 32768 make a 65536");
    two[1] = 16, two[0] = 16;
    OK(play_move(two, RIGHT, out) == 131072 && out[3] == 17, "and two 65536 a 131072");
}

/* A 65536 stays where it is, unless nothing else can move. */
static void check_wall(void)
{
    mind_t m = new_mind();
    bool by_table;
    uint8_t one[16] = {16, [5] = 1}, two[16] = {16, 16}, out[16];
    int d = decide(&m, one, &by_table);
    OK(d == UP || d == LEFT, "moves the 65536: %d", d);
    one[5] = 0, one[1] = 1;
    d = decide(&m, one, &by_table);
    OK(d == RIGHT || d == DOWN, "can't move at all: %d", d);
    OK(play_move(two, decide(&m, two, &by_table), out) == 131072, "doesn't join two 65536");

    /* a new 32768 beside a 65536 can't join it, so a move that only does that isn't possible */
    uint8_t beside[16] = {16, 15, 14, 13, [4] = 12, 11, 10, 9, [8] = 8, 7, 6, 5, [12] = 4, 3, 2, 1};
    OK(decide(&m, beside, &by_table) == -1, "a full board of different tiles has a move");
    uint8_t join[16] = {16, 15, [4] = 1, 1};
    d = decide(&m, join, &by_table);
    OK(d == LEFT || d == RIGHT, "doesn't join the two 2s: %d", d);

    for (int g = 0, moved = 0; g < 300; g++) { /* whole games behind a wall, with any network */
        uint8_t b[16] = {[3] = 16};
        for (int n = 0; n < 2000; n++) {
            bool could_stay = false;
            new_tile(b, &seed);
            for (int k = 0; k < 4; k++)
                could_stay |= play_move(b, k, out) >= 0 && out[3] == 16;
            d = decide(&m, b, &by_table);
            if (d < 0)
                break;
            OK(play_move(b, d, out) >= 0, "a move that isn't possible");
            if (out[3] != 16) {
                OK(!could_stay, "moves the 65536 when it didn't have to");
                moved++;
                break;
            }
            memcpy(b, out, 16);
        }
        OK(g < 299 || moved > 0, "never had to move it");
    }
    free(m.seen);
}

/* is one tile T beside another? */
static bool touch(u64 b, int T)
{
    for (int k = 0; k < 16; k++)
        if (cell_of(b, k) == T && ((k % 4 < 3 && cell_of(b, k + 1) == T) || (k < 12 && cell_of(b, k + 4) == T)))
            return true;
    return false;
}
/* Following the tables must work as often as they promise, in every turn of the board. It has worked when there are two T
 * side by side. If the second one was made somewhere else, one more tile may come first. */
static void check_promise(const char *what, u64 start, int T, int shape, wall_t wall)
{
    enum { GAMES = 40000 };
    u64 none = 0;
    float promised = chance(start, T, shape, &none);
    int worked = 0, wanted = shape == FIVE ? 7 : IN_PLACE(shape) + 1; /* tiles of T or larger, with both T there */
    for (int g = 0; g < GAMES; g++) {
        u64 b = turned(start, g % 8), after[4];
        int reward[4], move, top = max_tile(b);
        wall_t here = wall;
        if (wall.cell >= 0)
            here.cell = __builtin_ctzll(turned(15ULL << 4 * wall.cell, g % 8)) / 4;
        for (;;) {
            b = spawn_fast(b, &seed);
            all_moves(b, after, reward);
            float p = 0;
            move = -1;
            table_move(b, after, reward, here, &move, &p);
            if (move < 0 || p <= 0) /* the tables know no way: the network takes over */
                break;
            b = after[move];
            OK(max_tile(b) == top, "%s: moves the largest tile", what);
            OK(here.cell < 0 || cell_of(b, here.cell) == here.label, "%s: moves the 65536", what);
            if (__builtin_popcountll(at_least(b, T)) >= wanted) { /* one more if a move made two */
                bool can = touch(b, T);
                if (!can) {
                    all_moves(spawn_fast(b, &seed), after, reward);
                    for (int d = 0; d < 4; d++)
                        can |= allowed(after[d], reward[d], here) && touch(after[d], T);
                }
                worked += can;
                break;
            }
        }
    }
    float share = (float)worked / GAMES;
    printf("%s: promised %.1f%%, worked %.1f%%\n", what, 100 * promised, 100 * share);
    float margin = 4 * sqrtf(promised * (1 - promised) / GAMES) + 0.002f;
    OK(promised > 0.05 && fabsf(share - promised) < margin, "that's not what it promised");
}

static void check_table_moves(void)
{
    lowest[FIVE] = highest[FIVE] = lowest[SIX] = 4, highest[SIX] = lowest[SEVEN] = highest[SEVEN] = 5;
    OK(make_room(0.03), "no room for the small tables");
    hopeless = 0;
    build_tables(4, false);
    check_promise("six in place, making a 32", BOARD(32768, 16384, 8192, 4096, 2048, 32, 2), 5, SIX, NO_WALL);
    check_promise("six in another order", BOARD(8192, 16384, 2048, 4096, 32768, 32, 2), 5, SIX, NO_WALL);
    check_promise("five in place, making a 16 twice", BOARD(32768, 16384, 8192, 4096, 32, 0, 2), 4, FIVE, NO_WALL);
    /* a 65536 in the corner, written as a 1024, which is nowhere else and can't be made here */
    check_promise("seven in place with a 65536, making a 32", walled(BOARD(0, 32768, 16384, 8192, 4096, 2048, 32, 0, 0, 2), 0, 10), 5, SEVEN, (wall_t){0, 10});
    check_promise("six in place with a 65536", walled(BOARD(0, 32768, 16384, 8192, 4096, 32, 0, 0, 0, 2), 0, 10), 5, SIX, (wall_t){0, 10});

    /* boards that the tables have nothing to say about */
    const struct {
        const char *what;
        u64 b;
    } no[] = {
        {"two alike", BOARD(32768, 16384, 8192, 4096, 4096, 32)},
        {"a larger tile elsewhere", BOARD(32768, 16384, 8192, 4096, 2048, 32, 0, 0, 0, 64)},
        {"the smallest in the corner", BOARD(32, 16384, 8192, 4096, 2048, 32768, 2, 4)},
        {"the smallest in the first row", BOARD(8192, 16384, 32, 4096, 2048, 32768, 2)},
        {"nothing in place", BOARD(2, 4, 2, 0, 8)},
    };
    for (size_t i = 0; i < sizeof no / sizeof *no; i++) {
        u64 after[4];
        int reward[4], move = -1;
        all_moves(no[i].b, after, reward);
        OK(!table_move(no[i].b, after, reward, NO_WALL, &move, NULL) && move < 0, "%s: not for the tables", no[i].what);
    }
    /* a 65536 that isn't among the tiles in place takes a cell that the tables count as free */
    u64 b = walled(BOARD(32768, 16384, 8192, 4096, 2048, 32, 0, 0, 0, 2), 15, 10), after[4];
    int reward[4], move = -1;
    all_moves(b, after, reward);
    OK(!table_move(b, after, reward, (wall_t){15, 10}, &move, NULL) && move < 0, "a 65536 outside: not for the tables");
}

/* The board as the network for a road sees it (chain.h), against the board itself: the same moves must lead to the same. */
static void check_road(void)
{
    int longer = 0, merged = 0, apart = 0;
    build_chain_rows();
    for (int goal = 15; goal <= 16; goal++) {
        const road_t *R = build_road(goal, false);
        for (int n = 0; n < 300000; n++) {
            uint8_t cells[16] = {0}, out[16];
            u64 b, x, after[4];
            bool pair, still;
            int length = 1 + next_random64(&seed) % (goal - 1 - SMALLEST);
            /* a chain anywhere, sometimes with its last tile twice, and smaller ones around it */
            for (int i = 0; i < length + (length == longest(R) && n % 3 == 0); i++) {
                int k;
                while (cells[k = next_random64(&seed) % 16])
                    ;
                cells[k] = goal - 1 - (i < length ? i : length - 1);
            }
            for (int k = 0; k < 16; k++) {
                u64 z = next_random64(&seed);
                if (!cells[k] && z % 4)
                    cells[k] = (z >> 8) % (wanted(R, length) + (length == longest(R)));
            }
            OK(chain_of(R, cells, &b, &pair) == length, "a chain of %d in %016llx", length, (long long)b);
            chain_moves(R, b, length, after);
            for (int d = 0; d < 4; d++) {
                float left;
                int points = play_move(cells, d, out), last = goal - length, now;
                OK((points >= 0) == (after[d] != b), "move %d of %016llx", d, (long long)b);
                if (points < 0)
                    continue;
                now = settle(R, b, &after[d], length, &left);
                int twice = 0, before = 0, more = 0;
                for (int k = 0; k < 16; k++)
                    twice += out[k] == last, before += cells[k] == last + 1, more += out[k] == last + 1;
                if (pair && twice > 1 && more > before) /* four 32 made two new ones: too rare to look for */
                    continue;
                if (pair && twice < 2) { /* a new one can come up in the same move */
                    OK(now == DONE, "move %d of %016llx merges the last two", d, (long long)b);
                    merged++;
                    continue;
                }
                OK(chain_of(R, out, &x, &still) == now && x == after[d], "move %d of %016llx is %016llx with %d in place, not %016llx", d, (long long)b, (long long)after[d], now, (long long)x);
                longer += now > length;
                apart += left < 1;
            }
        }
    }
    OK(longer > 1000 && merged > 1000 && apart > 1000 && apart < longer + merged, "%d longer, %d merged, %d apart", longer, merged, apart);
}

int main(void)
{
    build_rows();
    build_sets(STAGES, NSTAGES); /* a network that knows nothing */
    check_halving();
    check_slide();
    check_wall();
    check_table_moves();
    check_road();
    printf("all good\n");
    return 0;
}
