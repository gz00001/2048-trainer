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

static void check_halving(void)
{
    OK(halved(BOARD(8192, 4096, 2, 0, 2)) == BOARD(8192, 4096, 2, 0, 2), "an 8192 stays");
    OK(halved(BOARD(16384, 8192, 2048, 4)) == BOARD(8192, 4096, 2048, 4), "above the gap");
    OK(halved(BOARD(32768, 16384, 2048, 4)) == BOARD(8192, 4096, 2048, 4), "twice");
    OK(halved(BOARD(32768, 16384, 8192, 4096, 2048, 512)) == BOARD(8192, 4096, 2048, 1024, 512, 256), "gap after gap");
    OK(halved(BOARD(16384, 8192, 8192, 4096, 2048)) == BOARD(8192, 4096, 4096, 2048, 1024), "a pair stays a pair");
    for (int n = 0; n < 200000; n++) { /* the same moves are possible, and they do the same to the halved board */
        u64 b = 0, after[4], small[4];
        int reward[4], small_reward[4];
        for (int k = 0; k < 16; k++) {
            u64 z = next_random64(&seed);
            b |= (z % 3 ? z >> 8 & 7 : (z >> 8) % 16) << 4 * k;
        }
        u64 h = halved(b);
        all_moves(b, after, reward);
        all_moves(h, small, small_reward);
        for (int d = 0; d < 4; d++) {
            OK((reward[d] < 0) == (small_reward[d] < 0), "move %d of %016llx", d, (long long)b);
            OK(empty_cells(after[d]) == empty_cells(small[d]), "move %d of %016llx, halved %016llx", d, (long long)b, (long long)h);
        }
    }
}

/* Following the tables must work as often as they promise, in every turn of the board. It has worked when seven tiles are
 * T or larger: the six in place and a new one, or the five and two new ones. */
static void check_promise(const char *what, u64 start, int T, int shape)
{
    enum { GAMES = 40000 };
    u64 none = 0;
    float promised = chance(start, T, shape, &none);
    int worked = 0;
    for (int g = 0; g < GAMES; g++) {
        u64 b = turned(start, g % 8), after[4];
        int reward[4], move, top = max_tile(b);
        for (;;) {
            b = spawn_fast(b, &seed);
            all_moves(b, after, reward);
            move = -1;
            table_move(b, after, reward, &move);
            if (move < 0)
                break;
            b = after[move];
            OK(max_tile(b) == top, "%s: moves the largest tile", what);
            if (__builtin_popcountll(at_least(b, T)) == 7) {
                worked++;
                break;
            }
        }
    }
    float share = (float)worked / GAMES;
    printf("%s: promised %.1f%%, worked %.1f%%\n", what, 100 * promised, 100 * share);
    OK(promised > 0.05 && promised < 0.999 && fabsf(share - promised) < 4 * sqrtf(promised * (1 - promised) / GAMES) + 0.001f, "that's not what it promised");
}

static void check_table_moves(void)
{
    lowest[FIVE] = highest[FIVE] = lowest[SIX] = 4, highest[SIX] = 5;
    OK(make_room(0.03), "no room for the small tables");
    build_tables(4, false);
    check_promise("six in place, making a 32", BOARD(32768, 16384, 8192, 4096, 2048, 32, 2), 5, SIX);
    check_promise("six in another order", BOARD(8192, 16384, 32, 4096, 2048, 32768, 2), 5, SIX);
    check_promise("five in place, making a 16 twice", BOARD(32768, 16384, 8192, 4096, 32, 0, 2), 4, FIVE);

    /* boards that the tables have nothing to say about */
    const struct {
        const char *what;
        u64 b;
    } no[] = {
        {"two alike", BOARD(32768, 16384, 8192, 4096, 4096, 32)},
        {"a larger tile elsewhere", BOARD(32768, 16384, 8192, 4096, 2048, 32, 0, 0, 0, 64)},
        {"the smallest in the corner", BOARD(32, 16384, 8192, 4096, 2048, 32768)},
        {"nothing in place", BOARD(2, 4, 2, 0, 8)},
    };
    for (size_t i = 0; i < sizeof no / sizeof *no; i++) {
        u64 after[4];
        int reward[4], move = -1;
        all_moves(no[i].b, after, reward);
        OK(!table_move(no[i].b, after, reward, &move) && move < 0, "%s: not for the tables", no[i].what);
    }
}

int main(void)
{
    build_rows();
    check_halving();
    check_table_moves();
    printf("all good\n");
    return 0;
}
