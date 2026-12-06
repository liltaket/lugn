#include "lamp_hw.h"

#include <math.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "driver/gpio.h"
#include "driver/pwm.h"
#include "cyc_time.h"

static const char *TAG = "lamp_hw";

// The SDK PWM (driver/pwm.c) runs on the Wi-Fi MAC TSF timer: 1 us per tick, edges on
// whole microseconds. Its handler runs in the WDEV NMI: it is entered 8 us before an edge
// (AHEAD_TICKS1) and busy-waits for edges closer than 10 us (AHEAD_TICKS2).
//
// Brightness (0.3.1), from live camera sweeps of the front stage:
//  * A channel gives no light below a DUTY threshold d0 (about 4.2 % cold, 4.6 % warm),
//    whatever the frequency (250 Hz .. 4 kHz); above it light rises about linearly with
//    (duty - d0). The two channels have independent thresholds and their light adds.
//  * So the PWM frequency stays fixed (about 1 kHz) and every lit channel runs at
//        duty_ch = d0_ch + L * share_ch * gain_ch
//    where L is the wanted light, share_ch the channel's luminance share for the CCT
//    (CIE xy mixing of the two white points) and gain_ch the duty per unit of light.
//    A channel with share 0 gets duty 0.
//  * The permille curve is gamma on the light, not on the duty:
//        L = Lmin + (Lmax - Lmin) * x^2.2,  x = (pm - 1) / 999
//    Lmin puts the dominant channel floor_us above its threshold at permille 1; Lmax is the
//    largest light the caps allow (the same at every CCT with lum_norm).
//  * The SDK edge resolution is 1 us (1/1000 of a 1 kHz period, as much as the whole floor).
//    Finer duty steps come from the period: it may move by +-period_win_pm around period_us,
//    and the integer (period, cw, ww) whose duties are closest to the targets is used
//    (typically within 0.03 us-equivalent). The output is static PWM: no dithering.
#define GAMMA           2.2f
#define RAIL_SETTLE_MAX 20000u
#define Q24             16777216.0f

static bool s_inited = false;
static bool s_rail_on = false;
static front_cfg_t s_cfg;
static float s_d0c = 0.0415f, s_d0w = 0.0455f;   // thresholds as duty
static float s_floor = 0.001f;                     // floor above threshold, as duty
static float s_lmax_norm = 0.0f;                   // Lmax over all CCTs (lum_norm)
static float s_g_cw = 1.0f, s_g_ww = 1.0f;
static float s_xw = 0, s_yw = 0, s_xc = 0, s_yc = 0;   // white points in CIE 1931 xy
static float s_mired_w = 370.37f, s_mired_c = 153.85f;
static float s_last_share = 0.5f;
static float s_eff_share = 0.0f;
static bool s_c_on = false, s_w_on = false;        // bank state for the split hysteresis

static void build_share_table(void);
static float lmax_for(float share);

static front_pwm_t s_applied = {0, 0, 1000};
static int64_t s_last_apply_us = 0;
static int64_t s_kick_until_us = 0;     // 0 = no kick running
static uint32_t s_kicks = 0;

static inline float clampf(float v, float lo, float hi)
{
    return v < lo ? lo : (v > hi ? hi : v);
}

// Same float expression pwm_start() uses for each edge:
//   US_TO_TICKS(period) * ((float)duty / depth), depth == period, truncated.
// Some (period, duty) pairs lose a microsecond (e.g. 1000/251 -> 250, 1006/1 -> 0).
uint32_t lamp_hw_sdk_edge(uint32_t period, uint32_t duty)
{
    if (duty == 0 || duty >= period) {
        return duty;
    }
    float f = (float)duty / (float)period;
    float m = (float)period * f;
    return (uint32_t)m;
}

