#pragma once

// The lamp engine (pure logic, host-tested): commands, fades, realtime stream with source
// arbitration and fallback, effects, and the final duties. The platform calls
// lamp_tick() on its render tick (and right after a packet) and writes the duties to PWM.
//
// Paths (one is the "base" at a time; the stream overrides the base while it is live):
//   white   bright permille (perceptual) + colour temperature (faded in mired)
//   colour  RGB direction (faded per channel in gamma 2.2 space) + bright permille
//   raw     5 linear channel drives (faded linearly in light), for effects/calibration
// A change of base path, the end of a stream and an effect starting or stopping
// cross-fade the output drives with the premium curve from the value shown at that moment,
// so the light never jumps.

#include <stdbool.h>
#include <stdint.h>
#include "color.h"
#include "fade.h"
#include "quant.h"

#define LAMP_STREAM_FALLBACK_MS 300
#define LAMP_STREAM_TIMEOUT_MAX_S 10

enum { LAMP_BASE_WHITE = 1, LAMP_BASE_COLOR = 2, LAMP_BASE_RAW = 3 };
enum { LAMP_FX_NONE = 0, LAMP_FX_BREATHE = 1, LAMP_FX_CANDLE = 2, LAMP_FX_HUE = 3, LAMP_FX_COUNT = 4 };
enum { LAMP_CMD_WHITE = 1, LAMP_CMD_COLOR = 2, LAMP_CMD_OFF = 3, LAMP_CMD_RAW = 5, LAMP_CMD_EFFECT = 6,
       LAMP_CMD_FADE_CFG = 7 };

#define LAMP_F_ON      0x01   // WHITE/COLOR: switch on (else off)
#define LAMP_F_BRIGHT  0x02   // bright field valid
#define LAMP_F_CT      0x04   // WHITE: ct field valid
#define LAMP_F_END     0x01   // OFF: also end a live stream
#define LAMP_MS_DEFAULT 0xFFFFu  // transition: use the configured default
#define LAMP_CURVE_DEFAULT 0xFFu

typedef struct {
    uint8_t type;
    uint8_t flags;
    uint16_t pm;             // bright permille 0..1000 (0 = off)
    uint16_t ct_k;
    uint16_t rgb[3];         // linear light 0..65535 (direction; brightness is pm)
    uint16_t raw[CH_N];      // linear drives 0..65535
    uint16_t ms;             // transition; LAMP_MS_DEFAULT = configured default
    uint8_t curve;           // FADE_*; LAMP_CURVE_DEFAULT = configured default
    uint8_t fx;              // EFFECT id
    uint16_t fx_period_ms;   // EFFECT period, 200..60000
    uint16_t fx_depth_pm;    // EFFECT depth, 0..1000
} lamp_cmd_t;

typedef struct {
    uint16_t stream_max_pm;  // stream light cap, 0..1000 (default 1000)
    uint16_t stream_tau_ms;  // stream smoothing time constant, 0 = off (default 0)
    uint16_t default_ms;     // transition for LAMP_MS_DEFAULT (default 500)
    uint8_t default_curve;   // FADE_* (default FADE_SMOOTHER)
} lamp_cfg_t;

typedef struct {
    bool on;
    uint8_t base;
    uint16_t pm_set, ct_set;         // target (pm_set kept while off)
    uint16_t rgb_set[3];
    uint16_t raw_set[CH_N];
    float pm_cur, ct_cur;            // mid-fade values
    bool fading;
    bool stream_live;
    uint32_t stream_src;
    uint8_t stream_kind;             // 2, 0x20, 0x21
    uint8_t fx;
    uint32_t duty[CH_N];             // last duties handed to the PWM (observed output)
    bool lit;
    bool limited;
    uint32_t cmd_gen;                // commands applied since boot
    uint32_t frames, ignored_src, preempts;
} lamp_status_t;

typedef struct {
    lamp_cfg_t cfg;
    color_t color;
    quant_t quant;
    // targets
    bool on;
    uint8_t base;
    uint16_t pm_set, ct_set, rgb_set[3], raw_set[CH_N];
    // faders
    fade_t f_pm, f_mired, f_rgb[3], f_raw[CH_N];
    // output cross-fade
    float xf_from[CH_N];
    fade_t f_xf;                      // 0 -> 1
    float out_drive[CH_N];            // last blended drives (before gating)
    // stream
    bool stream_live;
    uint32_t stream_src, prefer_src;
    int64_t stream_expire_us;
    uint8_t stream_kind;
    float stream_tgt[CH_N], stream_y[CH_N];
    int64_t last_tick_us;
    // effect
    uint8_t fx;
    uint16_t fx_period_ms, fx_depth_pm;
    int64_t fx_t0_us;
    uint32_t fx_rng;
    float fx_noise, fx_noise_tgt;
    int64_t fx_next_us;
    // output
    color_out_t out;
    uint32_t duty[CH_N];
    bool frac_live;
    uint32_t cmd_gen, frames, ignored_src, preempts;
} lamp_t;

void lamp_cfg_defaults(lamp_cfg_t *c);
void lamp_init(lamp_t *l, const color_cal_t *cal, const quant_cfg_t *q, const lamp_cfg_t *cfg);
void lamp_set_cal(lamp_t *l, const color_cal_t *cal);

// Apply a command. Returns 0 ok or 4 (bad value).
uint8_t lamp_cmd(lamp_t *l, const lamp_cmd_t *c, int64_t now);

// A validated realtime frame (see proto.h) from `src` (IPv4, network order). Returns false
// if the source arbitration ignored it.
// `leds` LEDs (DRGB/DRGB16; RGBCW16 has 1): the lamp shows their mean in linear light.
bool lamp_stream_frame(lamp_t *l, uint32_t src, uint8_t kind, uint8_t timeout_s,
                       const uint8_t *payload, int leds, int64_t now);
void lamp_set_prefer(lamp_t *l, uint32_t src);

// Advance to `now`, render and quantise. duty[] gets the PWM counts. Returns true when
// another tick is needed soon (fade, cross-fade, smoothing, dithering or an effect).
bool lamp_tick(lamp_t *l, int64_t now, uint32_t duty[CH_N]);

void lamp_status(const lamp_t *l, int64_t now, lamp_status_t *st);
