// Premium fade curve: shape, immediacy, and continuity when retargeted mid-fade.
#include <math.h>
#include <stdlib.h>
#include "check.h"
#include "fade.h"

static float frand(unsigned *s) { *s = *s * 1103515245u + 12345u; return (float)((*s >> 8) & 0xFFFF) / 65535.0f; }

int main(void)
{
    fade_t f;
    // 1. From rest: smootherstep. Halfway at the middle, flat at both ends, exact end.
    fade_set(&f, 0.0f);
    fade_to(&f, 1000.0f, 1000, FADE_SMOOTHER, 0);
    CHECK(fabsf(fade_value(&f, 500000) - 500.0f) < 0.01f, "mid %f", (double)fade_value(&f, 500000));
    CHECK(fade_value(&f, 10000) < 0.02f, "slow start %f", (double)fade_value(&f, 10000));   // 10*0.01^3*1000
    CHECK(fade_value(&f, 990000) > 999.98f, "slow end");
    CHECK(fade_value(&f, 1000000) == 1000.0f && fade_value(&f, 5000000) == 1000.0f, "end exact");
    CHECK(fabsf(fade_velocity(&f, 0)) < 1e-3f && fabsf(fade_velocity(&f, 999999)) < 0.1f, "zero end velocity");
    CHECK(fabsf(fade_velocity(&f, 500000) - 1875.0f) < 1.0f, "peak velocity %f", (double)fade_velocity(&f, 500000));
    CHECK(!fade_active(&f, 1000000) && fade_active(&f, 999999), "active window");
    // Smoothstep and linear.
    fade_set(&f, 0.0f);
    fade_to(&f, 1.0f, 100, FADE_SMOOTH, 0);
    CHECK(fabsf(fade_value(&f, 25000) - 0.15625f) < 1e-5f, "smoothstep 0.25");
    fade_set(&f, 0.0f);
    fade_to(&f, 1.0f, 100, FADE_LINEAR, 0);
    CHECK(fabsf(fade_value(&f, 25000) - 0.25f) < 1e-6f, "linear 0.25");

    // 2. Immediate: the new value at once, also mid-fade.
    fade_set(&f, 0.0f);
    fade_to(&f, 800.0f, 2000, FADE_SMOOTHER, 0);
    fade_to(&f, 300.0f, 0, FADE_SMOOTHER, 700000);
    CHECK(fade_value(&f, 700000) == 300.0f && !fade_active(&f, 700000), "immediate");

    // 3. Monotone from rest for every curve (no wobble).
    for (int c = 0; c < FADE_CURVE_COUNT; ++c) {
        fade_set(&f, 100.0f);
        fade_to(&f, 20.0f, 700, (uint8_t)c, 0);
        float prev = 100.0f;
        for (int64_t t = 0; t <= 700000; t += 1000) {
            float v = fade_value(&f, t);
            CHECK(v <= prev + 1e-4f, "curve %d not monotone at %lld", c, (long long)t);
            prev = v;
        }
    }

    // 4. Random retargets: value continuous; slope continuous when inside the carry-over
    //    bounds; never past the new target; reversal dip at most 15 % of the distance.
    unsigned seed = 12345;
    int carried = 0;
    for (int curve = FADE_SMOOTH; curve <= FADE_SMOOTHER; ++curve) {
        fade_set(&f, 500.0f);
        int64_t t = 0;
        for (int k = 0; k < 4000; ++k) {
            float to = frand(&seed) * 1000.0f;
            uint32_t ms = 50 + (uint32_t)(frand(&seed) * 2000.0f);
            float v0 = fade_value(&f, t), s0 = fade_velocity(&f, t);
            fade_to(&f, to, ms, (uint8_t)curve, t);
            float v1 = fade_value(&f, t), s1 = fade_velocity(&f, t);
            CHECK(fabsf(v1 - v0) < 1e-2f, "jump %f -> %f", (double)v0, (double)v1);
            float D = to - v0;
            float m = fabsf(D) > 1.0f ? s0 * (float)ms * 1e-3f / D : 0.0f;
            if (fabsf(D) > 1.0f && m > -1.0f && m < 2.0f) {
                CHECK(fabsf(s1 - s0) <= 1e-3f * fabsf(s0) + 0.5f, "kink: %f -> %f (m %f)", (double)s0, (double)s1, (double)m);
                carried++;
            }
            // Check the path of the new fade.
            float lo = to < v0 ? to : v0, hi = to < v0 ? v0 : to;
            float dip = 0.151f * fabsf(D) + 1e-3f;
            for (uint32_t u = 0; u <= ms; u += 5) {
                float x = fade_value(&f, t + (int64_t)u * 1000);
                CHECK(x >= lo - dip && x <= hi + dip, "range %f not in [%f,%f]", (double)x, (double)lo, (double)hi);
                if (D > 0) CHECK(x <= to + 1e-2f, "overshoot up %f > %f", (double)x, (double)to);
                if (D < 0) CHECK(x >= to - 1e-2f, "overshoot down %f < %f", (double)x, (double)to);
                if (fails > 20) DONE();
            }
            t += (int64_t)(frand(&seed) * (float)ms * 1200.0f);   // sometimes after the end
        }
    }
    CHECK(carried > 1000, "few slope carry-overs tested: %d", carried);
    DONE();
}