// Planckian locus in CIE 1931 xy (Kim et al. cubic spline, 1667..25000 K).
static void planck_xy(float t, float *x, float *y)
{
    t = clampf(t, 1667.0f, 25000.0f);
    float i1 = 1000.0f / t;          // 1e3 / T
    float i2 = i1 * i1, i3 = i2 * i1;
    float xc;
    if (t <= 4000.0f) {
        xc = -0.2661239f * i3 - 0.2343589f * i2 + 0.8776956f * i1 + 0.179910f;
    } else {
        xc = -3.0258469f * i3 + 2.1070379f * i2 + 0.2226347f * i1 + 0.240390f;
    }
    float x2 = xc * xc, x3 = x2 * xc;
    float yc;
    if (t <= 2222.0f) {
        yc = -1.1063814f * x3 - 1.34811020f * x2 + 2.18555832f * xc - 0.20219683f;
    } else if (t <= 4000.0f) {
        yc = -0.9549476f * x3 - 1.37418593f * x2 + 2.09137015f * xc - 0.16748867f;
    } else {
        yc = 3.0817580f * x3 - 5.87338670f * x2 + 3.75112997f * xc - 0.37001483f;
    }
    *x = xc;
    *y = yc;
}

void lamp_hw_cfg_defaults(front_cfg_t *c)
{
    memset(c, 0, sizeof(*c));
    c->period_us = 1000;
    c->period_win_pm = 150;
    c->d0_cw_cus = 4150;    // camera, 1 kHz: cold dark <= 41 us, lit from 42 us
    c->d0_ww_cus = 4550;    // warm dark <= 45 us, weak at 46 us, solid from 47 us
    c->floor_cus = 100;
    c->knee_lo_pm = 100;
    c->knee_hi_pm = 250;
    c->split_on_cus = 300;
    c->split_off_cus = 200;
    c->kick_ms = 0;
    c->kick_us = 150;
    c->rail_settle_us = 3000;
    c->total_cap_pm = 850;
    c->cw_cap_pm = 1000;
    c->ww_cap_pm = 1000;
    c->cw_gain_m = 1000;
    c->ww_gain_m = 1000;
    c->cold_k = 6500;
    c->warm_k = 2700;
    c->lum_norm = 1;
    c->cct_n = 0;
}

static uint16_t clamp_u16(uint32_t v, uint32_t lo, uint32_t hi)
{
    return (uint16_t)(v < lo ? lo : (v > hi ? hi : v));
}
#define CLAMPU(v, lo, hi) ((v) = clamp_u16((v), (lo), (hi)))

void lamp_hw_cfg_sanitize(front_cfg_t *c)
{
    CLAMPU(c->period_us, 250, 4000);
    CLAMPU(c->period_win_pm, 0, 300);
    CLAMPU(c->d0_cw_cus, 0, 20000);
    CLAMPU(c->d0_ww_cus, 0, 20000);
    CLAMPU(c->floor_cus, 1, 2000);
    CLAMPU(c->knee_lo_pm, 0, 1000);
    CLAMPU(c->knee_hi_pm, c->knee_lo_pm, 1000);
    CLAMPU(c->split_on_cus, 1, 5000);
    CLAMPU(c->split_off_cus, 0, c->split_on_cus);
    CLAMPU(c->kick_ms, 0, 500);
    CLAMPU(c->kick_us, 1, 400);
    CLAMPU(c->rail_settle_us, 0, RAIL_SETTLE_MAX);
    CLAMPU(c->total_cap_pm, 50, 1000);
    CLAMPU(c->cw_cap_pm, 0, 1000);
    CLAMPU(c->ww_cap_pm, 0, 1000);
    CLAMPU(c->cw_gain_m, 0, 2000);
    CLAMPU(c->ww_gain_m, 0, 2000);
    CLAMPU(c->warm_k, 1700, 10000);
    CLAMPU(c->cold_k, 2000, 20000);
    if (c->cold_k < c->warm_k + 300) {
        c->cold_k = c->warm_k + 300;
    }
    c->lum_norm = c->lum_norm ? 1 : 0;
    if (c->cct_n == 1 || c->cct_n > 8) {
        c->cct_n = 0;
    }
    for (int i = 0; i < 8; ++i) {
        if (c->cct_mired[i] < -150) c->cct_mired[i] = -150;
        if (c->cct_mired[i] > 150) c->cct_mired[i] = 150;
    }
}

