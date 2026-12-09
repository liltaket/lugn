#include "color.h"

#include <math.h>
#include <string.h>

#define SHARE_N 33

static float clampf(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }
static uint32_t clampu(uint32_t v, uint32_t lo, uint32_t hi) { return v < lo ? lo : (v > hi ? hi : v); }

void color_cal_defaults(color_cal_t *c)
{
    memset(c, 0, sizeof(*c));
    c->period_cnt = 13000;            // 2 kHz at 26 MHz
    for (int i = 0; i < CH_N; ++i) {
        c->d0_cnt[i] = 0;             // unknown until calibrated on the strip
        c->cap_pm[i] = 1000;
    }
    c->total_cap_pm = 2000;
    c->floor_cnt = 13;
    c->split_on_cnt = 20;
    c->split_off_cnt = 10;
    c->gamma_c = 220;
    c->wb_m[0] = c->wb_m[1] = c->wb_m[2] = 1000;
    c->lum_cw_m = 1000;
    c->lum_ww_m = 1000;
    c->cold_k = 6500;
    c->warm_k = 2700;
    c->lum_norm = 1;
    c->knee_lo_pm = 0;
    c->knee_hi_pm = 0;
    c->blend_pm = 0;
    c->blend_k = 4000;
    c->blend_gain_m = 1000;
}

void color_cal_sanitize(color_cal_t *c)
{
    c->period_cnt = clampu(c->period_cnt, 2600, 65000);
    for (int i = 0; i < CH_N; ++i) {
        c->cap_pm[i] = (uint16_t)clampu(c->cap_pm[i], 0, 1000);
        uint32_t cap = c->period_cnt * c->cap_pm[i] / 1000u;
        // The threshold must leave room for light below the cap.
        c->d0_cnt[i] = (uint16_t)clampu(c->d0_cnt[i], 0, cap > 1u ? cap - 1u : 0u);
    }
    c->total_cap_pm = (uint16_t)clampu(c->total_cap_pm, 100, 5000);
    c->floor_cnt = (uint16_t)clampu(c->floor_cnt, 1, 2000);
    c->split_on_cnt = (uint16_t)clampu(c->split_on_cnt, 0, 2000);
    c->split_off_cnt = (uint16_t)clampu(c->split_off_cnt, 0, c->split_on_cnt);
    c->gamma_c = (uint16_t)clampu(c->gamma_c, 100, 400);
    for (int i = 0; i < 3; ++i) c->wb_m[i] = (uint16_t)clampu(c->wb_m[i], 0, 1000);
    c->lum_cw_m = (uint16_t)clampu(c->lum_cw_m, 1, 4000);
    c->lum_ww_m = (uint16_t)clampu(c->lum_ww_m, 1, 4000);
    c->warm_k = (uint16_t)clampu(c->warm_k, 1700, 10000);
    c->cold_k = (uint16_t)clampu(c->cold_k, 2000, 20000);
    if (c->cold_k < c->warm_k + 300) c->cold_k = (uint16_t)(c->warm_k + 300);
    c->lum_norm = c->lum_norm ? 1 : 0;
    c->knee_lo_pm = (uint16_t)clampu(c->knee_lo_pm, 0, 1000);
    c->knee_hi_pm = (uint16_t)clampu(c->knee_hi_pm, c->knee_lo_pm, 1000);
    c->blend_pm = (uint16_t)clampu(c->blend_pm, 0, 1000);
    c->blend_k = (uint16_t)clampu(c->blend_k, 1000, 20000);
    c->blend_gain_m = (uint16_t)clampu(c->blend_gain_m, 0, 4000);
}

