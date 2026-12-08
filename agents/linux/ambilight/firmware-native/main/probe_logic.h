// Pure logic of the hardware probe (probe build only, see probe.c): classifying a pin from
// what it reads with and without the internal pull, decoding a soft UART from recorded
// edges, and grouping decoded bytes into messages. No SDK, host-tested in test/test_probe.c.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#include "soft_uart.h"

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