void lamp_hw_set_cfg(const front_cfg_t *c)
{
    static uint16_t tab_cold = 0, tab_warm = 0;
    s_cfg = *c;
    lamp_hw_cfg_sanitize(&s_cfg);
    s_d0c = (float)s_cfg.d0_cw_cus / 100000.0f;
    s_d0w = (float)s_cfg.d0_ww_cus / 100000.0f;
    s_floor = (float)s_cfg.floor_cus / 100000.0f;
    s_g_cw = (float)s_cfg.cw_gain_m / 1000.0f;
    s_g_ww = (float)s_cfg.ww_gain_m / 1000.0f;
    planck_xy((float)s_cfg.warm_k, &s_xw, &s_yw);
    planck_xy((float)s_cfg.cold_k, &s_xc, &s_yc);
    s_mired_w = 1e6f / (float)s_cfg.warm_k;
    s_mired_c = 1e6f / (float)s_cfg.cold_k;
    // ~13k soft-float operations (several ms): only when the white points change.
    if (tab_cold != s_cfg.cold_k || tab_warm != s_cfg.warm_k) {
        build_share_table();
        tab_cold = s_cfg.cold_k;
        tab_warm = s_cfg.warm_k;
    }
    // Light ceiling shared by every CCT (lum_norm): the minimum over the share range.
    // lmax_for() is smallest next to the ends, where a second threshold is added.
    float lm = 1e9f;
    for (int i = 0; i <= 66; ++i) {
        float sh = i == 0 ? 0.0f : (i == 66 ? 1.0f : (i == 1 ? 1e-4f : (i == 65 ? 1.0f - 1e-4f :
                   (float)(i - 1) / 64.0f)));
        if (s_g_cw <= 0.0f && sh > 0.0f) break;
        if (s_g_ww <= 0.0f && sh < 1.0f) continue;
        float v = lmax_for(sh);
        if (v < lm) lm = v;
    }
    s_lmax_norm = lm < 1e9f ? lm : 0.0f;
}

// CCT of a mix of the two banks with cold luminance share sh (CIE xy additive mixing,
// McCamy's CCT approximation: within ~15 K of the true CCT over 2200..6500 K).
static float mix_mired(float sh)
{
    // Tristimulus with Y = luminance: X = Y x / y, Z = Y (1 - x - y) / y.
    float yc = s_yc > 0.01f ? s_yc : 0.01f, yw = s_yw > 0.01f ? s_yw : 0.01f;
    float X = sh * s_xc / yc + (1.0f - sh) * s_xw / yw;
    float Z = sh * (1.0f - s_xc - s_yc) / yc + (1.0f - sh) * (1.0f - s_xw - s_yw) / yw;
    float S = X + 1.0f + Z;
    float x = X / S, y = 1.0f / S;
    float den = 0.1858f - y;
    if (den > -0.001f && den < 0.001f) den = -0.001f;
    float n = (x - 0.3320f) / den;
    float t = ((449.0f * n + 3525.0f) * n + 6823.3f) * n + 5520.33f;
    if (t < 1000.0f) t = 1000.0f;
    return 1e6f / t;
}

// Cold luminance share at SHARE_N evenly spaced mired points from warm (0) to cold (N-1),
// solved by bisection so the mix has the wanted CCT. Built when the calibration changes.
#define SHARE_N 33
static float s_share_tab[SHARE_N];

static void build_share_table(void)
{
    // McCamy's own error at the two white points is spread linearly across the range, so
    // the table ends exactly at share 0 and 1.
    float e_w = mix_mired(0.0f) - s_mired_w;
    float e_c = mix_mired(1.0f) - s_mired_c;
    for (int i = 0; i < SHARE_N; ++i) {
        float u = (float)i / (float)(SHARE_N - 1);
        float m_t = s_mired_w + (s_mired_c - s_mired_w) * u + e_w * (1.0f - u) + e_c * u;
        float lo = 0.0f, hi = 1.0f;
        for (int k = 0; k < 20; ++k) {          // mired falls as the cold share grows
            float mid = 0.5f * (lo + hi);
            if (mix_mired(mid) > m_t) lo = mid; else hi = mid;
        }
        s_share_tab[i] = 0.5f * (lo + hi);
    }
    s_share_tab[0] = 0.0f;
    s_share_tab[SHARE_N - 1] = 1.0f;
}

