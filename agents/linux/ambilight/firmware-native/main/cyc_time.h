#pragma once

// Monotonic CPU-cycle time for short busy waits and ISR timing.
//
// ccount is reset to 0 at every FreeRTOS tick (port.c xPortSysTickHandle) and added to
// g_esp_os_cpu_clk, so ccount alone (and the SDK's ets_delay_us, which spins on it)
// jumps backwards every 10 ms: a delay that straddles a tick ends early.
// g_esp_os_cpu_clk + ccount keeps counting; read it with level-1 interrupts masked so
// the tick cannot run between the two loads.

#include <stdint.h>
#include "freertos/FreeRTOS.h"
#include "esp_attr.h"
#include "driver/soc.h"

extern uint64_t g_esp_os_cpu_clk;
extern uint64_t g_esp_os_us;
extern uint32_t g_esp_ticks_per_us;

static inline uint32_t IRAM_ATTR cyc_now_locked(void)
{
    return (uint32_t)g_esp_os_cpu_clk + soc_get_ccount();
}

static inline uint32_t cyc_now(void)
{
    portENTER_CRITICAL();
    uint32_t c = cyc_now_locked();
    portEXIT_CRITICAL();
    return c;
}

// Monotonic microseconds since boot (same base as esp_timer_get_time()).
//
// esp_timer_get_time() is g_esp_os_us + ccount / ticks_per_us read WITHOUT masking the
// tick: a tick between the two loads returns a value ~10 ms off (either direction), and
// the 64-bit g_esp_os_us can be read torn. Deltas of such stamps go negative and wrap
// (the 0.2.0 /diag loop timer showed ~4.29e9 us). Reading both under the critical
// section keeps the result non-decreasing.
static inline int64_t mono_us(void)
{
    uint32_t tpu = g_esp_ticks_per_us ? g_esp_ticks_per_us : 80u;
    portENTER_CRITICAL();
    uint64_t base = g_esp_os_us;
    uint32_t c = soc_get_ccount();
    portEXIT_CRITICAL();
    return (int64_t)(base + c / tpu);
}

static inline uint32_t cyc_per_us(void)
{
    return g_esp_ticks_per_us ? g_esp_ticks_per_us : 80u;
}

// Busy-wait at least `us` microseconds (interrupts stay enabled between samples).
static inline void cyc_delay_us(uint32_t us)
{
    uint32_t tpu = cyc_per_us();
    uint32_t start = cyc_now();
    uint32_t span = us * tpu;
    while ((uint32_t)(cyc_now() - start) < span) {
    }
}
