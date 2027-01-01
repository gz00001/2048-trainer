/*
 * How the network plays 2048 as well as it can: looking ahead, with the endgame tables, and with a 65536 as a wall.
 * bot.c plays with it, and train.c tests the networks that it saves.
 */
#ifndef PLAY_H
#define PLAY_H

#include "ends.h"
#include "net.h"

static int look = 1, road_look = 1; /* how many tiles it looks ahead, and on the road to a 16384 or more */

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
static int largest(const uint8_t *b)
{
    int top = 0;
    for (int k = 0; k < 16; k++)
        top = b[k] > top ? b[k] : top;
    return top;
}
/* A new tile in the trainer's test games: an empty cell, each as likely, and a 4 one time in ten */
static void new_test_tile(uint8_t *b, u32 *s)
{
    int empty[16], n = 0;
    for (int k = 0; k < 16; k++)
        if (!b[k])
            empty[n++] = k;
    int k = next_random(s) / 4294967296.0 * n;
    b[empty[k]] = next_random(s) < FOURS ? 2 : 1;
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

/* halved_fast() with a wall, which is a 65536 */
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

#define SEEN 16 /* bits: how many positions a search remembers */
#define WON 1e9f /* a second 65536 beside the first */
typedef struct {
    u64 board; /* mixed with how far it looked from there */
    float value, likely;
} seen_t;
typedef struct { /* what one game's moves are worked out with */
    seen_t *seen;
    wall_t wall;
    chain_seen_t *road_seen;
} mind_t;

/* what is remembered of a board */
static inline seen_t *seen_slot(mind_t *m, u64 *b, int look)
{
    *b = (*b ^ (u64)(look + 1) * 0xD6E8FEB86659FD93ULL) * 0x9E3779B97F4A7C15ULL;
    return &m->seen[*b >> (64 - SEEN)];
}
static float after_move(mind_t *m, u64 b, int look, float likely);

/* What the best move from here brings, its reward included; 0 if there is none. Looks `look` tiles ahead, but no further
 * from a board that is as unlikely as `unlikely` (chain.h): `likely` is the chance of the tiles on the way here. */
static float best_move(mind_t *m, u64 b, int look, float likely, int *move)
{
    u64 after[4], small[4], key = b;
    int reward[4], small_reward[4], best = -1;
    float top = 0;
    seen_t *s = NULL;
    if (!look) {
        s = seen_slot(m, &key, 0);
        if (!move && s->board == key)
            return s->value;
    }
    all_moves(b, after, reward);
    all_moves(halved(b, m->wall), small, small_reward); /* the same moves, with rewards that fit the network's values */
    u32 ix[4][LOOKUPS];
    for (int d = 0; d < 4 && !look; d++)
        if (allowed(after[d], reward[d], m->wall)) {
            look_up(halved(after[d], m->wall), ix[d]);
            fetch(ix[d]);
        }
    for (int d = 0; d < 4; d++) {
        int fresh;
        if (!allowed(after[d], reward[d], m->wall))
            continue;
        float v = m->wall.cell >= 0 && reward[d] >= 65536 ? WON : small_reward[d] + (look ? after_move(m, after[d], look, likely) : value(ix[d], &fresh));
        if (best < 0 || v > top)
            top = v, best = d;
    }
    if (move)
        *move = best;
    if (s)
        *s = (seen_t){key, top, 1};
    return top;
}
/* the average over every tile that can come */
static float after_move(mind_t *m, u64 b, int look, float likely)
{
    u64 key = b;
    seen_t *s = seen_slot(m, &key, look);
    if (s->board == key && s->likely >= likely)
        return s->value;
    const u64 empty = empty_cells(b);
    const float part = likely / __builtin_popcountll(empty), two = 0.9f * part, four = 0.1f * part;
    float twos = 0, fours = 0;
    for (u64 e = empty; e; e &= e - 1) {
        u64 cell = e & -e;
        twos += best_move(m, b | cell, two <= unlikely ? 0 : look - 1, two, NULL);
        fours += best_move(m, b | cell << 1, four <= unlikely ? 0 : look - 1, four, NULL);
    }
    float v = (0.9f * twos + 0.1f * fours) / __builtin_popcountll(empty);
    *s = (seen_t){key, v, likely};
    return v;
}

/* ---- the tables' move ---- */

/* The best move by the tables: to a board with the five, six or seven largest tiles in place in one of its turns, all
 * different, the wall among them if there is one, and the smallest in the last of these cells. Or away from one, if the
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
    u32 seen = 0;
    if (at_wall >= p->last || cell_of(x, p->last) != (p->shape == FIVE ? p->T + 1 : p->T))
        return false;
    for (int i = 0; i <= p->last; i++)
        seen |= 1u << (i == at_wall ? 16 : cell_of(x, i));
    return seen == p->big;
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

/* ---- the move on the road to one big tile (chain.h) ---- */

static int road_move(mind_t *m, const uint8_t *cells, float *its_chance)
{
    int length, move;
    uint8_t seen[16];
    u64 b;
    memcpy(seen, cells, 16);
    const road_t *R = road_of(seen, &b, &length);
    if (!R)
        return -1;
    *its_chance = chain_best(R, m->road_seen, b, length, road_look, 1, &move);
    return move;
}

/* the move for a board, or -1 */
static int choose(mind_t *m, u64 b, const u64 after[4], const int reward[4], bool *by_table)
{
    int move;
    *by_table = table_move(b, after, reward, m->wall, &move, NULL);
    if (!*by_table)
        best_move(m, b, look, 1, &move);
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
/* for when the network has learned since */
static inline void forget_positions(mind_t *m)
{
    memset(m->seen, 0, sizeof *m->seen << SEEN);
    memset(m->road_seen, 0, sizeof *m->road_seen << CHAIN_SEEN);
}
static inline void forget_mind(mind_t *m)
{
    free(m->seen);
    free(m->road_seen);
}

#endif
