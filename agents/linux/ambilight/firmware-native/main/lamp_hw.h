#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

// Pin map from the community ESPHome ports of this bar (dckiller51, K-4U); see PROTOCOL.md.
#define PIN_POWER_EN 4    // LED supply enable (front PWM stage and rear WS2812)
#define PIN_PWM_CW   12   // front cold white PWM
#define PIN_PWM_WW   5    // front warm white PWM

// Accepted range for requested colour temperatures; the output is clamped to the
// calibrated white points (warm_k .. cold_k, default 2700 .. 6500).
#define FRONT_CT_REQ_MIN_K 1000
#define FRONT_CT_REQ_MAX_K 20000
#define FRONT_PM_MAX   1000

typedef struct {
    uint32_t cw_us;      // cold channel on-time per period
    uint32_t ww_us;      // warm channel on-time per period
    uint32_t period_us;  // PWM period (period_us +- period_win_pm, chosen per level)
} front_pwm_t;

// Runtime parameters of the front white (RAM only; defaults in lamp_hw_cfg_defaults()).
typedef struct {
    // Dimming (0.3.1: duty-threshold model, see PROTOCOL.md "Front white")
    uint16_t period_us;       // nominal PWM period, 250..4000 (default 1000 = 1 kHz)
    uint16_t period_win_pm;   // the period may move +- this permille per level for finer
                              // duty steps, 0..300 (default 150; 0 = fixed period)
    uint16_t d0_cw_cus;       // cold duty threshold, 1/100 us per 1000 us period, 0..20000
                              // (default 4150 = 41.5 us at 1 kHz = 4.15 % duty)
    uint16_t d0_ww_cus;       // warm duty threshold, same units (default 4550 = 45.5 us)
    uint16_t floor_cus;       // dominant channel above its threshold at permille 1,
                              // 1/100 us per 1000 us period, 1..2000 (default 100 = 1.0 us)
    // Low-end colour: warm only below knee_lo_pm, the requested CCT from knee_hi_pm up, a
    // smooth monotonic cross-fade between. A bank joins the other only with at least
    // split_on_cus above its threshold and leaves below split_off_cus (hysteresis).
    uint16_t knee_lo_pm;      // 0..1000 (default 100)
    uint16_t knee_hi_pm;      // knee_lo_pm..1000 (default 250); lo = hi = 0 disables
    uint16_t split_on_cus;    // 1/100 us per 1000 us (default 300 = 3.0 us)
    uint16_t split_off_cus;   // (default 200 = 2.0 us), <= split_on_cus
    uint16_t kick_ms;         // start-up kick length when going dark -> dim, 0..500 (0 = off)
    uint16_t kick_us;         // on-time per 1000 us during the kick, 1..400 (default 150)
    uint16_t rail_settle_us;  // wait after switching the LED rail on, 0..20000 (default 3000)
    // Colour / calibration
    uint16_t total_cap_pm;    // CW+WW duty sum cap, 50..1000 (default 850, as 0.1.x/0.2.0)
    uint16_t cw_cap_pm;       // per-channel duty cap, 0..1000 (default 1000 = only the sum cap)
    uint16_t ww_cap_pm;
    uint16_t cw_gain_m;       // drive per unit of light, x1000, 0..2000 (0 = channel unused)
    uint16_t ww_gain_m;
    uint16_t cold_k;          // white point of the cold bank (default 6500)
    uint16_t warm_k;          // white point of the warm bank (default 2700)
    uint8_t  lum_norm;        // 1: same luminance at every CCT for one permille value
    uint8_t  cct_n;           // 0 = no CCT correction, else 2..8 table points
    int16_t  cct_mired[8];    // mired offsets, evenly spaced from warm_k (0) to cold_k (n-1)
} front_cfg_t;

typedef enum {
    FRONT_APPLY_OK = 0,      // applied (or nothing to do)
    FRONT_APPLY_DEFER,       // SDK PWM may still hold an unconsumed update: retry next tick
    FRONT_APPLY_KICK,        // a start-up kick is running: retry next tick
} front_apply_t;

esp_err_t lamp_hw_init(void);

void lamp_hw_cfg_defaults(front_cfg_t *c);
// Clamp every field into its range (in place).
void lamp_hw_cfg_sanitize(front_cfg_t *c);
// Activate a configuration. Lamp task only.
void lamp_hw_set_cfg(const front_cfg_t *c);

// Compute the PWM for a perceptual brightness (0..1000 permille, fractional allowed)
// and a requested colour temperature. Does not touch hardware. Lamp task only.
void lamp_hw_front_compute(float bright_pm, float ct_k, front_pwm_t *out);
// The ideal duties (0..1, before integer realisation) for the same inputs; 0 = channel off.
void lamp_hw_front_target(float bright_pm, float ct_k, float *dc, float *dw);

// Apply PWM values (with the optional start-up kick).
front_apply_t lamp_hw_front_apply(const front_pwm_t *pwm, int64_t now_us);
// Apply raw values (test endpoint): no kick, no maths, only the SDK update rule.
front_apply_t lamp_hw_front_apply_raw(const front_pwm_t *pwm, int64_t now_us);
void lamp_hw_front_get_applied(front_pwm_t *out);
bool lamp_hw_front_lit(void);
bool lamp_hw_kick_active(void);
uint32_t lamp_hw_kicks(void);

// The on-time the SDK really produces for (period, duty) (its float truncation can lose 1 us).
uint32_t lamp_hw_sdk_edge(uint32_t period, uint32_t duty);

// Cold-bank luminance share used for the last computed CT (x1000), for /calib.
uint32_t lamp_hw_last_share_cw_m(void);
// Effective CCT of the last computed output (after the low-end knee and bank gating), K.
uint32_t lamp_hw_eff_ct_k(void);
// Forget the bank on/off hysteresis state (front switched off).
void lamp_hw_front_reset_state(void);

// Power rail. Turning it on busy-waits rail_settle_us for the supply to settle.
void lamp_hw_set_rail(bool on);
bool lamp_hw_power_rail_on(void);