// Cold-bank luminance share for a CCT (after the correction table).
static float cold_share(float ct_k)
{
    if (!(ct_k > 0.0f)) {
        ct_k = 4000.0f;    // also catches NaN
    }
    float m = 1e6f / ct_k;
    if (s_cfg.cct_n >= 2) {
        // Table points are evenly spaced in mired from warm (index 0) to cold (n-1).
        float pos = (s_mired_w - m) / (s_mired_w - s_mired_c) * (float)(s_cfg.cct_n - 1);
        pos = clampf(pos, 0.0f, (float)(s_cfg.cct_n - 1));
        int i0 = (int)pos;
        if (i0 >= s_cfg.cct_n - 1) i0 = s_cfg.cct_n - 2;
        float f = pos - (float)i0;
        m += (float)s_cfg.cct_mired[i0] * (1.0f - f) + (float)s_cfg.cct_mired[i0 + 1] * f;
    }
    m = clampf(m, s_mired_c, s_mired_w);
    float pos = (s_mired_w - m) / (s_mired_w - s_mired_c) * (float)(SHARE_N - 1);
    pos = clampf(pos, 0.0f, (float)(SHARE_N - 1));
    int i0 = (int)pos;
    if (i0 >= SHARE_N - 1) i0 = SHARE_N - 2;
    float f = pos - (float)i0;
    return clampf(s_share_tab[i0] * (1.0f - f) + s_share_tab[i0 + 1] * f, 0.0f, 1.0f);
}

// Largest light L the caps allow at a cold share (both thresholds count when both lit).
static float lmax_for(float share)
{
    bool lc = share > 0.0f && s_g_cw > 0.0f;
    bool lw = share < 1.0f && s_g_ww > 0.0f;
    float ac = lc ? share * s_g_cw : 0.0f;
    float aw = lw ? (1.0f - share) * s_g_ww : 0.0f;
    if (ac + aw <= 0.0f) {
        return 0.0f;
    }
    float cap = (float)s_cfg.total_cap_pm / 1000.0f;
    float lm = (cap - (lc ? s_d0c : 0.0f) - (lw ? s_d0w : 0.0f)) / (ac + aw);
    if (lc) {
        float v = ((float)s_cfg.cw_cap_pm / 1000.0f - s_d0c) / ac;
        if (v < lm) lm = v;
    }
    if (lw) {
        float v = ((float)s_cfg.ww_cap_pm / 1000.0f - s_d0w) / aw;
        if (v < lm) lm = v;
    }
    return lm > 0.0f ? lm : 0.0f;
}

