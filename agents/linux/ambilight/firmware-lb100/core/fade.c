#include "fade.h"

#include <string.h>

static float clampf(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }

void fade_set(fade_t *f, float v)
{
    memset(f, 0, sizeof(*f));
    f->a[0] = v;
    f->curve = FADE_CURVE_DEFAULT;
}

// Normalised time, clamped to [0, 1]; 1 when settled.
static float fade_u(const fade_t *f, int64_t now)
{
    if (f->dur_us <= 0) return 1.0f;
    int64_t dt = now - f->t0_us;
    if (dt <= 0) return 0.0f;
    if (dt >= f->dur_us) return 1.0f;
    return (float)dt / (float)f->dur_us;
}

static float poly(const float *a, float u)
{
    return a[0] + u * (a[1] + u * (a[2] + u * (a[3] + u * (a[4] + u * a[5]))));
}

static float dpoly(const float *a, float u)   // dx/du
{
    return a[1] + u * (2.0f * a[2] + u * (3.0f * a[3] + u * (4.0f * a[4] + u * 5.0f * a[5])));
}

static float ddpoly(const float *a, float u)  // d2x/du2
{
    return 2.0f * a[2] + u * (6.0f * a[3] + u * (12.0f * a[4] + u * 20.0f * a[5]));
}

float fade_value(const fade_t *f, int64_t now)
{
    if (f->dur_us <= 0) return f->a[0];
    return poly(f->a, fade_u(f, now));
}

float fade_target(const fade_t *f)
{
    return f->dur_us <= 0 ? f->a[0] : poly(f->a, 1.0f);
}

float fade_velocity(const fade_t *f, int64_t now)
{
    if (f->dur_us <= 0) return 0.0f;
    int64_t dt = now - f->t0_us;
    if (dt < 0 || dt >= f->dur_us) return 0.0f;
    return dpoly(f->a, fade_u(f, now)) * 1e6f / (float)f->dur_us;
}

bool fade_active(const fade_t *f, int64_t now)
{
    return f->dur_us > 0 && (now - f->t0_us) < f->dur_us;
}

void fade_to(fade_t *f, float to, uint32_t ms, uint8_t curve, int64_t now)
{
    if (curve >= FADE_CURVE_COUNT) curve = FADE_CURVE_DEFAULT;
    if (ms > FADE_MS_MAX) ms = FADE_MS_MAX;
    // Current state (value, and derivatives per second) of the running fade.
    float x0 = fade_value(f, now);
    float v_s = 0.0f, acc_s = 0.0f;
    if (fade_active(f, now)) {
        float u = fade_u(f, now);
        float T_old = (float)f->dur_us * 1e-6f;
        v_s = dpoly(f->a, u) / T_old;
        acc_s = ddpoly(f->a, u) / (T_old * T_old);
    }
    if (ms == 0) {
        fade_set(f, to);
        f->curve = curve;
        return;
    }
    float T = (float)ms * 1e-3f;
    float D = to - x0;
    float a1 = 0.0f, a2 = 0.0f;
    if (curve != FADE_LINEAR && D != 0.0f) {
        // Carry the motion over, in units of D (see fade.h for the bounds).
        float n = curve == FADE_SMOOTHER ? clampf(acc_s * T * T / D, -4.0f, 4.0f) : 0.0f;
        float m = clampf(v_s * T / D, -1.0f, 2.5f - n / 8.0f);
        a1 = m * D;
        a2 = 0.5f * n * D;
    }
    memset(f->a, 0, sizeof(f->a));
    f->a[0] = x0;
    switch (curve) {
    case FADE_LINEAR:
        f->a[1] = D;
        break;
    case FADE_SMOOTH:
        // x(1) = to, x'(1) = 0.
        f->a[1] = a1;
        f->a[2] = 3.0f * D - 2.0f * a1;
        f->a[3] = -2.0f * D + a1;
        break;
    default: {
        // x(1) = to, x'(1) = 0, x''(1) = 0.
        float A = D - a1 - a2, B = -a1 - 2.0f * a2, C = -2.0f * a2;
        f->a[1] = a1;
        f->a[2] = a2;
        f->a[3] = 10.0f * A - 4.0f * B + 0.5f * C;
        f->a[4] = -15.0f * A + 7.0f * B - C;
        f->a[5] = 6.0f * A - 3.0f * B + 0.5f * C;
        break;
    }
    }
    f->t0_us = now;
    f->dur_us = (int32_t)(ms * 1000u);
    f->curve = curve;
}
