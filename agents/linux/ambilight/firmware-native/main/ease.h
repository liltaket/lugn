// Timed fades of the front white and the rear solid colour (pure maths, host-tested in
// test/test_ease.c).
//
// A fade runs from the value shown when it starts to its target over `dur_us`. The
// default curve is a cubic Hermite ease-in-out: with no motion at the start it is the
// smoothstep 3s^2 - 2s^3 (s = elapsed / duration), so a fade leaves and arrives at rest
// and is at most 1.5x as fast as a linear ramp (at its middle). A fade that replaces a
// moving one in the same direction starts at the speed the old one had (start slope m0,
// capped at 3 so the curve stays monotonic and never passes its target): a stream of
// close commands (a slider, Lugn's stepped glides) glides on instead of stopping and
// restarting at every step. A reversal starts at rest. The value never jumps.
// FADE_LINEAR keeps the 1.2.x behaviour: a linear ramp restarted from the current value.
#pragma once

#include <stdbool.h>
#include <stdint.h>

enum { FADE_SMOOTH = 0, FADE_LINEAR = 1 };

#define FADE_M0_MAX 3.0f   // largest start slope that keeps a Hermite ease-out monotonic

typedef struct {
    float from, to;
    int64_t t0;
    int32_t dur_us;
    float m0;        // FADE_SMOOTH: start slope in (to - from) per duration, 0..FADE_M0_MAX
    uint8_t curve;   // FADE_SMOOTH / FADE_LINEAR, fixed for the life of this fade
} fade_t;

static inline bool fade_active(const fade_t *f, int64_t now)
{
    return f->dur_us > 0 && (now - f->t0) < f->dur_us;
}

static inline float fade_value(const fade_t *f, int64_t now)
{
    if (f->dur_us <= 0) {
        return f->to;
    }
    int64_t dt = now - f->t0;
    if (dt >= f->dur_us) {
        return f->to;
    }
    if (dt <= 0) {
        return f->from;
    }
    float s = (float)dt / (float)f->dur_us;
    float d = f->to - f->from;
    if (f->curve == FADE_LINEAR) {
        return f->from + d * s;
    }
    float u = 1.0f - s;
    return f->from + d * (s * s * (3.0f - 2.0f * s) + f->m0 * s * u * u);
}

// Rate of change at `now`, value units per microsecond (0 outside a fade).
static inline float fade_rate(const fade_t *f, int64_t now)
{
    if (!fade_active(f, now)) {
        return 0.0f;
    }
    int64_t dt = now - f->t0;
    float s = dt <= 0 ? 0.0f : (float)dt / (float)f->dur_us;
    float d = (f->to - f->from) / (float)f->dur_us;
    if (f->curve == FADE_LINEAR) {
        return d;
    }
    float u = 1.0f - s;
    return d * (6.0f * s * u + f->m0 * u * (1.0f - 3.0f * s));
}

// Start a fade to `to` from the value shown at `now`; ms = 0 sets it at once.
static inline void fade_to(fade_t *f, float to, uint32_t ms, int64_t now, uint8_t curve)
{
    float cur = fade_value(f, now);
    float rate = fade_rate(f, now);
    f->from = cur;
    f->to = to;
    f->t0 = now;
    f->dur_us = (int32_t)(ms * 1000u);
    f->curve = curve == FADE_LINEAR ? FADE_LINEAR : FADE_SMOOTH;
    f->m0 = 0.0f;
    float d = to - cur;
    if (f->curve == FADE_SMOOTH && f->dur_us > 0 && d != 0.0f) {
        float m = rate * (float)f->dur_us / d;   // > 0 only when moving towards `to`
        if (m > FADE_M0_MAX) m = FADE_M0_MAX;
        if (m > 0.0f) f->m0 = m;
    }
}

// Ease a fixed-point fade position t (0..65536 = start..end) along the curve.
static inline uint32_t fade_ease_q16(uint32_t t, uint8_t curve)
{
    if (t >= 65536u) {
        return 65536u;
    }
    if (curve == FADE_LINEAR) {
        return t;
    }
    // t^2 (3 - 2t) in Q16: t^2 < 2^32, (3 * 2^16 - 2t) <= 3 * 2^16, product < 2^50.
    return (uint32_t)(((uint64_t)t * t * (3u * 65536u - 2u * t)) >> 32);
}
