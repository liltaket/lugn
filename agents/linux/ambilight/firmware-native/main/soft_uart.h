// Soft UART decoder (8N1, idle high) fed with edges recorded by a GPIO interrupt. Used by
// the wireless dial (dial.c) and the hardware probe (probe.c). Pure logic, host-tested in
// test/test_probe.c.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

// ---------------------------------------------------------------------------------------
// Soft UART decoder (8N1, idle high) fed with recorded edges
// ---------------------------------------------------------------------------------------
// The ISR records (time, new level) for every edge. The decoder replays them: a falling
// edge on an idle line starts a frame, the data bits are sampled at the middle of each bit
// from the edges seen since the start, and the stop bit must read high. Bits after the
// last edge of a frame have no edge of their own, so a frame is finished by the next edge
// that falls after it or by uart_dec_idle() once its time has passed.
#define UART_DEC_MAX_EDGES 12   // a frame has at most 10 level changes

typedef struct {
    uint32_t bit_us;          // bit time in microseconds (4800 baud: 208)
    bool level;               // current line level
    bool in_frame;
    uint32_t start_us;
    uint8_t n_edges;
    uint32_t edge_us[UART_DEC_MAX_EDGES];
    bool edge_level[UART_DEC_MAX_EDGES];
    uint32_t bytes, framing_errors;
} uart_dec_t;

static inline void uart_dec_init(uart_dec_t *d, uint32_t baud)
{
    memset(d, 0, sizeof(*d));
    d->bit_us = baud ? (1000000u + baud / 2) / baud : 208u;
    if (d->bit_us == 0) d->bit_us = 1;
    d->level = true;
}

// Level of the frame's line at `t` (start edge included as edge 0).
static inline bool uart_dec_level_at(const uart_dec_t *d, uint32_t t)
{
    bool lv = false;   // after the start edge the line is low
    for (int i = 0; i < d->n_edges; ++i) {
        if ((int32_t)(d->edge_us[i] - t) > 0) break;
        lv = d->edge_level[i];
    }
    return lv;
}

// Finish the open frame. Returns the byte (0..255), or -1 on a framing error.
static inline int uart_dec_finish(uart_dec_t *d)
{
    int byte = 0;
    for (int i = 0; i < 8; ++i) {
        uint32_t t = d->start_us + d->bit_us + d->bit_us / 2 + (uint32_t)i * d->bit_us;
        if (uart_dec_level_at(d, t)) byte |= 1 << i;   // LSB first
    }
    bool stop = uart_dec_level_at(d, d->start_us + 9 * d->bit_us + d->bit_us / 2);
    d->in_frame = false;
    d->n_edges = 0;
    if (!stop) {
        d->framing_errors++;
        return -1;
    }
    d->bytes++;
    return byte;
}

// Feed one edge. `out` receives a finished byte (returns 1), a framing error (returns -1)
// or nothing (returns 0). An edge can finish the previous frame and start the next one;
// that is reported by the call, and the next frame is already open afterwards.
static inline int uart_dec_edge(uart_dec_t *d, uint32_t t, bool level, int *out)
{
    int ret = 0;
    if (d->in_frame && (int32_t)(t - (d->start_us + 9 * d->bit_us + d->bit_us / 2)) > 0) {
        // This edge is after the stop bit's sample point: the frame is complete.
        int b = uart_dec_finish(d);
        if (b >= 0) { *out = b; ret = 1; } else { ret = -1; }
    }
    if (d->in_frame) {
        if (d->n_edges < UART_DEC_MAX_EDGES) {
            d->edge_us[d->n_edges] = t;
            d->edge_level[d->n_edges] = level;
            d->n_edges++;
        }
    } else if (!level && d->level) {
        d->in_frame = true;
        d->start_us = t;
        d->n_edges = 1;
        d->edge_us[0] = t;
        d->edge_level[0] = false;
    }
    d->level = level;
    return ret;
}

// No edge until `now`: finish an open frame whose stop bit has passed.
static inline int uart_dec_idle(uart_dec_t *d, uint32_t now, int *out)
{
    if (!d->in_frame) return 0;
    if ((int32_t)(now - (d->start_us + 10 * d->bit_us)) < 0) return 0;
    int b = uart_dec_finish(d);
    if (b < 0) return -1;
    *out = b;
    return 1;
}