// Integer realisation of the duties dc, dw (0..1; 0 = channel off). Tries periods around
// period_us (nearest first) and keeps the one whose rounded on-times come closest to both
// duties, within the caps, never below a lit channel's threshold, and reproduced exactly by
// the SDK's float maths. Integer only (~300 candidates, well under 1 ms on the ESP8266).
static void realize(float dc, float dw, front_pwm_t *out)
{
    const uint32_t P = s_cfg.period_us;
    uint32_t win = P * s_cfg.period_win_pm / 1000u;
    if (win < 8u) {
        win = 8u;   // always allow a small nudge: the SDK's float maths loses 1 us on some pairs
    }
    const uint64_t tc = dc > 0.0f ? (uint64_t)(dc * Q24 + 0.5f) : 0;
    const uint64_t tw = dw > 0.0f ? (uint64_t)(dw * Q24 + 0.5f) : 0;
    const uint64_t t0c = (uint64_t)(s_d0c * Q24);
    const uint64_t t0w = (uint64_t)(s_d0w * Q24);
    const uint64_t one = 1ull << 24;
    uint32_t best_p = 0, best_a = 0, best_b = 0;
    uint64_t best_e = 0;
    for (uint32_t k = 0; k <= 2u * win; ++k) {
        uint32_t p = (k & 1u) ? P + (k + 1u) / 2u : P - k / 2u;
        if (p < 100u) {
            continue;
        }
        uint64_t xc = tc * p, xw = tw * p;           // target on-times, Q24 us
        uint32_t a = (uint32_t)((xc + (one >> 1)) >> 24);
        uint32_t b = (uint32_t)((xw + (one >> 1)) >> 24);
        // A lit channel never below its threshold (it would go dark).
        if (tc && (uint64_t)a * one < t0c * p) a++;
        if (tw && (uint64_t)b * one < t0w * p) b++;
        // Caps: rounding may not push past them; then try rounding down.
        for (int pass = 0; pass < 2; ++pass) {
            bool over = (uint64_t)(a + b) * 1000u > (uint64_t)p * s_cfg.total_cap_pm ||
                        (uint64_t)a * 1000u > (uint64_t)p * s_cfg.cw_cap_pm ||
                        (uint64_t)b * 1000u > (uint64_t)p * s_cfg.ww_cap_pm;
            if (!over) break;
            if (pass == 1) { a = 0xFFFFFFFFu; break; }
            a = (uint32_t)(xc >> 24);
            b = (uint32_t)(xw >> 24);
        }
        if (a == 0xFFFFFFFFu || a > p || b > p) {
            continue;
        }
        // Total light error counts most (keeps the scale monotonic); the per-channel
        // errors (colour) break ties. The difference of two nearly equal duties cannot be
        // finer than 1 / period, but their sum can.
        int64_t ec = (int64_t)((uint64_t)a * one) - (int64_t)xc;
        int64_t ew = (int64_t)((uint64_t)b * one) - (int64_t)xw;
        int64_t es = ec + ew;
        uint64_t e = 3u * (uint64_t)(es < 0 ? -es : es) + (uint64_t)(ec < 0 ? -ec : ec) +
                     (uint64_t)(ew < 0 ? -ew : ew);
        // Compare e / p against best_e / best_p (duty error) without dividing.
        if (best_p != 0 && e * best_p >= best_e * p) {
            continue;
        }
        if (lamp_hw_sdk_edge(p, a) != a || lamp_hw_sdk_edge(p, b) != b) {
            continue;
        }
        best_p = p; best_a = a; best_b = b; best_e = e;
        // Within ~0.002 us-equivalent at 1 kHz: good enough, stop.
        if (e * 100000u < (uint64_t)p * one) {
            break;
        }
    }
    if (best_p == 0) {
        // Not reachable with sane settings; fall back to plain truncation at period_us.
        best_p = P;
        best_a = (uint32_t)((tc * P) >> 24);
        best_b = (uint32_t)((tw * P) >> 24);
        uint32_t cap = P * s_cfg.total_cap_pm / 1000u;
        if (best_a + best_b > cap) { best_a = 0; best_b = 0; }
    }
    out->cw_us = best_a;
    out->ww_us = best_b;
    out->period_us = best_p;
}

// Knee weight: 0 below knee_lo_pm (warm only), 1 from knee_hi_pm (requested CCT),
// smoothstep between (monotonic).
static float knee_w(float pm)
{
    float lo = (float)s_cfg.knee_lo_pm, hi = (float)s_cfg.knee_hi_pm;
    if (hi <= lo) {
        return pm >= hi ? 1.0f : 0.0f;
    }
    float t = clampf((pm - lo) / (hi - lo), 0.0f, 1.0f);
    return t * t * (3.0f - 2.0f * t);
}

void lamp_hw_front_reset_state(void)
{
    s_c_on = false;
    s_w_on = false;
}

