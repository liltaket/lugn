#pragma once

// Colour pipeline for a 5-channel analog RGBCW strip (pure logic, host-tested).
//
//   request (white: permille + kelvin | colour: linear RGB + permille | stream: linear light)
//   -> direction: drive per channel at full brightness, largest = 1
//        white:  cold/warm luminance share from CIE 1931 xy mixing of the two white points
//                on the Planckian locus (as lamp15's front), optional same-luminance-at-every-
//                CCT, optional dim-to-warm knee
//        colour: white-balanced linear RGB; optional LuminBlend moves the common white part
//                of R, G and B to the white channels (fuller pastels, smoother colour<->white)
//   -> brightness: gamma on LIGHT, not on duty: s = smin + (1 - smin) x^gamma,
//                  x = (pm - 1) / 999; smin puts the dominant channel `floor_cnt` counts above
//                  its threshold at permille 1 (the dimmest stable glow)
//   -> counts per channel: d0 + drive * (cap - d0); a channel gives no light up to its duty
//      threshold d0 and about linear light above it (lamp15's model)
//   -> minor channels below split_on counts above their threshold are dropped (hysteresis
//      split_off; a dropped white channel's light goes to the other white channel); the
//      dominant channel is never dropped
//   -> total cap: the sum of duties may not exceed total_cap_pm of one channel at full
//
// Counts are PWM timer ticks (26 MHz on the BK7231N: 13000 per 2 kHz period, 13.7 bits),
// kept as floats here; quant.c turns them into integer duties with temporal dithering.

#include <stdbool.h>
#include <stdint.h>

enum { CH_R = 0, CH_G, CH_B, CH_CW, CH_WW, CH_N };

#define COLOR_PM_MAX 1000

typedef struct {
    uint32_t period_cnt;     // PWM end value (counts per period), 2600..65000 (default 13000)
    uint16_t d0_cnt[CH_N];   // duty threshold: no light up to here, counts (default 0, calibrate)
    uint16_t cap_pm[CH_N];   // per-channel duty cap, permille of the period (default 1000)
    uint16_t total_cap_pm;   // sum of duties cap, permille of one channel (default 2000)
    uint16_t floor_cnt;      // dominant channel above threshold at permille 1 (default 13)
    uint16_t split_on_cnt;   // a minor channel joins with at least this above threshold (default 20)
    uint16_t split_off_cnt;  // ... and leaves below this (default 10), <= split_on_cnt
    uint16_t gamma_c;        // brightness gamma x100 (default 220)
    uint16_t wb_m[3];        // RGB white balance x1000, 0..1000 (default 1000)
    uint16_t lum_cw_m;       // luminance of CW at full relative to WW, x1000 (default 1000)
    uint16_t lum_ww_m;
    uint16_t cold_k, warm_k; // white points of the white channels (default 6500 / 2700)
    uint8_t lum_norm;        // 1: same luminance at every CCT for one permille (default 1)
    uint16_t knee_lo_pm;     // dim-to-warm: warm only below this permille (default 0 = off)
    uint16_t knee_hi_pm;     // requested CCT from this permille up
    uint16_t blend_pm;       // LuminBlend: share of the common RGB white moved to CW/WW (0 = off)
    uint16_t blend_k;        // colour temperature of that white (default 4000)
    uint16_t blend_gain_m;   // white-channel light per unit of RGB white removed, x1000 (1000)
} color_cal_t;

typedef struct {
    float drive[CH_N];       // 0..1 of each channel's span above threshold (before counts)
    float cnt[CH_N];         // duty counts, 0 or >= d0
    float eff_share;         // cold share actually shown (after knee / gating)
    bool limited;            // total cap scaled the frame
} color_out_t;

typedef struct {
    color_cal_t cal;
    bool on[CH_N];           // split hysteresis
    float share_tab[33];
    float mired_c, mired_w;
    uint16_t tab_cold, tab_warm;
} color_t;

void color_cal_defaults(color_cal_t *c);
void color_cal_sanitize(color_cal_t *c);
void color_init(color_t *s, const color_cal_t *cal);
void color_set_cal(color_t *s, const color_cal_t *cal);
void color_reset_state(color_t *s);

// Cold-channel luminance share for a colour temperature (0 = warm only, 1 = cold only).
float color_cold_share(const color_t *s, float ct_k);

// Direction vectors (largest component 1, or all 0).
void color_dir_white(const color_t *s, float pm, float ct_k, float dir[CH_N]);
void color_dir_rgb(const color_t *s, const float rgb_lin[3], float dir[CH_N]);

// Perceptual brightness (0..1000) on a direction -> drives (0..1 per channel, before gating).
// pm < 0.5 = off (all 0). Returns true if anything is lit.
bool color_scale(const color_t *s, const float dir[CH_N], float pm, float drive[CH_N]);
// Drives (from color_scale, a blend of them, or absolute stream/raw light) -> counts, with
// split gating and the total cap.
void color_finish(color_t *s, const float drive[CH_N], color_out_t *out);
// color_scale + color_finish.
void color_render(color_t *s, const float dir[CH_N], float pm, color_out_t *out);

// Gamma 2.2 helpers for 8-bit inputs.
float color_srgb8_to_lin(uint8_t v);
