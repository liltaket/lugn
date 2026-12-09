#include "lamp.h"

#include <math.h>
#include <string.h>
#include "stream_arb.h"

#define TWO_PI 6.2831853f
#define ENC_GAMMA 2.2f

static float clampf(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }

void lamp_cfg_defaults(lamp_cfg_t *c)
{
    c->stream_max_pm = 1000;
    c->stream_tau_ms = 0;
    c->default_ms = 500;
    c->default_curve = FADE_SMOOTHER;
}

void lamp_init(lamp_t *l, const color_cal_t *cal, const quant_cfg_t *q, const lamp_cfg_t *cfg)
{
    memset(l, 0, sizeof(*l));
    l->cfg = *cfg;
    if (l->cfg.default_curve >= FADE_CURVE_COUNT) l->cfg.default_curve = FADE_SMOOTHER;
    if (l->cfg.stream_max_pm > 1000) l->cfg.stream_max_pm = 1000;
    color_init(&l->color, cal);
    quant_init(&l->quant, q);
    l->base = LAMP_BASE_WHITE;
    l->pm_set = 500;
    l->ct_set = 4000;
    fade_set(&l->f_pm, 0.0f);
    fade_set(&l->f_mired, 1e6f / 4000.0f);
    for (int i = 0; i < 3; ++i) {
        l->rgb_set[i] = 65535;
        fade_set(&l->f_rgb[i], 1.0f);
    }
    for (int i = 0; i < CH_N; ++i) fade_set(&l->f_raw[i], 0.0f);
    fade_set(&l->f_xf, 1.0f);
    l->fx_rng = 0x2545F491u;
}

void lamp_set_cal(lamp_t *l, const color_cal_t *cal)
{
    color_set_cal(&l->color, cal);
}

void lamp_set_prefer(lamp_t *l, uint32_t src) { l->prefer_src = src; }

static uint32_t rng_next(lamp_t *l)
{
    l->fx_rng = l->fx_rng * 1664525u + 1013904223u;
    return l->fx_rng >> 8;
}

static float fx_phase(const lamp_t *l, int64_t now)
{
    int64_t p = (int64_t)l->fx_period_ms * 1000;
    if (p <= 0) return 0.0f;
    int64_t dt = now - l->fx_t0_us;
    if (dt < 0) dt = 0;
    return (float)(dt % p) / (float)p;
}

// Brightness factor (perceptual, 0..1) of the running effect.
static float fx_pm_factor(const lamp_t *l, int64_t now)
{
    float d = (float)l->fx_depth_pm / 1000.0f;
    switch (l->fx) {
    case LAMP_FX_BREATHE:
        return 1.0f - d * (0.5f - 0.5f * cosf(TWO_PI * fx_phase(l, now)));
    case LAMP_FX_CANDLE:
        return 1.0f - d * l->fx_noise;
    default:
        return 1.0f;
    }
}

// Linear RGB of the hue effect at `now` (saturation = depth).
static void fx_hue_rgb(const lamp_t *l, int64_t now, float rgb[3])
{
    float h = fx_phase(l, now) * 6.0f;
    int k = (int)h;
    float f = h - (float)k;
    float v[3];
    switch (k % 6) {
    case 0: v[0] = 1; v[1] = f; v[2] = 0; break;
    case 1: v[0] = 1 - f; v[1] = 1; v[2] = 0; break;
    case 2: v[0] = 0; v[1] = 1; v[2] = f; break;
    case 3: v[0] = 0; v[1] = 1 - f; v[2] = 1; break;
    case 4: v[0] = f; v[1] = 0; v[2] = 1; break;
    default: v[0] = 1; v[1] = 0; v[2] = 1 - f; break;
    }
    float s = (float)l->fx_depth_pm / 1000.0f;
    for (int i = 0; i < 3; ++i) rgb[i] = powf(1.0f - s * (1.0f - v[i]), ENC_GAMMA);
}

// Drives of the base path at `now` (no side effects).
static void base_drive(const lamp_t *l, int64_t now, float drive[CH_N])
{
    float fxk = fx_pm_factor(l, now);
    if (l->base == LAMP_BASE_RAW) {
        float k = fxk < 1.0f ? powf(clampf(fxk, 0.0f, 1.0f), ENC_GAMMA) : 1.0f;
        for (int i = 0; i < CH_N; ++i) drive[i] = clampf(fade_value(&l->f_raw[i], now), 0.0f, 1.0f) * k;
        return;
    }
    float pm = fade_value(&l->f_pm, now) * fxk;
    float dir[CH_N];
    if (l->fx == LAMP_FX_HUE) {
        float rgb[3];
        fx_hue_rgb(l, now, rgb);
        color_dir_rgb(&l->color, rgb, dir);
    } else if (l->base == LAMP_BASE_COLOR) {
        float rgb[3];
        for (int i = 0; i < 3; ++i) rgb[i] = powf(clampf(fade_value(&l->f_rgb[i], now), 0.0f, 1.0f), ENC_GAMMA);
        color_dir_rgb(&l->color, rgb, dir);
    } else {
        float mired = fade_value(&l->f_mired, now);
        float ct = mired > 1.0f ? 1e6f / mired : 4000.0f;
        if (l->fx == LAMP_FX_CANDLE) ct -= 400.0f * (float)l->fx_depth_pm / 1000.0f * l->fx_noise;
        color_dir_white(&l->color, pm, ct, dir);
    }
    color_scale(&l->color, dir, pm, drive);
}

