#include "rear.h"

#include <math.h>
#include <string.h>

// Wire domain in 1/256 steps: x = 0 .. 65280 (= 255 * 256).
#define X_FULL       65280u
#define SMOOTH_SHIFT 4          // smoothing state: target << 4 (max 65535*16 < 2^20)
#define ALPHA_ONE    2048       // smoothing coefficient, Q11 (|diff| * alpha < 2^31)
#define SMOOTH_SNAP  256        // Q4 units = 16/65535 of full = 1/16 wire step

static rear_cfg_t s_cfg;
static uint16_t s_tgt[REAR_NCH];
static int32_t s_y[REAR_NCH];        // smoothed value, Q4
static uint16_t s_x[REAR_NCH];       // capped + limited value, 1/256 wire steps
static uint8_t s_err[REAR_NCH];      // dither error, 1/256 wire steps
static uint32_t s_cap_mul = 65281u;  // x = (v16 * s_cap_mul + 2^15) >> 16 (includes max_pm)
static uint32_t s_budget_x = 0;      // budget in summed x units
static rear_stats_t s_st;

// Different start phases per LED and channel, so a uniform dim colour does not make all
// 40 LEDs step on the same frame (that would show as whole-bar flicker).
static inline uint8_t seed(uint32_t i)
{
    return (uint8_t)(((i / 3u) * 101u + (i % 3u) * 37u + 64u) & 0xFFu);
}

void rear_cfg_defaults(rear_cfg_t *c)
{
    memset(c, 0, sizeof(*c));
    c->max_pm = 1000;
    c->budget_ma = 1600;
    c->ma_per_ch = 16;
    c->dither = 0;
    c->dither_floor = 64;
    c->dither_max = 64;
    c->rise_ms = 0;
    c->fall_ms = 0;
    c->tick_hz = 250;
}

static uint16_t clamp_u16(uint32_t v, uint32_t lo, uint32_t hi)
{
    return (uint16_t)(v < lo ? lo : (v > hi ? hi : v));
}

void rear_cfg_sanitize(rear_cfg_t *c)
{
    c->max_pm = clamp_u16(c->max_pm, 0, 1000);
    c->budget_ma = clamp_u16(c->budget_ma, 100, 5000);
    c->ma_per_ch = clamp_u16(c->ma_per_ch, 1, 60);
    c->dither = c->dither ? 1 : 0;
    if (c->dither_floor > 128) c->dither_floor = 128;
    c->rise_ms = clamp_u16(c->rise_ms, 0, 2000);
    c->fall_ms = clamp_u16(c->fall_ms, 0, 2000);
    c->tick_hz = clamp_u16(c->tick_hz, 100, 400);
}

void rear_init(void)
{
    rear_cfg_t d;
    rear_cfg_defaults(&d);
    memset(s_tgt, 0, sizeof(s_tgt));
    memset(s_y, 0, sizeof(s_y));
    for (uint32_t i = 0; i < REAR_NCH; ++i) {
        s_err[i] = seed(i);
    }
    rear_set_cfg(&d);
    rear_reset_stats();
}

void rear_set_cfg(const rear_cfg_t *c)
{
    s_cfg = *c;
    rear_cfg_sanitize(&s_cfg);
    // v16 -> 1/256 wire steps is v16 * 256 / 257 (65535 -> 65280, w * 257 -> w * 256
    // exactly, so legacy 8-bit values carry no fraction), times max_pm / 1000.
    s_cap_mul = (uint32_t)(((uint64_t)16777216u * s_cfg.max_pm + 257u * 500u) / (257u * 1000u));
    s_budget_x = (uint32_t)((uint64_t)s_cfg.budget_ma * X_FULL / s_cfg.ma_per_ch);
}

bool rear_wants_tick(void)
{
    return s_cfg.dither || s_cfg.rise_ms || s_cfg.fall_ms;
}

bool rear_set_target(const uint16_t *t16)
{
    if (memcmp(s_tgt, t16, sizeof(s_tgt)) == 0) {
        return false;
    }
    memcpy(s_tgt, t16, sizeof(s_tgt));
    return true;
}

static int32_t alpha_q11(uint32_t dt_us, uint16_t tau_ms)
{
    if (tau_ms == 0) {
        return ALPHA_ONE;
    }
    float a = 1.0f - expf(-(float)dt_us / ((float)tau_ms * 1000.0f));
    int32_t q = (int32_t)(a * (float)ALPHA_ONE + 0.5f);
    if (q < 1) q = 1;
    if (q > ALPHA_ONE) q = ALPHA_ONE;
    return q;
}

