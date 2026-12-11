// Fade curve: smooth by default, linear on request, immediate at 0 ms, continuous retargets.
#include <stdio.h>
#include "ease.h"
static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { printf("FAIL: " __VA_ARGS__); printf("\n"); fails++; } } while (0)
static float fabs_(float x) { return x < 0 ? -x : x; }
static bool near(float a, float b, float eps) { return fabs_(a - b) <= eps; }
static float smoothstep(float s) { return s * s * (3 - 2 * s); }

int main(void)
{
    fade_t f = {0, 0, 0, 0, 0, FADE_SMOOTH};
    const int64_t T = 1000000;   // 1 s

    // 1. ms = 0 is immediate, with either curve, also in the middle of a fade.
    fade_to(&f, 500, 0, 0, FADE_SMOOTH);
    CHECK(f.dur_us == 0 && !fade_active(&f, 0) && fade_value(&f, 0) == 500.0f, "immediate smooth");
    fade_to(&f, 800, 1000, 0, FADE_SMOOTH);
    fade_to(&f, 100, 0, 300000, FADE_SMOOTH);
    CHECK(fade_value(&f, 300000) == 100.0f && !fade_active(&f, 300000), "immediate mid-fade");
    fade_to(&f, 0, 0, 400000, FADE_LINEAR);
    CHECK(fade_value(&f, 400000) == 0.0f, "immediate linear");

    // 2. A fresh smooth fade is smoothstep: at rest at both ends, half way at the middle,
    //    monotonic, ends exactly on the target.
    f = (fade_t){0, 0, 0, 0, 0, FADE_SMOOTH};
    fade_to(&f, 1000, 1000, 0, FADE_SMOOTH);
    CHECK(f.m0 == 0.0f, "fresh fade from rest: m0 %f", (double)f.m0);
    for (int k = 0; k <= 20; ++k) {
        float s = k / 20.0f;
        float v = fade_value(&f, (int64_t)(s * T));
        CHECK(near(v, 1000 * smoothstep(s), 0.05f), "smoothstep at %.2f: %f", (double)s, (double)v);
    }
    CHECK(fade_value(&f, T / 2) == 500.0f, "mid %f", (double)fade_value(&f, T / 2));
    CHECK(fade_value(&f, T) == 1000.0f && !fade_active(&f, T), "end exact");
    CHECK(fade_rate(&f, 0) == 0.0f, "starts at rest");
    CHECK(fade_rate(&f, T - 1) < 1e-5f, "arrives at rest %g", (double)fade_rate(&f, T - 1));
    // Peak speed 1.5x linear, at the middle.
    CHECK(near(fade_rate(&f, T / 2), 1.5f * 1000.0f / T, 1e-7f), "peak %g", (double)fade_rate(&f, T / 2));
    float prev = -1;
    for (int64_t t = 0; t <= T; t += 1000) {
        float v = fade_value(&f, t);
        CHECK(v >= prev, "monotonic at %lld", (long long)t);
        prev = v;
    }
    // Fading down mirrors it.
    fade_to(&f, 200, 1000, T, FADE_SMOOTH);
    CHECK(near(fade_value(&f, T + T / 4), 1000 - 800 * smoothstep(0.25f), 0.05f), "down");

    // 3. Linear is the 1.2.x ramp, unchanged.
    f = (fade_t){0, 0, 0, 0, 0, FADE_SMOOTH};
    fade_to(&f, 1000, 1000, 0, FADE_LINEAR);
    for (int k = 0; k <= 10; ++k) {
        CHECK(near(fade_value(&f, k * T / 10), 100.0f * k, 0.01f), "linear at %d", k);
    }
    // A linear retarget restarts linearly from the current value.
    fade_to(&f, 0, 1000, T / 2, FADE_LINEAR);
    CHECK(near(fade_value(&f, T / 2), 500, 0.01f) && near(fade_value(&f, T), 250, 0.01f), "linear retarget");

    // 4. Retarget mid-fade, same direction: no jump and no change of speed.
    f = (fade_t){0, 0, 0, 0, 0, FADE_SMOOTH};
    fade_to(&f, 1000, 1000, 0, FADE_SMOOTH);
    int64_t r = 300000;
    float v_before = fade_value(&f, r), s_before = fade_rate(&f, r);
    fade_to(&f, 1500, 1000, r, FADE_SMOOTH);
    CHECK(fade_value(&f, r) == v_before, "same-direction jump %f -> %f", (double)v_before, (double)fade_value(&f, r));
    CHECK(f.m0 > 0 && f.m0 < FADE_M0_MAX, "m0 %f", (double)f.m0);
    CHECK(near(fade_rate(&f, r), s_before, s_before * 1e-3f), "speed kept %g -> %g", (double)s_before,
          (double)fade_rate(&f, r));
    CHECK(near(fade_value(&f, r + 1000), v_before + s_before * 1000, 0.05f), "continues smoothly");
    prev = v_before;
    for (int64_t t = r; t <= r + T; t += 1000) {
        float v = fade_value(&f, t);
        CHECK(v >= prev && v <= 1500.0f, "monotonic, no overshoot at %lld: %f", (long long)t, (double)v);
        prev = v;
    }
    CHECK(fade_value(&f, r + T) == 1500.0f, "reaches new target");

    // 5. Retarget mid-fade, reversal: no jump, starts at rest, never passes either end.
    f = (fade_t){0, 0, 0, 0, 0, FADE_SMOOTH};
    fade_to(&f, 1000, 1000, 0, FADE_SMOOTH);
    v_before = fade_value(&f, 600000);
    fade_to(&f, 100, 500, 600000, FADE_SMOOTH);
    CHECK(fade_value(&f, 600000) == v_before && f.m0 == 0.0f, "reversal");
    for (int64_t t = 600000; t <= 1100000; t += 1000) {
        float v = fade_value(&f, t);
        CHECK(v <= v_before && v >= 100.0f, "reversal bounded at %lld: %f", (long long)t, (double)v);
    }

    // 6. A near target while moving fast: start slope capped, still monotonic, no overshoot.
    f = (fade_t){0, 0, 0, 0, 0, FADE_SMOOTH};
    fade_to(&f, 1000, 200, 0, FADE_SMOOTH);
    v_before = fade_value(&f, 100000);   // 500, at peak speed
    fade_to(&f, 510, 2000, 100000, FADE_SMOOTH);
    CHECK(f.m0 == FADE_M0_MAX, "capped m0 %f", (double)f.m0);
    prev = v_before;
    for (int64_t t = 100000; t <= 2100000; t += 1000) {
        float v = fade_value(&f, t);
        CHECK(v >= prev && v <= 510.0f, "capped: monotonic, bounded at %lld: %f", (long long)t, (double)v);
        prev = v;
    }
    // Same target again while fading towards it: keeps going, no jump.
    f = (fade_t){0, 0, 0, 0, 0, FADE_SMOOTH};
    fade_to(&f, 1000, 1000, 0, FADE_SMOOTH);
    v_before = fade_value(&f, 500000);
    fade_to(&f, 1000, 1000, 500000, FADE_SMOOTH);
    CHECK(fade_value(&f, 500000) == v_before && f.m0 > 0, "same target resent");
    // Retarget onto the value shown now: holds still.
    f = (fade_t){0, 0, 0, 0, 0, FADE_SMOOTH};
    fade_to(&f, 1000, 1000, 0, FADE_SMOOTH);
    v_before = fade_value(&f, 500000);
    fade_to(&f, v_before, 1000, 500000, FADE_SMOOTH);
    CHECK(fade_value(&f, 900000) == v_before, "hold");

    // 7. Stepped commands (Lugn's glide: a step every 400 ms, each with a 500 ms fade):
    //    one continuous, monotonic movement that never stops between steps.
    f = (fade_t){100, 100, 0, 0, 0, FADE_SMOOTH};
    float target = 100;
    float min_rate = 1e9f, max_jump = 0;
    prev = 100;
    for (int64_t t = 0; t <= 6000000; t += 1000) {
        if (t % 400000 == 0 && target < 700) {
            target += 50;
            fade_to(&f, target, 500, t, FADE_SMOOTH);
        }
        float v = fade_value(&f, t);
        CHECK(v >= prev, "stepped monotonic at %lld", (long long)t);
        if (v - prev > max_jump) max_jump = v - prev;
        if (t >= 200000 && t < 4400000 && fade_rate(&f, t) < min_rate) min_rate = fade_rate(&f, t);
        prev = v;
    }
    CHECK(prev == 700.0f, "stepped end %f", (double)prev);
    // Average speed 125 per s = 1.25e-4 per µs; never stopping means well above zero.
    CHECK(min_rate > 0.4f * 1.25e-4f, "stepped min speed %g", (double)min_rate);
    CHECK(max_jump < 0.5f, "stepped largest 1 ms change %f", (double)max_jump);
    printf("stepped glide: min speed %.0f %% of average, largest 1 ms change %.3f\n",
           (double)(min_rate / 1.25e-4f * 100), (double)max_jump);

    // 8. Q16 curve for the stream fallback cross-fade.
    CHECK(fade_ease_q16(0, FADE_SMOOTH) == 0 && fade_ease_q16(65536, FADE_SMOOTH) == 65536 &&
          fade_ease_q16(32768, FADE_SMOOTH) == 32768 && fade_ease_q16(70000, FADE_SMOOTH) == 65536,
          "q16 ends/mid");
    CHECK(fade_ease_q16(16384, FADE_LINEAR) == 16384, "q16 linear");
    uint32_t qprev = 0;
    for (uint32_t t = 0; t <= 65536; ++t) {
        uint32_t q = fade_ease_q16(t, FADE_SMOOTH);
        float want = 65536.0f * smoothstep(t / 65536.0f);
        CHECK(q >= qprev && near((float)q, want, 1.5f), "q16 at %u: %u vs %f", t, q, (double)want);
        qprev = q;
        if (fails > 20) break;
    }

    if (fails) {
        printf("%d check(s) failed\n", fails);
        return 1;
    }
    printf("ease: all checks passed\n");
    return 0;
}
