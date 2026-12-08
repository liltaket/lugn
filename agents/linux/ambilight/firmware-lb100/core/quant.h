#pragma once

// Duty quantisation with temporal dithering (pure logic, host-tested).
//
// The colour pipeline produces fractional duty counts. On the BK7231N one count is
// 1/13000 of a 2 kHz period, so whole counts are fine everywhere except right above a
// channel's threshold, where one count can still be several percent of the light. There
// the fraction is dithered across render ticks (error diffusion per channel), as rear.c
// does for lamp15's WS2812s:
//   - only within `dither_max` counts above the threshold (above it plain rounding keeps
//     the duty static, so no register writes between changes);
//   - a fraction closer than floor/256 to a whole count rounds instead, so a channel never
//     toggles slower than tick_hz * floor / 256 (62 Hz at 250 Hz and 64);
//   - channels start with different error phases, so a uniform dim colour does not step
//     all channels on the same tick;
//   - a lit channel never goes below its threshold count, and an unlit one stays at 0.

#include <stdbool.h>
#include <stdint.h>
#include "color.h"

typedef struct {
    uint8_t dither;          // 1 = on (default 1)
    uint8_t floor_q8;        // smallest dithered fraction, 1/256 count, 0..128 (default 64)
    uint16_t dither_max;     // dither only below threshold + this many counts (default 512)
} quant_cfg_t;

typedef struct {
    quant_cfg_t cfg;
    uint8_t err[CH_N];       // error accumulator, 1/256 count
} quant_t;

void quant_cfg_defaults(quant_cfg_t *c);
void quant_init(quant_t *q, const quant_cfg_t *c);
// One tick. Returns true while a fraction is being dithered (render again next tick).
bool quant_step(quant_t *q, const float cnt[CH_N], const uint16_t d0[CH_N], uint32_t period,
                uint32_t out[CH_N]);
