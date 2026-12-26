/*
 * Reads boards of 16 hex digits and prints what each of the four moves makes of them, with its reward (-1: not possible).
 * test/official.test.ts compares that with the original game.
 */
#include "engine.h"

int main(void)
{
    u64 b, after[4];
    int reward[4];
    (void)build_sets; /* only the network needs those */
    build_rows();
    while (scanf("%lx", &b) == 1) {
        all_moves(b, after, reward);
        for (int d = 0; d < 4; d++)
            printf("%016lx %d%c", after[d], reward[d], d == 3 ? '\n' : ' ');
    }
    return 0;
}
