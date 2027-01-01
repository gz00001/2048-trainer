/*
 * Checks how bot.c chooses its moves.
 *   gcc -O2 -mcpu=native -fno-strict-aliasing -o check_bot check_bot.c -lpthread -lm && ./check_bot [PART]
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

static void check_halving(void)
{
    OK(halved(BOARD(8192, 4096, 2, 0, 2), NO_WALL) == BOARD(8192, 4096, 2, 0, 2), "an 8192 stays");
    OK(halved(BOARD(16384, 8192, 2048, 4), NO_WALL) == BOARD(8192, 4096, 2048, 4), "above the gap");
    OK(halved(BOARD(32768, 16384, 2048, 4), NO_WALL) == BOARD(8192, 4096, 2048, 4), "twice");
    OK(halved(BOARD(32768, 16384, 8192, 4096, 2048, 512), NO_WALL) == BOARD(8192, 4096, 2048, 1024, 512, 256), "gap after gap");
    OK(halved(BOARD(16384, 8192, 8192, 4096, 2048), NO_WALL) == BOARD(8192, 4096, 4096, 2048, 1024), "a pair stays a pair");
    for (int n = 0; n < 200000; n++) { /* the same moves are possible, and they do the same to the halved board */
        u64 b = 0, after[4], small[4];
        int reward[4], small_reward[4];
        for (int k = 0; k < 16; k++) {
            u64 z = next_random64(&seed);
            b |= (z % 3 ? z >> 8 & 7 : (z >> 8) % 16) << 4 * k;
        }
        u64 h = halved(b, NO_WALL);
        all_moves(b, after, reward);
        all_moves(h, small, small_reward);
        for (int d = 0; d < 4; d++) {
            OK((reward[d] < 0) == (small_reward[d] < 0), "move %d of %016llx", d, (long long)b);
            OK(empty_cells(after[d]) == empty_cells(small[d]), "move %d of %016llx, halved %016llx", d, (long long)b, (long long)h);
        }
    }
    /* a 65536 is halved too, whatever its label */
    OK(halved(walled(BOARD(0, 32768, 2048, 4), 0, 3), (wall_t){0, 3}) == BOARD(8192, 4096, 2048, 4), "a 65536");
    OK(halved(walled(BOARD(0, 32768, 16384, 8192, 512, 2), 0, 14), (wall_t){0, 14}) == BOARD(8192, 4096, 2048, 1024, 512, 2), "a 65536 and its row");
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

/* Looking ahead as anyone would write it down, with nothing remembered, and no further than from a board that is as
 * unlikely as `unlikely`. Every weight that it meets for the first time gets a value. `worth` is for each move, -1 if it
 * can't be made. */