static bool stream_is_live(const lamp_t *l, int64_t now)
{
    return l->stream_live && now < l->stream_expire_us;
}

// The blended output drives at `now` (no side effects).
static void compose(const lamp_t *l, int64_t now, float drive[CH_N])
{
    if (l->stream_live) {
        memcpy(drive, l->stream_y, sizeof(float) * CH_N);
    } else {
        base_drive(l, now, drive);
    }
    if (fade_active(&l->f_xf, now)) {
        float w = clampf(fade_value(&l->f_xf, now), 0.0f, 1.0f);
        for (int i = 0; i < CH_N; ++i) drive[i] = l->xf_from[i] + (drive[i] - l->xf_from[i]) * w;
    }
}

// Cross-fade the output from what it shows now to whatever comes next.
static void start_xfade(lamp_t *l, uint32_t ms, uint8_t curve, int64_t now)
{
    if (ms == 0) {
        fade_set(&l->f_xf, 1.0f);
        return;
    }
    compose(l, now, l->xf_from);
    fade_set(&l->f_xf, 0.0f);
    fade_to(&l->f_xf, 1.0f, ms, curve, now);
}

static void end_stream(lamp_t *l, uint32_t ms, int64_t now)
{
    if (!l->stream_live) return;
    start_xfade(l, ms, FADE_SMOOTHER, now);   // from the last stream frame
    l->stream_live = false;
    l->stream_src = 0;
}

static void stop_fx(lamp_t *l, uint32_t ms, uint8_t curve, int64_t now)
{
    if (l->fx == LAMP_FX_NONE) return;
    start_xfade(l, ms, curve, now);
    l->fx = LAMP_FX_NONE;
}

static void set_base(lamp_t *l, uint8_t base, uint32_t ms, uint8_t curve, int64_t now)
{
    if (l->base == base) return;
    start_xfade(l, ms, curve, now);
    l->base = base;
}

