// Pure logic of the hardware probe (probe build only, see probe.c): classifying a pin from
// what it reads with and without the internal pull, decoding a soft UART from recorded
// edges, and grouping decoded bytes into messages. No SDK, host-tested in test/test_probe.c.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

// ---------------------------------------------------------------------------------------
// Pin classification
// ---------------------------------------------------------------------------------------
// A pin is read several times with the internal pull off and several times with it on.
// GPIO0..15 have a pull-up, GPIO16 only a pull-down; `pull_high` says which.
typedef enum {
    PIN_CLASS_UNKNOWN = 0,
    PIN_CLASS_HIGH,       // high with and without the pull: driven high or pulled up on the board
    PIN_CLASS_LOW,        // low with and without the pull: driven low or pulled down on the board
    PIN_CLASS_FLOATING,   // follows the internal pull: nothing (or only a high-impedance input) on it
    PIN_CLASS_ACTIVE,     // changed while it was being read: a signal is on it
} pin_class_t;

static inline const char *pin_class_name(pin_class_t c)
{
    switch (c) {
    case PIN_CLASS_HIGH: return "high";
    case PIN_CLASS_LOW: return "low";
    case PIN_CLASS_FLOATING: return "floating";
    case PIN_CLASS_ACTIVE: return "active";
    default: return "unknown";
    }
}

// `free_ones`/`pulled_ones`: how many of `n` reads were 1 with the pull off / on.
static inline pin_class_t pin_classify(int n, int free_ones, int pulled_ones, bool pull_high)
{
    if (n <= 0) return PIN_CLASS_UNKNOWN;
    bool free_mixed = free_ones != 0 && free_ones != n;
    bool pulled_mixed = pulled_ones != 0 && pulled_ones != n;
    if (pulled_mixed) return PIN_CLASS_ACTIVE;           // moves even when held by the pull
    bool f1 = free_ones == n, p1 = pulled_ones == n;
    if (free_mixed) {
        // Wandering without the pull and settled with it: a floating pin.
        return p1 == pull_high ? PIN_CLASS_FLOATING : PIN_CLASS_ACTIVE;
    }
    if (f1 && p1) return PIN_CLASS_HIGH;
    if (!f1 && !p1) return PIN_CLASS_LOW;
    // Steady but different: it went where the pull pulled it.
    return p1 == pull_high ? PIN_CLASS_FLOATING : PIN_CLASS_ACTIVE;
}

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

// ---------------------------------------------------------------------------------------
// Messages: bytes closer together than a gap belong to one message
// ---------------------------------------------------------------------------------------
#define PROBE_MSG_MAX   24
#define PROBE_MSG_SLOTS 8

typedef struct {
    uint32_t t_us;                 // time of the first byte
    uint8_t len;
    bool truncated;
    uint8_t b[PROBE_MSG_MAX];
} probe_msg_t;

typedef struct {
    uint32_t gap_us;               // a pause this long ends a message
    probe_msg_t m[PROBE_MSG_SLOTS];
    uint8_t head;                  // slot of the newest message
    uint32_t count;                // messages started since boot
    uint32_t last_us;              // time of the newest byte
    bool open;
} probe_msgs_t;

static inline void probe_msgs_init(probe_msgs_t *m, uint32_t gap_us)
{
    memset(m, 0, sizeof(*m));
    m->gap_us = gap_us;
}

static inline void probe_msgs_add(probe_msgs_t *m, uint32_t t, uint8_t byte)
{
    if (!m->open || (uint32_t)(t - m->last_us) > m->gap_us) {
        m->head = (uint8_t)((m->head + 1) % PROBE_MSG_SLOTS);
        memset(&m->m[m->head], 0, sizeof(probe_msg_t));
        m->m[m->head].t_us = t;
        m->count++;
        m->open = true;
    }
    probe_msg_t *cur = &m->m[m->head];
    if (cur->len < PROBE_MSG_MAX) cur->b[cur->len++] = byte;
    else cur->truncated = true;
    m->last_us = t;
}

// The i-th newest message (0 = newest), or NULL.
static inline const probe_msg_t *probe_msgs_get(const probe_msgs_t *m, int i)
{
    if (i < 0 || (uint32_t)i >= m->count || i >= PROBE_MSG_SLOTS) return 0;
    return &m->m[(m->head + PROBE_MSG_SLOTS - i) % PROBE_MSG_SLOTS];
}

// ---------------------------------------------------------------------------------------
// Running statistics for ADC readings
// ---------------------------------------------------------------------------------------
typedef struct {
    uint32_t n;
    uint16_t min, max, last;
    uint64_t sum, sum_sq;
} adc_stats_t;

static inline void adc_stats_reset(adc_stats_t *s) { memset(s, 0, sizeof(*s)); s->min = 0xFFFF; }

static inline void adc_stats_add(adc_stats_t *s, uint16_t v)
{
    s->n++;
    if (v < s->min) s->min = v;
    if (v > s->max) s->max = v;
    s->last = v;
    s->sum += v;
    s->sum_sq += (uint64_t)v * v;
}

// Mean x100 and variance x100 (integers, so the JSON needs no float formatting).
static inline uint32_t adc_stats_mean_x100(const adc_stats_t *s)
{
    return s->n ? (uint32_t)((s->sum * 100 + s->n / 2) / s->n) : 0;
}

static inline uint32_t adc_stats_var_x100(const adc_stats_t *s)
{
    if (s->n < 2) return 0;
    // n*sum_sq - sum^2 over n^2, times 100; values are <= 1023, n <= 4096: fits in 64 bits.
    uint64_t num = (uint64_t)s->n * s->sum_sq - s->sum * s->sum;
    return (uint32_t)(num * 100 / ((uint64_t)s->n * s->n));
}
