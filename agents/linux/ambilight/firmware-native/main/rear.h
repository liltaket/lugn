#pragma once

// Rear output pipeline (lamp task only):
//   target (16-bit, linear in wire value: 65535 = wire 255)
//   -> optional per-channel exponential smoothing (rise / fall time constants)
//   -> global cap (max_pm) -> power limiter (whole-frame scale to a current budget)
//   -> temporal error-diffusion dithering to 8 bits (or plain rounding)
//   -> wire bytes for ws2812_hspi_show().

#include <stdbool.h>
#include <stdint.h>
#include "ws2812_hspi.h"

#define REAR_NCH (WS2812_NUM_LEDS * 3)

typedef struct {
    uint16_t max_pm;        // global cap, permille of wire 255, 0..1000 (default 1000)
    uint16_t budget_ma;     // estimated rear current budget, 100..5000 mA (default 1600)
    uint16_t ma_per_ch;     // assumed current of one channel at wire 255, 1..60 mA (default 16)
    uint8_t  dither;        // 1: temporal dithering below 1/255
    uint8_t  dither_floor;  // smallest dithered fraction, 1/256 wire steps, 0..128 (default 64):
                            // fractions below it (or above 256 - it) round instead, so no
                            // channel toggles slower than tick_hz * floor / 256 (62 Hz)
    uint8_t  dither_max;    // dither only below this wire value, 0..255 (default 64); above
                            // it 1/255 steps are not visible and plain rounding keeps the
                            // output static between packets (fewer WS2812 transfers)
    uint16_t rise_ms;       // smoothing time constant upwards, 0 = off, 0..2000
    uint16_t fall_ms;       // smoothing time constant downwards, 0 = off, 0..2000
    uint16_t tick_hz;       // render tick while smoothing/dithering, 100..400 (default 250)
} rear_cfg_t;

#define REAR_F_LIT   0x01   // some channel has a non-zero (average) output
#define REAR_F_MORE  0x02   // smoothing still moving or dithering a fraction: render again
#define REAR_F_LIMIT 0x04   // the power limiter scaled this frame

typedef struct {
    uint32_t renders;
    uint32_t limited;       // frames scaled by the power limiter
    uint32_t est_ma;        // estimated rear current of the last frame (after limiting)
    uint32_t est_ma_peak;   // highest estimate before limiting since reset
    uint32_t scale_pm;      // limiter scale of the last frame (1000 = none)
} rear_stats_t;

void rear_cfg_defaults(rear_cfg_t *c);
void rear_cfg_sanitize(rear_cfg_t *c);
void rear_init(void);
void rear_set_cfg(const rear_cfg_t *c);
bool rear_wants_tick(void);   // smoothing or dithering configured

// Copy a new target; returns true if it differs from the previous one.
bool rear_set_target(const uint16_t *t16);

// Render one frame into wire[REAR_NCH]. dt_us = time since the previous render (the caller
// clamps it to one tick so a settled output does not jump). Returns REAR_F_* flags.
uint32_t rear_render(uint8_t *wire, uint32_t dt_us);

void rear_get_stats(rear_stats_t *out);
void rear_reset_stats(void);