// Planckian locus in CIE 1931 xy (Kim et al. cubic spline, 1667..25000 K).
static void planck_xy(float t, float *x, float *y)
{
    t = clampf(t, 1667.0f, 25000.0f);
    float i1 = 1000.0f / t, i2 = i1 * i1, i3 = i2 * i1;
    float xc = t <= 4000.0f ? -0.2661239f * i3 - 0.2343589f * i2 + 0.8776956f * i1 + 0.179910f
                            : -3.0258469f * i3 + 2.1070379f * i2 + 0.2226347f * i1 + 0.240390f;
    float x2 = xc * xc, x3 = x2 * xc, yc;
    if (t <= 2222.0f) yc = -1.1063814f * x3 - 1.34811020f * x2 + 2.18555832f * xc - 0.20219683f;
    else if (t <= 4000.0f) yc = -0.9549476f * x3 - 1.37418593f * x2 + 2.09137015f * xc - 0.16748867f;
    else yc = 3.0817580f * x3 - 5.87338670f * x2 + 3.75112997f * xc - 0.37001483f;
    *x = xc;
    *y = yc;
}

// Mired of an additive mix with cold luminance share sh (McCamy's CCT approximation).
static float mix_mired(float xc, float yc, float xw, float yw, float sh)
{
    float X = sh * xc / yc + (1.0f - sh) * xw / yw;
    float Z = sh * (1.0f - xc - yc) / yc + (1.0f - sh) * (1.0f - xw - yw) / yw;
    float S = X + 1.0f + Z;
    float x = X / S, y = 1.0f / S;
    float den = 0.1858f - y;
    if (den > -0.001f && den < 0.001f) den = -0.001f;
    float n = (x - 0.3320f) / den;
    float t = ((449.0f * n + 3525.0f) * n + 6823.3f) * n + 5520.33f;
    if (t < 1000.0f) t = 1000.0f;
    return 1e6f / t;
}

static void build_share_table(color_t *s)
{
    float xc, yc, xw, yw;
    planck_xy((float)s->cal.cold_k, &xc, &yc);
    planck_xy((float)s->cal.warm_k, &xw, &yw);
    s->mired_c = 1e6f / (float)s->cal.cold_k;
    s->mired_w = 1e6f / (float)s->cal.warm_k;
    // McCamy's own error at the two white points is spread linearly across the range, so
    // the table ends exactly at share 0 and 1.
    float e_w = mix_mired(xc, yc, xw, yw, 0.0f) - s->mired_w;
    float e_c = mix_mired(xc, yc, xw, yw, 1.0f) - s->mired_c;
    for (int i = 0; i < SHARE_N; ++i) {
        float u = (float)i / (float)(SHARE_N - 1);
        float m_t = s->mired_w + (s->mired_c - s->mired_w) * u + e_w * (1.0f - u) + e_c * u;
        float lo = 0.0f, hi = 1.0f;
        for (int k = 0; k < 20; ++k) {
            float mid = 0.5f * (lo + hi);
            if (mix_mired(xc, yc, xw, yw, mid) > m_t) lo = mid; else hi = mid;
        }
        s->share_tab[i] = 0.5f * (lo + hi);
    }
    s->share_tab[0] = 0.0f;
    s->share_tab[SHARE_N - 1] = 1.0f;
    s->tab_cold = s->cal.cold_k;
    s->tab_warm = s->cal.warm_k;
}

void color_set_cal(color_t *s, const color_cal_t *cal)
{
    s->cal = *cal;
    color_cal_sanitize(&s->cal);
    if (s->tab_cold != s->cal.cold_k || s->tab_warm != s->cal.warm_k) {
        build_share_table(s);
    }
}

void color_reset_state(color_t *s)
{
    memset(s->on, 0, sizeof(s->on));
}

void color_init(color_t *s, const color_cal_t *cal)
{
    memset(s, 0, sizeof(*s));
    color_set_cal(s, cal);
}

float color_cold_share(const color_t *s, float ct_k)
{
    if (!(ct_k > 0.0f)) ct_k = 4000.0f;    // also NaN
    float m = clampf(1e6f / ct_k, s->mired_c, s->mired_w);
    float pos = (s->mired_w - m) / (s->mired_w - s->mired_c) * (float)(SHARE_N - 1);
    pos = clampf(pos, 0.0f, (float)(SHARE_N - 1));
    int i0 = (int)pos;
    if (i0 >= SHARE_N - 1) i0 = SHARE_N - 2;
    float f = pos - (float)i0;
    return clampf(s->share_tab[i0] * (1.0f - f) + s->share_tab[i0 + 1] * f, 0.0f, 1.0f);
}