uint8_t lamp_cmd(lamp_t *l, const lamp_cmd_t *c, int64_t now)
{
    uint32_t ms = c->ms == LAMP_MS_DEFAULT ? l->cfg.default_ms : c->ms;
    uint8_t curve = c->curve == LAMP_CURVE_DEFAULT ? l->cfg.default_curve : c->curve;
    if (curve >= FADE_CURVE_COUNT) return 4;
    const color_cal_t *cal = &l->color.cal;
    switch (c->type) {
    case LAMP_CMD_WHITE:
    case LAMP_CMD_COLOR: {
        bool on = (c->flags & LAMP_F_ON) != 0;
        if (c->type == LAMP_CMD_COLOR && !(c->rgb[0] | c->rgb[1] | c->rgb[2])) return 4;
        if (!(c->flags & 0x80)) stop_fx(l, ms, curve, now);
        uint8_t base = c->type == LAMP_CMD_WHITE ? LAMP_BASE_WHITE : LAMP_BASE_COLOR;
        bool switching = l->base != base;
        if (switching && l->base == LAMP_BASE_RAW) {
            // The raw path keeps its own level; the new path starts from dark.
            fade_set(&l->f_pm, 0.0f);
        }
        set_base(l, base, ms, curve, now);
        if (c->flags & LAMP_F_BRIGHT) {
            if (c->pm == 0) on = false;
            else l->pm_set = c->pm > COLOR_PM_MAX ? COLOR_PM_MAX : c->pm;
        }
        if (c->type == LAMP_CMD_WHITE && (c->flags & LAMP_F_CT)) {
            uint16_t ct = c->ct_k;
            if (ct < cal->warm_k) ct = cal->warm_k;
            if (ct > cal->cold_k) ct = cal->cold_k;
            l->ct_set = ct;
            if (switching) fade_set(&l->f_mired, 1e6f / (float)ct);
            else fade_to(&l->f_mired, 1e6f / (float)ct, ms, curve, now);
        }
        if (c->type == LAMP_CMD_COLOR) {
            float mx = 0.0f;
            for (int i = 0; i < 3; ++i) {
                l->rgb_set[i] = c->rgb[i];
                if ((float)c->rgb[i] > mx) mx = (float)c->rgb[i];
            }
            for (int i = 0; i < 3; ++i) {
                float enc = powf((float)c->rgb[i] / mx, 1.0f / ENC_GAMMA);
                if (switching) fade_set(&l->f_rgb[i], enc);
                else fade_to(&l->f_rgb[i], enc, ms, curve, now);
            }
        }
        l->on = on;
        fade_to(&l->f_pm, on ? (float)l->pm_set : 0.0f, ms, curve, now);
        break;
    }
    case LAMP_CMD_OFF:
        stop_fx(l, ms, curve, now);
        l->on = false;
        fade_to(&l->f_pm, 0.0f, ms, curve, now);
        for (int i = 0; i < CH_N; ++i) fade_to(&l->f_raw[i], 0.0f, ms, curve, now);
        memset(l->raw_set, 0, sizeof(l->raw_set));
        if (c->flags & LAMP_F_END) end_stream(l, ms, now);
        break;
    case LAMP_CMD_RAW: {
        if (!(c->flags & 0x80)) stop_fx(l, ms, curve, now);
        bool switching = l->base != LAMP_BASE_RAW;
        set_base(l, LAMP_BASE_RAW, ms, curve, now);
        bool any = false;
        for (int i = 0; i < CH_N; ++i) {
            l->raw_set[i] = c->raw[i];
            float v = (float)c->raw[i] / 65535.0f;
            if (switching) fade_set(&l->f_raw[i], v);
            else fade_to(&l->f_raw[i], v, ms, curve, now);
            if (c->raw[i]) any = true;
        }
        l->on = any;
        break;
    }
    case LAMP_CMD_EFFECT:
        if (c->fx >= LAMP_FX_COUNT) return 4;
        if (c->fx == LAMP_FX_NONE) {
            stop_fx(l, ms, curve, now);
        } else {
            start_xfade(l, ms, curve, now);
            l->fx = c->fx;
            l->fx_period_ms = c->fx_period_ms < 200 ? 200 : (c->fx_period_ms > 60000 ? 60000 : c->fx_period_ms);
            l->fx_depth_pm = c->fx_depth_pm > 1000 ? 1000 : c->fx_depth_pm;
            l->fx_t0_us = now;
            l->fx_noise = 0.0f;
            l->fx_noise_tgt = 0.0f;
            l->fx_next_us = now;
        }
        break;
    case LAMP_CMD_FADE_CFG:
        if (c->curve >= FADE_CURVE_COUNT) return 4;
        l->cfg.default_curve = c->curve;
        l->cfg.default_ms = c->ms == LAMP_MS_DEFAULT ? l->cfg.default_ms : c->ms;
        break;
    default:
        return 2;
    }
    l->cmd_gen++;
    return 0;
}

static uint16_t rd16(const uint8_t *p) { return (uint16_t)(p[0] | ((uint16_t)p[1] << 8)); }

bool lamp_stream_frame(lamp_t *l, uint32_t src, uint8_t kind, uint8_t timeout_s,
                       const uint8_t *p, int leds, int64_t now)
{
    bool live = stream_is_live(l, now);
    arb_result_t a = stream_arb_decide(live, live ? l->stream_src : 0, l->prefer_src, src);
    if (a == ARB_IGNORE) {
        l->ignored_src++;
        return false;
    }
    if (a == ARB_PREEMPT) l->preempts++;
    const color_cal_t *cal = &l->color.cal;
    float k = (float)l->cfg.stream_max_pm / 1000.0f;
    float t[CH_N] = {0};
    if (leds < 1) leds = 1;
    if (kind == 2) {
        for (int j = 0; j < leds; ++j)
            for (int i = 0; i < 3; ++i) t[i] += color_srgb8_to_lin(p[3 * j + i]);
        for (int i = 0; i < 3; ++i) t[i] /= (float)leds;
    } else if (kind == 0x20) {
        for (int j = 0; j < leds; ++j)
            for (int i = 0; i < 3; ++i) t[i] += (float)rd16(p + 6 * j + 2 * i);
        for (int i = 0; i < 3; ++i) t[i] /= 65535.0f * (float)leds;
    } else {
        for (int i = 0; i < CH_N; ++i) t[i] = (float)rd16(p + 2 * i) / 65535.0f;
    }
    for (int i = 0; i < 3; ++i) t[i] *= (float)cal->wb_m[i] / 1000.0f;
    for (int i = 0; i < CH_N; ++i) l->stream_tgt[i] = t[i] * k;
    if (!l->stream_live) {
        // A new stream glides from the light shown now when smoothing is on.
        if (l->cfg.stream_tau_ms) compose(l, now, l->stream_y);
        else memcpy(l->stream_y, l->stream_tgt, sizeof(l->stream_y));
        fade_set(&l->f_xf, 1.0f);
    }
    if (!l->cfg.stream_tau_ms) memcpy(l->stream_y, l->stream_tgt, sizeof(l->stream_y));
    l->stream_live = true;
    l->stream_src = src;
    l->stream_kind = kind;
    l->stream_expire_us = now + (int64_t)timeout_s * 1000000;
    l->frames++;
    return true;
}