void lamp_hw_front_target(float pm, float ct_k, float *dc_out, float *dw_out)
{
    *dc_out = 0.0f;
    *dw_out = 0.0f;
    if (!(pm >= 0.5f)) {   // also catches NaN
        lamp_hw_front_reset_state();
        return;
    }
    if (pm > (float)FRONT_PM_MAX) {
        pm = (float)FRONT_PM_MAX;
    }
    float g_c = s_g_cw, g_w = s_g_ww;
    if (g_c <= 0.0f && g_w <= 0.0f) {
        return;
    }
    float share = cold_share(ct_k);
    if (g_c <= 0.0f) share = 0.0f;
    if (g_w <= 0.0f) share = 1.0f;
    s_last_share = share;

    // Low end: the cold share is scaled by the knee weight (warm only at the bottom).
    float s1 = share, se = share;
    if (g_w > 0.0f) {
        s1 = share * knee_w(1.0f);
        se = share * knee_w(pm);
    }

    // Light curve. Lmin puts the dominant bank at permille 1 floor_us above its threshold.
    float a1c = s1 * g_c, a1w = (1.0f - s1) * g_w;
    float amax = a1c > a1w ? a1c : a1w;
    if (amax <= 0.0f) {
        return;
    }
    float l_max = s_cfg.lum_norm ? s_lmax_norm : lmax_for(share);
    float l_cap = lmax_for(share);
    if (l_max > l_cap) l_max = l_cap;
    float l_min = s_floor / amax;
    if (l_min > l_max) l_min = l_max;
    float x = clampf((pm - 1.0f) / (float)(FRONT_PM_MAX - 1), 0.0f, 1.0f);
    float l = l_min + (l_max - l_min) * powf(x, GAMMA);

    // Split between the banks (light units), then gate: a bank runs next to the other only
    // with at least split_on above its threshold (split_off once on), otherwise the other
    // bank carries all the light. Total light is unchanged by the gating.
    float lc = se * l, lw = (1.0f - se) * l;
    float e_on = (float)s_cfg.split_on_cus / 100000.0f, e_off = (float)s_cfg.split_off_cus / 100000.0f;
    // If the warm bank belongs to the requested mix at full light (its part reaches
    // split_on there), it never leaves on the way up: through the knee its part would dip
    // and later rise again, which would switch it off and on. Hold it at split_on instead
    // (slightly warmer than requested until its own part is larger).
    if (g_w > 0.0f && share < 1.0f && (1.0f - share) * l_max * g_w >= e_on) {
        float lw_hold = e_on / g_w;
        if (lw < lw_hold) {
            lw = l < lw_hold ? l : lw_hold;
            lc = l - lw;
        }
    }
    bool c_ok = g_c > 0.0f && lc * g_c >= (s_c_on ? e_off : e_on);
    bool w_ok = g_w > 0.0f && lw * g_w >= (s_w_on ? e_off : e_on);
    if (c_ok && w_ok) {
        // both run
    } else if (c_ok && lc >= lw) {
        lc += lw; lw = 0.0f;
    } else if (w_ok && lw >= lc) {
        lw += lc; lc = 0.0f;
    } else {
        // Neither part is large enough on its own merit (or the minor one is): one bank
        // carries everything. Keep the bank that is already sole unless clearly outvoted.
        bool cold;
        if (g_c <= 0.0f) cold = false;
        else if (g_w <= 0.0f) cold = true;
        else if (s_c_on && !s_w_on) cold = lc > 0.4f * l;
        else if (s_w_on && !s_c_on) cold = lc > 0.6f * l;
        else cold = lc > lw;
        if (cold) { lc = l; lw = 0.0f; } else { lw = l; lc = 0.0f; }
    }
    s_c_on = lc > 0.0f;
    s_w_on = lw > 0.0f;
    s_eff_share = l > 0.0f ? lc / l : 0.0f;

    float dc = lc > 0.0f ? s_d0c + lc * g_c : 0.0f;
    float dw = lw > 0.0f ? s_d0w + lw * g_w : 0.0f;
    // Caps (only reachable if the gating moved light near the top): scale the light parts.
    float cap = (float)s_cfg.total_cap_pm / 1000.0f;
    float cwc = (float)s_cfg.cw_cap_pm / 1000.0f, wwc = (float)s_cfg.ww_cap_pm / 1000.0f;
    if (dc > cwc) dc = cwc;
    if (dw > wwc) dw = wwc;
    if (dc + dw > cap) {
        float base = (dc > 0.0f ? s_d0c : 0.0f) + (dw > 0.0f ? s_d0w : 0.0f);
        float k = (cap - base) / (dc + dw - base);
        if (dc > 0.0f) dc = s_d0c + (dc - s_d0c) * k;
        if (dw > 0.0f) dw = s_d0w + (dw - s_d0w) * k;
    }
    *dc_out = dc;
    *dw_out = dw;
}

