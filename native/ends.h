/*
 * What the endgame tables say about a board of chain.h: the exact chance to get to the goal, once six tiles of the
 * chain are in place, or five.
 */
#ifndef ENDS_H
#define ENDS_H

#include "chain.h"
#include "endgame.h"

static inline u64 turned(u64 b, int turn)
{
    if (turn & 4)
        b = transpose(b);
    if (turn & 1)
        b = flip(b);
    return turn & 2 ? mirror(b) : b;
}

/* a known_t */
static float by_table(const road_t *R, u64 b, int length)
{
    const int shape = length - 5, T = R->goal - 6;
    float best = -1;
    u64 none = 0;
    if (length < 5 || length > 6 || T < lowest[shape] || T > highest[shape] || !atomic_load_explicit(&complete, memory_order_acquire))
        return -1;
    for (int turn = 0; turn < 8; turn++) {
        const u64 x = turned(b, turn);
        /* the smallest one where another can get to it, as in bot.c */
        if (at_least(x, last_code(length)) != (FIXED[shape] & 0x8888888888888888ULL) || cells_with(x, last_code(length)) < 1ULL << 4 * (shape == FIVE ? 4 : 2))
            continue;
        best = fmaxf(best, chance(x, T, shape, &none));
    }
    return best;
}

#endif