uint32_t rear_render(uint8_t *wire, uint32_t dt_us)
{
    uint32_t flags = 0;
    bool moving = false;

    // 1. Smoothing (exponential approach to the target, separate rise/fall constants).
    if (s_cfg.rise_ms || s_cfg.fall_ms) {
        // dt is almost always exactly one tick: keep the two expf() results.
        static uint32_t c_dt = 0;
        static uint16_t c_rise = 0xFFFF, c_fall = 0xFFFF;
        static int32_t ar = ALPHA_ONE, af = ALPHA_ONE;
        if (dt_us != c_dt || s_cfg.rise_ms != c_rise || s_cfg.fall_ms != c_fall) {
            ar = alpha_q11(dt_us, s_cfg.rise_ms);
            af = alpha_q11(dt_us, s_cfg.fall_ms);
            c_dt = dt_us;
            c_rise = s_cfg.rise_ms;
            c_fall = s_cfg.fall_ms;
        }
        for (uint32_t i = 0; i < REAR_NCH; ++i) {
            int32_t t = (int32_t)s_tgt[i] << SMOOTH_SHIFT;
            int32_t d = t - s_y[i];
            if (d == 0) {
                continue;
            }
            if (d > -SMOOTH_SNAP && d < SMOOTH_SNAP) {
                s_y[i] = t;                           // last 1/16 wire step: done
                continue;
            }
            int32_t a = d > 0 ? ar : af;
            int32_t step = (d * a) / ALPHA_ONE;       // |d * a| < 2^31
            if (step == 0) {
                step = d > 0 ? 1 : -1;
            }
            s_y[i] += step;
            if (s_y[i] != t) {
                moving = true;
            }
        }
    } else {
        for (uint32_t i = 0; i < REAR_NCH; ++i) {
            s_y[i] = (int32_t)s_tgt[i] << SMOOTH_SHIFT;
        }
    }

    // 2. Global cap and power limiter.
    uint32_t sum = 0;
    for (uint32_t i = 0; i < REAR_NCH; ++i) {
        uint32_t v = (uint32_t)(s_y[i] >> SMOOTH_SHIFT);       // 0..65535
        uint32_t x = (v * s_cap_mul + 32768u) >> 16;         // <= 65535 * 65281 + 32768 < 2^32
        s_x[i] = (uint16_t)x;
        sum += x;                                            // <= 120 * 65280
    }
    uint32_t est_pre = (uint32_t)((uint64_t)sum * s_cfg.ma_per_ch / X_FULL);
    if (est_pre > s_st.est_ma_peak) {
        s_st.est_ma_peak = est_pre;
    }
    uint32_t scale_pm = 1000;
    if (sum > s_budget_x && sum > 0) {
        uint32_t k = (uint32_t)(((uint64_t)s_budget_x << 16) / sum);   // < 65536
        uint32_t sum2 = 0;
        for (uint32_t i = 0; i < REAR_NCH; ++i) {
            uint32_t x = ((uint32_t)s_x[i] * k) >> 16;
            s_x[i] = (uint16_t)x;
            sum2 += x;
        }
        scale_pm = (uint32_t)(((uint64_t)k * 1000u) >> 16);
        sum = sum2;
        s_st.limited++;
        flags |= REAR_F_LIMIT;
    }
    s_st.est_ma = (uint32_t)((uint64_t)sum * s_cfg.ma_per_ch / X_FULL);
    s_st.scale_pm = scale_pm;

    // 3. Quantise to 8 bits.
    bool lit = false, frac = false;
    uint32_t floor_x = s_cfg.dither_floor;
    for (uint32_t i = 0; i < REAR_NCH; ++i) {
        uint32_t x = s_x[i];
        uint8_t out;
        if (s_cfg.dither) {
            // Only the fraction is dithered, and only where it is visible; a fraction too
            // close to 0 or 1 would toggle slowly (visible flicker), so it rounds.
            uint32_t fr = x & 0xFFu;
            if ((x >> 8) >= s_cfg.dither_max) {
                x = (x + 128u) & ~0xFFu;
            } else if (fr != 0 && fr < floor_x) {
                x = (fr * 2u >= floor_x) ? (x & ~0xFFu) + floor_x : (x & ~0xFFu);
            } else if (fr != 0 && 256u - fr < floor_x) {
                x = ((256u - fr) * 2u >= floor_x) ? (x & ~0xFFu) + 256u - floor_x : (x & ~0xFFu) + 256u;
            }
            if (x > 0xFFFFu) x = 0xFF00u;
            if (x == 0) {
                s_err[i] = seed(i);
                out = 0;
            } else {
                uint32_t acc = (uint32_t)s_err[i] + x;           // <= 65535
                out = (uint8_t)(acc >> 8);
                s_err[i] = (uint8_t)(acc & 0xFFu);
                lit = true;
                if (x & 0xFFu) {
                    frac = true;
                }
            }
        } else {
            out = (uint8_t)((x + 128u) >> 8);                     // <= 255
            if (out) {
                lit = true;
            }
        }
        wire[i] = out;
    }
    s_st.renders++;
    if (lit) flags |= REAR_F_LIT;
    if (moving || frac) flags |= REAR_F_MORE;
    return flags;
}

void rear_get_stats(rear_stats_t *out) { *out = s_st; }

void rear_reset_stats(void)
{
    uint32_t est = s_st.est_ma, sc = s_st.scale_pm;
    memset(&s_st, 0, sizeof(s_st));
    s_st.est_ma = est;
    s_st.scale_pm = sc ? sc : 1000;
}