static float knee_w(const color_cal_t *c, float pm)
{
    float lo = (float)c->knee_lo_pm, hi = (float)c->knee_hi_pm;
    if (hi <= 0.0f) return 1.0f;               // knee off
    if (hi <= lo) return pm >= hi ? 1.0f : 0.0f;
    float t = clampf((pm - lo) / (hi - lo), 0.0f, 1.0f);
    return t * t * (3.0f - 2.0f * t);
}

// Drives of the two white channels for white light of cold share sh (largest drive 1;
// with lum_norm scaled so every share gives the same light).
static void white_pair(const color_t *s, float sh, float *dc, float *dw)
{
    float Lc = (float)s->cal.lum_cw_m / 1000.0f, Lw = (float)s->cal.lum_ww_m / 1000.0f;
    float c = sh / Lc, w = (1.0f - sh) / Lw;
    float mx = c > w ? c : w;
    if (mx <= 0.0f) { *dc = *dw = 0.0f; return; }
    float k = 1.0f / mx;                       // full light at this share: k
    if (s->cal.lum_norm) {
        float lmin = Lc < Lw ? Lc : Lw;        // the share with the least full light
        k = lmin;
    }
    *dc = c * k;
    *dw = w * k;
}

void color_dir_white(const color_t *s, float pm, float ct_k, float dir[CH_N])
{
    memset(dir, 0, sizeof(float) * CH_N);
    float sh = color_cold_share(s, ct_k) * knee_w(&s->cal, pm);
    white_pair(s, sh, &dir[CH_CW], &dir[CH_WW]);
}

void color_dir_rgb(const color_t *s, const float rgb_lin[3], float dir[CH_N])
{
    memset(dir, 0, sizeof(float) * CH_N);
    float v[3], mx = 0.0f;
    for (int i = 0; i < 3; ++i) {
        v[i] = clampf(rgb_lin[i], 0.0f, 1.0f) * (float)s->cal.wb_m[i] / 1000.0f;
        if (v[i] > mx) mx = v[i];
    }
    if (mx <= 0.0f) return;
    for (int i = 0; i < 3; ++i) v[i] /= mx;
    if (s->cal.blend_pm > 0) {
        float w = v[0] < v[1] ? v[0] : v[1];
        if (v[2] < w) w = v[2];
        w *= (float)s->cal.blend_pm / 1000.0f;
        float dc, dw;
        white_pair(s, color_cold_share(s, (float)s->cal.blend_k), &dc, &dw);
        float g = w * (float)s->cal.blend_gain_m / 1000.0f;
        dir[CH_CW] = dc * g;
        dir[CH_WW] = dw * g;
        for (int i = 0; i < 3; ++i) v[i] -= w;
    }
    for (int i = 0; i < 3; ++i) dir[i] = v[i];
    mx = 0.0f;
    for (int i = 0; i < CH_N; ++i) if (dir[i] > mx) mx = dir[i];
    if (mx > 0.0f) for (int i = 0; i < CH_N; ++i) dir[i] /= mx;
}

static float span_cnt(const color_cal_t *c, int ch)
{
    float cap = (float)c->period_cnt * (float)c->cap_pm[ch] / 1000.0f;
    float sp = cap - (float)c->d0_cnt[ch];
    return sp > 0.0f ? sp : 0.0f;
}

