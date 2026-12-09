#include "quant.h"

#include <string.h>

static uint8_t seed(uint32_t ch) { return (uint8_t)((ch * 101u + 64u) & 0xFFu); }

void quant_cfg_defaults(quant_cfg_t *c)
{
    c->dither = 1;
    c->floor_q8 = 64;
    c->dither_max = 512;
}

void quant_init(quant_t *q, const quant_cfg_t *c)
{
    memset(q, 0, sizeof(*q));
    q->cfg = *c;
    if (q->cfg.floor_q8 > 128) q->cfg.floor_q8 = 128;
    for (uint32_t i = 0; i < CH_N; ++i) q->err[i] = seed(i);
}

bool quant_step(quant_t *q, const float cnt[CH_N], const uint16_t d0[CH_N], uint32_t period,
                uint32_t out[CH_N])
{
    bool frac_live = false;
    for (uint32_t i = 0; i < CH_N; ++i) {
        float c = cnt[i];
        if (!(c > 0.0f)) {                       // off (also NaN)
            out[i] = 0;
            q->err[i] = seed(i);
            continue;
        }
        if (c > (float)period) c = (float)period;
        uint32_t x = (uint32_t)(c * 256.0f + 0.5f);   // Q8 counts, <= 65000 * 256 < 2^24
        uint32_t lo = (uint32_t)d0[i];                // a lit channel stays >= threshold
        uint32_t v;
        if (!q->cfg.dither || (x >> 8) >= lo + q->cfg.dither_max) {
            v = (x + 128u) >> 8;
        } else {
            uint32_t fr = x & 0xFFu, fl = q->cfg.floor_q8;
            if (fr != 0 && fr < fl) {
                x = (fr * 2u >= fl) ? (x & ~0xFFu) + fl : (x & ~0xFFu);
            } else if (fr != 0 && 256u - fr < fl) {
                x = ((256u - fr) * 2u >= fl) ? (x & ~0xFFu) + 256u - fl : (x & ~0xFFu) + 256u;
            }
            uint32_t acc = (uint32_t)q->err[i] + (x & 0xFFu);
            v = (x >> 8) + (acc >> 8);
            q->err[i] = (uint8_t)(acc & 0xFFu);
            if (x & 0xFFu) frac_live = true;
        }
        if (v < lo) v = lo;
        if (v == 0) v = 1;                            // lit means at least one count
        if (v > period) v = period;
        out[i] = v;
    }
    return frac_live;
}
