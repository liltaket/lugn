// Host test for core/thermal.h: the over-temperature guard.
#include <stdio.h>

#include "thermal.h"

static int fails = 0;
#define CHECK(c)                                                    \
    do {                                                            \
        if (!(c)) {                                                 \
            printf("%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #c); \
            fails++;                                                \
        }                                                           \
    } while (0)

int main(void)
{
    th_t t;
    th_init(&t);

    // Normal temperatures never act.
    for (int c = 300; c < TH_DERATE_C10; c += 50) CHECK(!th_feed(&t, c));
    CHECK(t.state == TH_OK && t.trips == 0 && th_scale_pm(t.state) == 1000);

    // One hot read is not enough; two in a row derate.
    CHECK(!th_feed(&t, 1005));
    CHECK(t.state == TH_OK);
    CHECK(!th_feed(&t, 900));   // the run is broken
    CHECK(!th_feed(&t, 1005));
    CHECK(th_feed(&t, 1010));
    CHECK(t.state == TH_DERATE && t.trips == 1 && th_scale_pm(t.state) == TH_DERATE_PM);

    // In the hysteresis band (85..100 degC) it stays derated.
    for (int i = 0; i < 5; ++i) CHECK(!th_feed(&t, 900));
    CHECK(t.state == TH_DERATE);

    // Hotter: cut after two reads.
    CHECK(!th_feed(&t, 1120));
    CHECK(th_feed(&t, 1130));
    CHECK(t.state == TH_CUT && t.trips == 2 && th_scale_pm(t.state) == 0);
    CHECK(t.max_c10 == 1130);

    // A cut stays cut through the band and below the derate line; clears under 85 degC.
    CHECK(!th_feed(&t, 950));
    CHECK(!th_feed(&t, 860));
    CHECK(t.state == TH_CUT);
    CHECK(!th_feed(&t, 840));
    CHECK(th_feed(&t, 830));
    CHECK(t.state == TH_OK && th_scale_pm(t.state) == 1000);

    // Sensor faults are ignored: they neither trip nor clear, nor count toward a run.
    th_init(&t);
    CHECK(!th_feed(&t, 1200));
    CHECK(!th_feed(&t, 4000));
    CHECK(!th_feed(&t, -1000));
    CHECK(t.state == TH_OK && t.invalid == 2);
    CHECK(th_feed(&t, 1200));   // the run of valid hot reads continues
    CHECK(t.state == TH_CUT);

    // Straight to cut from OK when the first reads are already above the cut line.
    th_init(&t);
    CHECK(!th_feed(&t, 1150));
    CHECK(th_feed(&t, 1150));
    CHECK(t.state == TH_CUT && t.trips == 1);

    printf("%s fails=%d\n", __FILE__, fails);
    return fails != 0;
}