uint32_t lamp_hw_eff_ct_k(void)
{
    // Invert the share table (monotonic in mired) for the effective cold share.
    float sh = s_eff_share;
    int i = 0;
    while (i < SHARE_N - 2 && s_share_tab[i + 1] < sh) i++;
    float d = s_share_tab[i + 1] - s_share_tab[i];
    float f = d > 0.0f ? clampf((sh - s_share_tab[i]) / d, 0.0f, 1.0f) : 0.0f;
    float u = ((float)i + f) / (float)(SHARE_N - 1);
    float m = s_mired_w + (s_mired_c - s_mired_w) * u;
    return (uint32_t)(1e6f / m + 0.5f);
}

void lamp_hw_front_compute(float pm, float ct_k, front_pwm_t *out)
{
    float dc, dw;
    lamp_hw_front_target(pm, ct_k, &dc, &dw);
    out->cw_us = 0;
    out->ww_us = 0;
    out->period_us = s_cfg.period_us;
    if (dc <= 0.0f && dw <= 0.0f) {
        return;
    }
    realize(dc, dw, out);
}

static void hw_apply(const front_pwm_t *pwm, int64_t now)
{
    uint32_t duties[2] = {pwm->cw_us, pwm->ww_us};
    if (pwm->period_us != s_applied.period_us) {
        pwm_set_period(pwm->period_us);
    }
    pwm_set_duties(duties);
    pwm_start();
    s_applied = *pwm;
    s_last_apply_us = now;
}

// pwm_start() silently drops an update while the previous one has not been picked up at a
// period boundary yet, so leave two of the longer periods between updates.
static bool sdk_ready(const front_pwm_t *pwm, int64_t now)
{
    uint32_t pmax = pwm->period_us > s_applied.period_us ? pwm->period_us : s_applied.period_us;
    return (now - s_last_apply_us) >= (int64_t)(2u * pmax + 500u);
}

front_apply_t lamp_hw_front_apply(const front_pwm_t *pwm, int64_t now)
{
    if (!s_inited) {
        return FRONT_APPLY_OK;   // PWM never came up: nothing to retry
    }
    bool target_lit = (pwm->cw_us | pwm->ww_us) != 0;
    if (s_kick_until_us != 0) {
        if (target_lit && now < s_kick_until_us) {
            return FRONT_APPLY_KICK;
        }
        s_kick_until_us = 0;     // kick over (or switched off during it)
    }
    if (pwm->cw_us == s_applied.cw_us && pwm->ww_us == s_applied.ww_us &&
        pwm->period_us == s_applied.period_us) {
        return FRONT_APPLY_OK;
    }
    if (!sdk_ready(pwm, now)) {
        return FRONT_APPLY_DEFER;
    }
    bool was_dark = (s_applied.cw_us | s_applied.ww_us) == 0;
    if (s_cfg.kick_ms > 0 && was_dark && target_lit) {
        // Kick only when a lit channel would run below kick_us per 1 ms.
        uint32_t k = s_cfg.kick_us;
        bool low = false;
        if (pwm->cw_us && (uint64_t)pwm->cw_us * 1000u < (uint64_t)k * pwm->period_us) low = true;
        if (pwm->ww_us && (uint64_t)pwm->ww_us * 1000u < (uint64_t)k * pwm->period_us) low = true;
        if (low) {
            uint32_t cap = 1000u * s_cfg.total_cap_pm / 1000u;
            uint32_t lit = (pwm->cw_us ? 1u : 0u) + (pwm->ww_us ? 1u : 0u);
            if (k * lit > cap) k = cap / lit;
            front_pwm_t kp = {pwm->cw_us ? k : 0, pwm->ww_us ? k : 0, 1000u};
            hw_apply(&kp, now);
            s_kick_until_us = now + (int64_t)s_cfg.kick_ms * 1000;
            s_kicks++;
            return FRONT_APPLY_KICK;
        }
    }
    hw_apply(pwm, now);
    return FRONT_APPLY_OK;
}