// Drives (0..1) -> counts, with split gating and the total cap.
static void finish(color_t *s, float *drive, color_out_t *out)
{
    const color_cal_t *c = &s->cal;
    int dom = -1;
    float best = 0.0f;
    for (int i = 0; i < CH_N; ++i) {
        drive[i] = clampf(drive[i], 0.0f, 1.0f);
        float x = drive[i] * span_cnt(c, i);
        if (drive[i] > 0.0f && x > best) { best = x; dom = i; }
    }
    // Split gating: weak minor channels are dropped (white light moves to the other white).
    for (int i = 0; i < CH_N; ++i) {
        if (i == dom || drive[i] <= 0.0f) continue;
        float x = drive[i] * span_cnt(c, i);
        float need = s->on[i] ? (float)c->split_off_cnt : (float)c->split_on_cnt;
        if (x >= need) continue;
        if (i == CH_CW || i == CH_WW) {
            int o = i == CH_CW ? CH_WW : CH_CW;
            float Li = (float)(i == CH_CW ? c->lum_cw_m : c->lum_ww_m);
            float Lo = (float)(o == CH_CW ? c->lum_cw_m : c->lum_ww_m);
            if (drive[o] > 0.0f || o == dom) drive[o] = clampf(drive[o] + drive[i] * Li / Lo, 0.0f, 1.0f);
        }
        drive[i] = 0.0f;
    }
    // Counts and the total cap (only the part above the thresholds scales).
    float sum = 0.0f, base = 0.0f;
    for (int i = 0; i < CH_N; ++i) {
        out->cnt[i] = drive[i] > 0.0f ? (float)c->d0_cnt[i] + drive[i] * span_cnt(c, i) : 0.0f;
        sum += out->cnt[i];
        if (drive[i] > 0.0f) base += (float)c->d0_cnt[i];
    }
    float cap = (float)c->period_cnt * (float)c->total_cap_pm / 1000.0f;
    out->limited = false;
    if (sum > cap && sum > base) {
        float k = (cap - base) / (sum - base);
        if (k < 0.0f) k = 0.0f;
        for (int i = 0; i < CH_N; ++i) {
            if (drive[i] <= 0.0f) continue;
            drive[i] *= k;
            out->cnt[i] = (float)c->d0_cnt[i] + drive[i] * span_cnt(c, i);
        }
        out->limited = true;
    }
    for (int i = 0; i < CH_N; ++i) {
        out->drive[i] = drive[i];
        s->on[i] = drive[i] > 0.0f;
    }
    float lc = drive[CH_CW] * (float)c->lum_cw_m, lw = drive[CH_WW] * (float)c->lum_ww_m;
    out->eff_share = (lc + lw) > 0.0f ? lc / (lc + lw) : 0.0f;
}

bool color_scale(const color_t *s, const float dir[CH_N], float pm, float drive[CH_N])
{
    memset(drive, 0, sizeof(float) * CH_N);
    if (!(pm >= 0.5f)) return false;   // also NaN
    if (pm > (float)COLOR_PM_MAX) pm = (float)COLOR_PM_MAX;
    // The dominant channel (in counts above threshold at full) sets the floor.
    float dmax = 0.0f;
    for (int i = 0; i < CH_N; ++i) {
        float x = clampf(dir[i], 0.0f, 1.0f) * span_cnt(&s->cal, i);
        if (x > dmax) dmax = x;
    }
    if (dmax <= 0.0f) return false;
    float smin = clampf((float)s->cal.floor_cnt / dmax, 0.0f, 1.0f);
    float x = clampf((pm - 1.0f) / (float)(COLOR_PM_MAX - 1), 0.0f, 1.0f);
    float g = (float)s->cal.gamma_c / 100.0f;
    float sc = smin + (1.0f - smin) * powf(x, g);
    for (int i = 0; i < CH_N; ++i) drive[i] = clampf(dir[i], 0.0f, 1.0f) * sc;
    return true;
}

void color_finish(color_t *s, const float in[CH_N], color_out_t *out)
{
    float drive[CH_N];
    memset(out, 0, sizeof(*out));
    bool any = false;
    for (int i = 0; i < CH_N; ++i) {
        drive[i] = in[i] > 0.0f ? (in[i] < 1.0f ? in[i] : 1.0f) : 0.0f;   // NaN -> 0
        if (drive[i] > 0.0f) any = true;
    }
    if (!any) {
        color_reset_state(s);
        return;
    }
    finish(s, drive, out);
}

void color_render(color_t *s, const float dir[CH_N], float pm, color_out_t *out)
{
    float drive[CH_N];
    color_scale(s, dir, pm, drive);
    color_finish(s, drive, out);
}

// A table: the BK7231N has no FPU, and a strip frame needs 120 of these.
float color_srgb8_to_lin(uint8_t v)
{
    static float lut[256];
    static bool ready = false;
    if (!ready) {
        for (int i = 0; i < 256; ++i) lut[i] = powf((float)i / 255.0f, 2.2f);
        ready = true;
    }
    return lut[v];
}
