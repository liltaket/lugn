#pragma once

// Fades with the "premium" curve (pure logic, host-tested).
//
// A fade is a polynomial in normalised time u = (now - t0) / dur:
//   x(u) = a0 + a1 u + a2 u^2 + a3 u^3 + a4 u^4 + a5 u^5
// From rest, FADE_SMOOTHER is the quintic smootherstep 6u^5 - 15u^4 + 10u^3: velocity and
// acceleration are zero at both ends (no visible start or stop). FADE_SMOOTH is the cubic
// smoothstep 3u^2 - 2u^3 (velocity zero at both ends). FADE_LINEAR is the old ramp.
//
// Retargeting mid-fade starts the new polynomial from the current value, velocity and
// (smoother only) acceleration, so the output stays continuous in value and slope: no
// jump and no kink. The carried-over motion is clamped so that the new fade never
// overshoots its target and dips back at most ~15 % of the distance when it reverses:
//   m = a1 / D in [-1, 2.5 - n / 8], n = 2 a2 / D in [-4, 4], D = target - current.
// (Checked numerically over that whole region, see test/test_fade.c.)
//
// dur = 0 sets the value at once: no extra latency for immediate commands.

#include <stdbool.h>
#include <stdint.h>

enum { FADE_LINEAR = 0, FADE_SMOOTH = 1, FADE_SMOOTHER = 2, FADE_CURVE_COUNT = 3 };
#define FADE_CURVE_DEFAULT FADE_SMOOTHER
#define FADE_MS_MAX 600000u

typedef struct {
    float a[6];          // polynomial in u, value units
    int64_t t0_us;
    int32_t dur_us;      // 0 = settled at a[0]
    uint8_t curve;
} fade_t;

// Settle at v immediately.
void fade_set(fade_t *f, float v);
// Start a fade from the current state at `now` to `to` over `ms` (0 = immediate).
void fade_to(fade_t *f, float to, uint32_t ms, uint8_t curve, int64_t now);

float fade_value(const fade_t *f, int64_t now);
// Units per second.
float fade_velocity(const fade_t *f, int64_t now);
bool fade_active(const fade_t *f, int64_t now);
float fade_target(const fade_t *f);