front_apply_t lamp_hw_front_apply_raw(const front_pwm_t *pwm, int64_t now)
{
    if (!s_inited) {
        return FRONT_APPLY_OK;
    }
    s_kick_until_us = 0;
    if (pwm->cw_us == s_applied.cw_us && pwm->ww_us == s_applied.ww_us &&
        pwm->period_us == s_applied.period_us) {
        return FRONT_APPLY_OK;
    }
    if (!sdk_ready(pwm, now)) {
        return FRONT_APPLY_DEFER;
    }
    hw_apply(pwm, now);
    return FRONT_APPLY_OK;
}

void lamp_hw_front_get_applied(front_pwm_t *out) { *out = s_applied; }
bool lamp_hw_front_lit(void) { return (s_applied.cw_us | s_applied.ww_us) != 0; }
bool lamp_hw_kick_active(void) { return s_kick_until_us != 0; }
uint32_t lamp_hw_kicks(void) { return s_kicks; }
uint32_t lamp_hw_last_share_cw_m(void) { return (uint32_t)(s_last_share * 1000.0f + 0.5f); }

esp_err_t lamp_hw_init(void)
{
    if (s_inited) {
        return ESP_OK;
    }
    front_cfg_t def;
    lamp_hw_cfg_defaults(&def);
    lamp_hw_set_cfg(&def);

    // Rail stays off until something is lit.
    gpio_config_t io = {
        .pin_bit_mask = (1ULL << PIN_POWER_EN),
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    esp_err_t err = gpio_config(&io);
    if (err != ESP_OK) {
        return err;
    }
    gpio_set_level(PIN_POWER_EN, 0);
    s_rail_on = false;

    const uint32_t pins[2] = {PIN_PWM_CW, PIN_PWM_WW};
    uint32_t duties[2] = {0, 0};
    float phases[2] = {0.0f, 0.0f};

    err = pwm_init(s_cfg.period_us, duties, 2, pins);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "pwm_init failed: %d", err);
        return err;
    }
    pwm_set_phases(phases);
    pwm_start();
    s_last_apply_us = mono_us();
    s_applied.period_us = s_cfg.period_us;

    s_inited = true;
    ESP_LOGI(TAG, "Front PWM ready (CW=GPIO%d, WW=GPIO%d, EN=GPIO%d, period %u us, d0 %u/%u cus)",
             PIN_PWM_CW, PIN_PWM_WW, PIN_POWER_EN, (unsigned)s_cfg.period_us,
             (unsigned)s_cfg.d0_cw_cus, (unsigned)s_cfg.d0_ww_cus);
    return ESP_OK;
}

void lamp_hw_set_rail(bool on)
{
    if (on == s_rail_on) {
        return;
    }
    gpio_set_level(PIN_POWER_EN, on ? 1 : 0);
    s_rail_on = on;
    if (on && s_cfg.rail_settle_us > 0) {
        // Supply settle before the first frame / PWM pulse (tick-safe busy wait, <= 20 ms).
        cyc_delay_us(s_cfg.rail_settle_us > RAIL_SETTLE_MAX ? RAIL_SETTLE_MAX : s_cfg.rail_settle_us);
    }
}

bool lamp_hw_power_rail_on(void) { return s_rail_on; }