bool lamp_tick(lamp_t *l, int64_t now, uint32_t duty[CH_N])
{
    int64_t dt = l->last_tick_us ? now - l->last_tick_us : 0;
    if (dt < 0) dt = 0;
    if (dt > 100000) dt = 100000;
    l->last_tick_us = now;
    bool more = false;

    if (l->stream_live && now >= l->stream_expire_us) {
        end_stream(l, LAMP_STREAM_FALLBACK_MS, now);
    }
    if (l->stream_live && l->cfg.stream_tau_ms) {
        float a = 1.0f - expf(-(float)dt / ((float)l->cfg.stream_tau_ms * 1000.0f));
        for (int i = 0; i < CH_N; ++i) {
            float d = l->stream_tgt[i] - l->stream_y[i];
            if (d > -1e-5f && d < 1e-5f) {
                l->stream_y[i] = l->stream_tgt[i];
            } else {
                l->stream_y[i] += d * a;
                more = true;
            }
        }
    }
    if (l->fx == LAMP_FX_CANDLE) {
        if (now >= l->fx_next_us) {
            float r = (float)(rng_next(l) & 0xFFFF) / 65535.0f;
            l->fx_noise_tgt = r * r;
            int64_t span = (int64_t)l->fx_period_ms * 100;   // period / 10 .. 2 * period / 10
            l->fx_next_us = now + span + (int64_t)(rng_next(l) % (uint32_t)(span + 1));
        }
        float a = 1.0f - expf(-(float)dt / 80000.0f);
        l->fx_noise += (l->fx_noise_tgt - l->fx_noise) * a;
    }

    float drive[CH_N];
    compose(l, now, drive);
    memcpy(l->out_drive, drive, sizeof(drive));
    color_finish(&l->color, drive, &l->out);
    l->frac_live = quant_step(&l->quant, l->out.cnt, l->color.cal.d0_cnt, l->color.cal.period_cnt, l->duty);
    memcpy(duty, l->duty, sizeof(l->duty));

    if (fade_active(&l->f_xf, now) || fade_active(&l->f_pm, now) || fade_active(&l->f_mired, now)) more = true;
    for (int i = 0; i < 3; ++i) if (fade_active(&l->f_rgb[i], now)) more = true;
    for (int i = 0; i < CH_N; ++i) if (fade_active(&l->f_raw[i], now)) more = true;
    if (l->fx != LAMP_FX_NONE || l->frac_live) more = true;
    return more;
}

void lamp_status(const lamp_t *l, int64_t now, lamp_status_t *st)
{
    memset(st, 0, sizeof(*st));
    st->on = l->on;
    st->base = l->base;
    st->pm_set = l->on && l->base != LAMP_BASE_RAW ? l->pm_set : 0;
    st->ct_set = l->ct_set;
    memcpy(st->rgb_set, l->rgb_set, sizeof(st->rgb_set));
    memcpy(st->raw_set, l->raw_set, sizeof(st->raw_set));
    st->pm_cur = l->base == LAMP_BASE_RAW ? 0.0f : fade_value(&l->f_pm, now);
    float mired = fade_value(&l->f_mired, now);
    st->ct_cur = mired > 1.0f ? 1e6f / mired : 0.0f;
    bool fading = fade_active(&l->f_xf, now) || fade_active(&l->f_pm, now) || fade_active(&l->f_mired, now);
    for (int i = 0; i < 3; ++i) fading = fading || fade_active(&l->f_rgb[i], now);
    for (int i = 0; i < CH_N; ++i) fading = fading || fade_active(&l->f_raw[i], now);
    st->fading = fading;
    st->stream_live = stream_is_live(l, now);
    st->stream_src = st->stream_live ? l->stream_src : 0;
    st->stream_kind = l->stream_kind;
    st->fx = l->fx;
    memcpy(st->duty, l->duty, sizeof(st->duty));
    for (int i = 0; i < CH_N; ++i) if (l->duty[i]) st->lit = true;
    st->limited = l->out.limited;
    st->cmd_gen = l->cmd_gen;
    st->frames = l->frames;
    st->ignored_src = l->ignored_src;
    st->preempts = l->preempts;
}