static float plain_move(u64 b, wall_t wall, int ahead, double likely, float worth[4])
{
    u64 after[4], small[4];
    int reward[4], small_reward[4];
    float top = 0, some[4];
    all_moves(b, after, reward);
    all_moves(halved(b, wall), small, small_reward);
    for (int d = 0; d < 4; d++) {
        double v = 0;
        int n = 0;
        worth[d] = -1;
        if (!allowed(after[d], reward[d], wall))
            continue;
        for (int k = 0; k < 16; k++)
            n += !cell_of(after[d], k);
        if (ahead)
            for (int k = 0; k < 16; k++)
                for (int tile = 1; tile <= 2 && !cell_of(after[d], k); tile++) {
                    const double part = (tile == 1 ? 0.9 : 0.1) / n;
                    v += part * plain_move(after[d] | (u64)tile << 4 * k, wall, likely * part <= unlikely ? 0 : ahead - 1, likely * part, some);
                }
        else {
            u32 ix[LOOKUPS];
            look_up(halved(after[d], wall), ix);
            for (int i = 0; i < LOOKUPS; i++) {
                if (!cells[ix[i]].w)
                    cells[ix[i]].w = 1 + (next_random64(&seed) >> 32) / 4294967296.0f;
                v += cells[ix[i]].w;
            }
        }
        worth[d] = small_reward[d] + v;
        top = fmaxf(top, worth[d]);
    }
    return top;
}
static void check_looking_ahead(void)
{
    float least = 1e9f, most = 0;
    mind_t m = new_mind();
    for (int n = 0; n < 120; n++) {
        const wall_t wall = n % 3 ? NO_WALL : (wall_t){next_random64(&seed) % 16, 14};
        u64 b = 0;
        for (int k = 0; k < 16; k++) { /* small tiles, and about four empty cells */
            const u64 z = next_random64(&seed);
            b |= (z & 3 ? 1 + (z >> 8) % 3 : 0) << 4 * k;
        }
        if (wall.cell >= 0)
            b = walled(b, wall.cell, wall.label);
        for (int ahead = 0; ahead <= 2; ahead++)
            for (int part = 0; part < (ahead ? 3 : 1); part++) {
                int move;
                float worth[4];
                unlikely = part == 2 ? 0.05f : part ? 0.02f : 0;
                forget_positions(&m);
                m.wall = wall;
                const float want = plain_move(b, wall, ahead, 1, worth), got = best_move(&m, b, ahead, 1, &move);
                OK(fabsf(got - want) < 2e-3, "board %016llx, %d ahead, unlikely is %.2f: worth %f, not %f", (long long)b, ahead, unlikely, got, want);
                OK(move < 0 ? want == 0 : fabsf(worth[move] - want) < 2e-3, "board %016llx, %d ahead: move %d isn't the best one", (long long)b, ahead, move);
                if (move >= 0)
                    least = fminf(least, want), most = fmaxf(most, want);
            }
    }
    unlikely = 0;
    OK(most - least > 10, "all boards are worth about the same, so this says little: %f to %f", least, most);
    forget_mind(&m);
    forget_all();
}

/* how far ahead it is told to look */
static bool told(int argc, char **argv) { return options(argc, argv, false); }
#define TOLD(...) told(sizeof((char *[]){__VA_ARGS__}) / sizeof(char *), (char *[]){__VA_ARGS__})
static void check_options(void)
{
    OK(TOLD("--games", "1", "--look", "5", "--road-look", "6", "--unlikely", "0.002"), "5 and 6 tiles ahead, as long as they are likely");
    OK(look == 5 && road_look == 6 && unlikely == 0.002f, "looks %d and %d ahead, unlikely is %f", look, road_look, unlikely);
    OK(TOLD("--games", "1", "--poor", "0.3") && poor == 0.3f, "only follows moves with %f of the best one's odds", poor);
    OK(TOLD("--games", "1", "--look", "2") && look == 2 && unlikely == 0 && poor == 0, "without --unlikely and --poor it looks everywhere");
    OK(!TOLD("--games", "1", "--look", "5") && !TOLD("--games", "1", "--road-look", "5"), "5 tiles ahead everywhere would take forever");
    OK(!TOLD("--games", "1", "--unlikely", "1") && !TOLD("--games", "1", "--unlikely", "-1"), "that isn't a chance");
    OK(!TOLD("--games", "1", "--poor", "1.1") && !TOLD("--games", "1", "--poor", "-1"), "that isn't a part");
    options(0, NULL, false);
}

/* The board as the network for a road sees it (chain.h), against the board itself: the same moves must lead to the same. */
static void check_road(void)
{
    int longer = 0, merged = 0, apart = 0;
    for (int goal = 15; goal <= 16; goal++) {
        const road_t *R = build_road(goal, 4, false);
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

int main(int argc, char **argv)
{
    int parts = 0;
    build_rows();
    build_sets(STAGES, NSTAGES); /* a network that knows nothing */
    build_chain_rows();
#define PART(name) (argc < 2 || !strcmp(argv[1], #name) ? check_##name(), parts++ : 0)
    PART(halving);
    PART(slide);
    PART(wall);
    PART(table_moves);
    PART(road);
    PART(options);
    PART(looking_ahead);
    OK(parts, "there is no part called %s", argv[1]);
    printf("all good\n");
    return 0;
}
