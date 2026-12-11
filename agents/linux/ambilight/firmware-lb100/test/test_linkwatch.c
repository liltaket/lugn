// Host test for core/linkwatch.h: the weak-link watchdog.
#include "check.h"
#include "linkwatch.h"

// Feeds `n` samples of `rssi`, 5 s apart from *t; returns the first non-NONE action (or NONE).
static lw_action_t run(lw_t *w, int rssi, int n, uint32_t *t, int *restarts, int *reboots)
{
    lw_action_t first = LW_NONE;
    for (int i = 0; i < n; ++i) {
        *t += 5;
        lw_action_t a = lw_feed(w, rssi, *t);
        if (a == LW_RESTART) ++*restarts;
        if (a == LW_REBOOT) ++*reboots;
        if (a != LW_NONE && first == LW_NONE) first = a;
    }
    return first;
}

int main(void)
{
    lw_t w;
    uint32_t t = 0;
    int rs = 0, rb = 0;

    // A steady link, with noise, never acts.
    lw_init(&w);
    for (int i = 0; i < 2000; ++i) {
        t += 5;
        CHECK(lw_feed(&w, -42 + (i % 7) - 3, t) == LW_NONE, "noise acted at %u", t);
    }
    CHECK(lw_drop_db(&w) < LW_RECOVER_DB, "drop %d", lw_drop_db(&w));

    // Unknown (0) is ignored, also for a long time.
    for (int i = 0; i < 500; ++i) CHECK(lw_feed(&w, 0, t += 5) == LW_NONE, "unknown acted");

    // 2026-12-11: -42 for days, then -65. Restart once after LW_RESTART_S, reboot only after
    // LW_REBOOT_S from the start, and each once.
    lw_init(&w);
    t = 4000;                                  // past LW_MIN_UP_S
    CHECK(run(&w, -42, 200, &t, &rs, &rb) == LW_NONE, "healthy acted");
    uint32_t t_weak = t;
    rs = rb = 0;
    lw_action_t a = run(&w, -65, 20, &t, &rs, &rb);   // 100 s
    CHECK(a == LW_NONE && rs == 0 && rb == 0, "acted too early: %d", a);
    run(&w, -65, 30, &t, &rs, &rb);                   // 250 s (the smoothing takes ~20 s to cross)
    CHECK(rs == 1 && rb == 0, "restart expected once: rs=%d rb=%d", rs, rb);
    CHECK(t - t_weak >= LW_RESTART_S, "restart before the limit");
    run(&w, -65, 40, &t, &rs, &rb);                   // 450 s
    CHECK(rs == 1 && rb == 0, "no reboot before %d s: rs=%d rb=%d", LW_REBOOT_S, rs, rb);
    run(&w, -65, 40, &t, &rs, &rb);                   // 650 s
    CHECK(rs == 1 && rb == 1, "reboot once: rs=%d rb=%d", rs, rb);
    run(&w, -65, 400, &t, &rs, &rb);
    CHECK(rs == 1 && rb == 1, "nothing repeats in one weak period: rs=%d rb=%d", rs, rb);

    // A recovery ends the period; the next one starts over with a restart.
    run(&w, -42, 100, &t, &rs, &rb);
    CHECK(w.weak_s == 0 && w.stage == 0, "recovered");
    rs = rb = 0;
    run(&w, -66, 50, &t, &rs, &rb);
    CHECK(rs == 1 && rb == 0, "second period restarts again: rs=%d rb=%d", rs, rb);

    // A short dip (a door, a hand over the lamp) is smoothed away and never acts.
    lw_init(&w);
    t = 4000;
    run(&w, -42, 200, &t, &rs, &rb);
    rs = rb = 0;
    run(&w, -70, 6, &t, &rs, &rb);             // 30 s
    run(&w, -42, 200, &t, &rs, &rb);
    CHECK(rs == 0 && rb == 0, "a 30 s dip acted: rs=%d rb=%d", rs, rb);

    // A drop that stays between RECOVER and DROP never starts a period (no flapping edge).
    lw_init(&w);
    t = 4000;
    run(&w, -42, 200, &t, &rs, &rb);
    rs = rb = 0;
    run(&w, -42 - (LW_DROP_DB - 3), 400, &t, &rs, &rb);
    CHECK(rs == 0 && rb == 0, "mid drop acted: rs=%d rb=%d", rs, rb);

    // No reboot in the first hour of a boot: the restart still happens, the reboot waits.
    lw_init(&w);
    t = 0;
    rs = rb = 0;
    run(&w, -42, 30, &t, &rs, &rb);
    run(&w, -68, 300, &t, &rs, &rb);           // up to ~1700 s uptime
    CHECK(rs == 1 && rb == 0 && t < LW_MIN_UP_S, "young lamp: rs=%d rb=%d t=%u", rs, rb, t);
    run(&w, -68, 500, &t, &rs, &rb);           // past the first hour
    CHECK(rb == 1, "reboot once it is an hour old: rb=%d", rb);

    // No reference before the warm-up: a lamp that boots into a weak spot never acts.
    lw_init(&w);
    t = 5000;
    rs = rb = 0;
    run(&w, -70, 1000, &t, &rs, &rb);
    CHECK(rs == 0 && rb == 0, "weak from boot acted: rs=%d rb=%d", rs, rb);

    DONE();
}
