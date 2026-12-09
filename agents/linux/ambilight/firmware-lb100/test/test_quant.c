// Duty quantisation: dither average, flicker floor, static output where dithering is off.
#include <math.h>
#include <string.h>
#include "check.h"
#include "quant.h"

int main(void)
{
    quant_cfg_t qc;
    quant_cfg_defaults(&qc);
    quant_t q;
    uint16_t d0[CH_N] = {40, 40, 40, 100, 100};
    uint32_t out[CH_N];

    // 1. Average of the dithered output equals the fractional target.
    const float fr[] = {0.25f, 0.4f, 0.5f, 0.6f, 0.75f, 0.3f, 0.7f};
    for (unsigned k = 0; k < sizeof(fr) / sizeof(fr[0]); ++k) {
        quant_init(&q, &qc);
        float cnt[CH_N] = {45.0f + fr[k], 41.0f + fr[k], 0, 120.0f + fr[k], 0};
        double sum[CH_N] = {0};
        int run = 0, longest = 0;
        uint32_t prev = 0;
        for (int t = 0; t < 2560; ++t) {
            quant_step(&q, cnt, d0, 26000, out);
            for (int c = 0; c < CH_N; ++c) sum[c] += out[c];
            run = out[0] == prev ? run + 1 : 1;
            if (run > longest) longest = run;
            prev = out[0];
        }
        CHECK(fabs(sum[0] / 2560.0 - (45.0 + (double)fr[k])) < 0.01, "avg %f vs %f", sum[0] / 2560.0, 45.0 + (double)fr[k]);
        CHECK(fabs(sum[3] / 2560.0 - (120.0 + (double)fr[k])) < 0.01, "avg cw");
        CHECK(sum[2] == 0.0 && sum[4] == 0.0, "off channels stay 0");
        // floor 64/256: never more than 4 equal outputs in a row on a dithering channel.
        CHECK(longest <= 4, "longest run %d at fraction %f", longest, (double)fr[k]);
    }
    // 2. Fractions within the floor round (no slow toggling).
    quant_init(&q, &qc);
    {
        float cnt[CH_N] = {50.05f, 50.97f, 0, 0, 0};
        uint32_t first[2] = {0, 0};
        for (int t = 0; t < 1000; ++t) {
            quant_step(&q, cnt, d0, 26000, out);
            if (t == 0) { first[0] = out[0]; first[1] = out[1]; }
            CHECK(out[0] == first[0] && out[1] == first[1], "near-whole fraction toggles");
        }
        CHECK(first[0] == 50 && first[1] == 51, "rounded to nearest: %u %u", first[0], first[1]);
    }
    // 3. Above dither_max: plain rounding, static.
    quant_init(&q, &qc);
    {
        float cnt[CH_N] = {40.0f + 600.5f, 0, 0, 0, 0};
        bool more = true;
        for (int t = 0; t < 10; ++t) {
            more = quant_step(&q, cnt, d0, 26000, out);
            CHECK(out[0] == 641, "static %u", out[0]);
        }
        CHECK(!more, "no re-render needed when static");
    }
    // 4. A lit channel is never below its threshold; full scale is clamped to the period.
    quant_init(&q, &qc);
    {
        float cnt[CH_N] = {40.1f, 0.3f, 30000.0f, 0, 0};
        uint16_t z[CH_N] = {40, 0, 0, 0, 0};
        for (int t = 0; t < 100; ++t) {
            quant_step(&q, cnt, z, 26000, out);
            CHECK(out[0] >= 40 && out[1] >= 1 && out[2] == 26000, "bounds %u %u %u", out[0], out[1], out[2]);
        }
    }
    // 5. Dither off: rounding.
    qc.dither = 0;
    quant_init(&q, &qc);
    {
        float cnt[CH_N] = {45.4f, 45.6f, 0, 0, 0};
        quant_step(&q, cnt, d0, 26000, out);
        CHECK(out[0] == 45 && out[1] == 46, "round %u %u", out[0], out[1]);
    }
    DONE();
}
