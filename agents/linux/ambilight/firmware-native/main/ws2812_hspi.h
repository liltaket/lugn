#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define WS2812_NUM_LEDS 40

typedef struct {
    uint32_t frames;          // frames started (including retransmits)
    uint32_t retransmits;     // frames re-sent because the previous one was torn
    uint32_t torn;            // frames with at least one late chunk (aborted or continued)
    uint32_t aborted;         // frames cut short because a chunk was late (benign partial update)
    uint32_t late_chunks;     // chunk gaps above the abort threshold
    uint32_t hung;            // transfers that never signalled completion (driver reset)
    uint32_t busy_drops;      // show() calls dropped because the line never became free
    // Only accumulated while diagnostics are on:
    uint32_t gap_worst_ns;    // worst inter-chunk gap
    uint32_t gap_avg_ns;      // average inter-chunk gap
    uint32_t gap_count;       // gaps measured
} ws2812_stats_t;

esp_err_t ws2812_hspi_init(void);

// The task that calls show/retransmit/wait. Woken from the SPI ISR at frame end.
void ws2812_hspi_set_owner(TaskHandle_t task);

void ws2812_hspi_set_gamma(bool enabled);
bool ws2812_hspi_get_gamma(void);

// Legacy 8-bit value -> wire value (gamma 2.2 + 230/255 cap, or linear with the same cap).
uint8_t ws2812_hspi_legacy_map(uint8_t v);

// wire: num_leds * 3 bytes R, G, B exactly as they go to the LEDs (no mapping here).
// Encodes into the idle buffer (overlapping a frame in flight), waits for the line
// (<= ~2 ms, blocking on a notification, no spinning), keeps the reset/latch gap and
// starts the transfer. Returns false only if the line stayed busy.
bool ws2812_hspi_show(const uint8_t *wire, size_t num_leds);

// Re-send the last encoded frame (after a torn frame). Same waiting rules as show().
bool ws2812_hspi_retransmit(void);

// Block until no frame is in flight (or timeout). Returns true when idle.
bool ws2812_hspi_wait_idle(uint32_t timeout_ms);

bool ws2812_hspi_busy(void);

// True once when the last finished frame had a late chunk; clears the flag.
bool ws2812_hspi_take_torn(void);

// True if the last frame handed to show() had any non-zero wire value.
bool ws2812_hspi_is_lit(void);

void ws2812_hspi_set_diag(bool on);
void ws2812_hspi_set_abort_gap_us(uint32_t us);
uint32_t ws2812_hspi_get_abort_gap_us(void);
void ws2812_hspi_get_stats(ws2812_stats_t *out);
void ws2812_hspi_reset_stats(void);
