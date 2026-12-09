#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"

#include "esp_clk.h"
#include "esp_err.h"
#include "esp_event.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_ota_ops.h"
#include "esp_partition.h"
#include "esp_spi_flash.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"

#include "lwip/sockets.h"
#include "lwip/netdb.h"

#include "driver/hw_timer.h"

#include "confirm_sm.h"
#include "cyc_time.h"
#include "dial.h"
#include "dial_frame.h"
#include "ease.h"
#include "lamp_hw.h"
#include "probe.h"
#include "rear.h"
#include "stream_arb.h"
#include "stream_frame.h"
#include "ws2812_hspi.h"

#if __has_include("wifi_secrets.h")
#include "wifi_secrets.h"
#else
#include "wifi_secrets.example.h"
#endif

static const char *TAG = "lamp15";

#define FW_MAJOR            1
#define FW_MINOR            3
#define FW_PATCH            0
#define FW_STR2(x)          #x
#define FW_STR(x)           FW_STR2(x)
#if LAMP15_PROBE
#define FW_VARIANT          "-probe"    // debug build with the hardware probe (probe.c)
#else
#define FW_VARIANT          ""
#endif
#define FW_VERSION          FW_STR(FW_MAJOR) "." FW_STR(FW_MINOR) "." FW_STR(FW_PATCH) FW_VARIANT

#define WLED_UDP_PORT       21324   // realtime frames: DRGB / DRGB16
#define CTRL_UDP_PORT       21325   // compact binary control, see PROTOCOL.md
// Site-specific addresses live in the optional, git-ignored main/local_config.h (see
// local_config.example.h). Tracked defaults: none (beacon off, no preferred source).
#if __has_include("local_config.h")
#include "local_config.h"
#endif
#ifndef LAMP_BEACON_HOST
#define LAMP_BEACON_HOST    "0.0.0.0"   // 0.0.0.0 = no beacon
#endif
#ifndef LAMP_PREFER_IP
#define LAMP_PREFER_IP      "0.0.0.0"   // 0.0.0.0 = no preferred stream source
#endif
#define BEACON_PORT         18090

#define DEADMAN_TIMEOUT_S   600     // unconfirmed and no /keepalive: reboot (= back to stock) after 10 min
#define WIFI_REVERT_S_DEF   180     // unconfirmed: no IP for this long -> reboot (= back to stock)
#define WIFI_REVERT_S_MIN   30
#define WIFI_REVERT_S_MAX   3600
#define AP_FALLBACK_DELAY_S 60      // confirmed only, and only with a WPA2 AP password (>= 8 chars)
#define LAMP_STALL_US       5000000 // supervisor restarts if the lamp task loop stops this long

#define LAMP_TASK_PRIO      7       // below tcpip (8), above httpd (5) and supervisor (3)
#define LAMP_TASK_STACK     3584
#define SUP_TASK_PRIO       3
#define SUP_TASK_STACK      3072    // also does the confirm flash write (otadata)

#define TICK_ACTIVE_MS      10      // ~100 Hz while something fades
#define TICK_IDLE_MS        50
#define STREAM_FALLBACK_MS  300     // cross-fade from the last stream frame to the solid colour
#define RAIL_HOLD_MS_DEF    1000    // keep the rail 1 s after everything went dark (dark scenes)
#define RAIL_HOLD_MS_MAX    600000
#define UDP_LATE_US         50000   // stream packet gap counted as "late" (diagnostics)
#define RAW_TIMEOUT_US      30000000 // /pwmraw falls back to normal control after 30 s
#define RAW_PERIOD_MIN      100
#define RAW_PERIOD_MAX      50000

#define FRONT_BRIGHT_DEFAULT 500
#define FRONT_CT_DEFAULT     4000

// ---------------------------------------------------------------------------
// Boot-Once state
// ---------------------------------------------------------------------------
static const esp_partition_t *s_running_part = NULL;
static const esp_partition_t *s_peer_part = NULL;
static esp_err_t s_boot_once_err = ESP_FAIL;
static bool s_boot_once_verified = false;
static volatile bool s_confirmed = false;           // mirror of s_csm.confirmed for readers
static confirm_sm_t s_csm;                          // guarded by s_confirm_mutex
static SemaphoreHandle_t s_confirm_mutex = NULL;
static volatile bool s_http_ok = false;
static volatile bool s_keepalive = false;
static int64_t s_boot_us = 0;

// ---------------------------------------------------------------------------
// Wi-Fi state
// ---------------------------------------------------------------------------
static volatile bool s_sta_connected = false;
static volatile bool s_ap_active = false;
static char s_ip_str[20] = "0.0.0.0";
static volatile int64_t s_wifi_down_since_us = 0;   // valid while !s_sta_connected
static volatile int64_t s_reconnect_at_us = 0;      // 0 = nothing scheduled
static uint32_t s_backoff_ms = 0;
static volatile uint32_t s_wifi_disconnects = 0;
static volatile uint32_t s_wifi_reconnect_tries = 0;
static volatile uint32_t s_wifi_last_reason = 0;
static volatile uint32_t s_wifi_revert_s = WIFI_REVERT_S_DEF;

// ---------------------------------------------------------------------------
// Commands (UDP control, HTTP) -> lamp task
// ---------------------------------------------------------------------------
enum {
    CMD_FRONT       = 0x01,
    CMD_REAR_SOLID  = 0x02,
    CMD_REAR_OFF    = 0x03,
    CMD_STATUS      = 0x04,
    CMD_PROFILE     = 0x05,
    CMD_STATUS_REPLY = 0x84,
    // internal only (HTTP)
    CMD_SET_GAMMA   = 0x41,
    CMD_PWMRAW      = 0x42,
    CMD_PWMRAW_OFF  = 0x43,
};
#define FRONT_F_ON       0x01
#define FRONT_F_BRIGHT   0x02
#define FRONT_F_CT       0x04
#define REAROFF_F_END_STREAM 0x01

enum { RES_OK = 0, RES_BAD_LEN = 1, RES_BAD_CMD = 2, RES_BAD_VERSION = 3, RES_BAD_VALUE = 4 };
enum { PROFILE_PERF = 0, PROFILE_QUALITY = 1 };

typedef struct {
    uint8_t type;
    uint8_t flags;
    uint16_t bright_pm;
    uint16_t ct_k;
    uint16_t ms;
    uint8_t r, g, b;
    uint32_t value;
    uint32_t v2, v3;
} lamp_cmd_t;

static QueueHandle_t s_cmd_q = NULL;
static TaskHandle_t s_lamp_task = NULL;
static TaskHandle_t s_sup_task = NULL;
static volatile int64_t s_lamp_alive_us = 0;

// ---------------------------------------------------------------------------
// Runtime configuration (RAM only: NVS is never touched, the PC client pushes it after
// every boot). HTTP and UDP edit the shadow under s_cfg_mutex; the lamp task copies it
// to the active set at the top of its loop.
// ---------------------------------------------------------------------------
typedef struct {
    front_cfg_t front;
    rear_cfg_t rear;
    uint32_t rail_hold_ms;
    uint8_t profile;       // PROFILE_PERF / PROFILE_QUALITY (last loaded)
    uint8_t custom;        // 1 once a profile field was overridden after loading
    uint8_t diag;          // profile default for detailed diagnostics
    uint8_t fade;          // FADE_SMOOTH (default) / FADE_LINEAR; not part of a profile
} lamp_cfg_t;

static lamp_cfg_t s_cfg;                 // active (lamp task)
static lamp_cfg_t s_cfg_shadow;          // requested (HTTP / UDP)
static SemaphoreHandle_t s_cfg_mutex = NULL;
static volatile bool s_cfg_pending = false;

// Rear render tick (FRC1 hardware timer) while smoothing or dithering
static SemaphoreHandle_t s_tick_sem = NULL;
static bool s_tick_inited = false;
static bool s_tick_running = false;
static uint16_t s_tick_hz_running = 0;
static volatile uint32_t s_tick_count = 0;

// ---------------------------------------------------------------------------
// Lamp state (owned by the lamp task; other tasks only read it for status)
// ---------------------------------------------------------------------------
// fade_t and the fade curves: ease.h
static bool s_front_on = false;
static uint16_t s_front_bright_set = FRONT_BRIGHT_DEFAULT;
static uint16_t s_front_ct_set = FRONT_CT_DEFAULT;
static fade_t s_f_pm = {0, 0, 0, 0, 0, FADE_SMOOTH};
static fade_t s_f_mired = {1e6f / FRONT_CT_DEFAULT, 1e6f / FRONT_CT_DEFAULT, 0, 0, 0, FADE_SMOOTH};
static bool s_front_dirty = true;
static volatile float s_front_pm_cur = 0;
static volatile float s_front_ct_cur = FRONT_CT_DEFAULT;

static fade_t s_f_rgb[3];
static uint8_t s_solid_set[3] = {0, 0, 0};
static volatile uint8_t s_solid_cur[3] = {0, 0, 0};

// Rear frames are composed in a 16-bit domain that is linear in the WIRE value
// (65535 = wire 255). Legacy 8-bit sources pass the 0.1.x gamma/cap LUT first, DRGB16
// arrives already linear (the client did gamma, white balance and gamut mapping).
static uint16_t s_stream16[REAR_NCH];
static volatile bool s_stream_live = false;
static volatile uint32_t s_stream_src = 0;           // owner of the live stream (network order)
static volatile uint32_t s_prefer_ip = 0;            // network order; 0 = none (set from LAMP_PREFER_IP)
static uint32_t s_beacon_ip = 0;                     // network order; 0 = no beacon
static volatile uint32_t s_udp_ignored_src = 0;      // frames from another sender while a stream was live
static volatile uint32_t s_udp_preempts = 0;         // preferred source took over another sender's stream
static volatile uint8_t s_stream_kind = 0;     // 0 legacy 8-bit, 1 DRGB16
static bool s_stream_new = false;
static int64_t s_stream_expire_us = 0;         // 0 = never
static bool s_fb_active = false;
static int64_t s_fb_t0 = 0;
static int32_t s_fb_dur_us = STREAM_FALLBACK_MS * 1000;
static uint8_t s_fb_curve = FADE_SMOOTH;
static uint16_t s_fb_from16[REAR_NCH];

static uint16_t s_tgt16[REAR_NCH];
static uint8_t s_wire[REAR_NCH];
static uint8_t s_wire_sent[REAR_NCH];          // last frame the LEDs received intact
static bool s_wire_sent_valid = false;
static int64_t s_wire_sent_us = 0;
#define REAR_REFRESH_US 100000                 // re-send an unchanged frame at least this often
static bool s_rear_out_valid = false;
static bool s_rear_dirty = false;
static bool s_rear_more = false;               // render again on the next tick
static int64_t s_rear_last_render_us = 0;
static volatile bool s_rear_lit = false;
static volatile bool s_rear_limited = false;
static int64_t s_rear_lit_at = 0;
static int64_t s_front_lit_at = 0;

// Raw front PWM test mode (/pwmraw)
static volatile bool s_raw_active = false;
static int64_t s_raw_until_us = 0;
static front_pwm_t s_raw_pwm = {0, 0, 1000};

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------
static volatile bool s_diag_on = false;
static volatile uint32_t s_udp_rx_stream = 0;
static volatile uint32_t s_udp_rx_ctrl = 0;
static volatile uint32_t s_udp_superseded = 0;
static volatile uint32_t s_udp_bad = 0;          // sum of the four reasons below
static volatile uint32_t s_wled_foreign = 0;      // 21324: unknown protocol byte (another WLED-style
                                                  // device on the LAN): ignored, not "bad"
static volatile uint32_t s_foreign_last_ip = 0;   // last ignored datagram: source, port, length, head
static volatile uint16_t s_foreign_last_sport = 0;
static volatile uint16_t s_foreign_last_len = 0;
static volatile uint32_t s_foreign_last_head = 0;
static volatile uint32_t s_bad_wled_short = 0;    // 21324: too short / no pixel in range
static volatile uint32_t s_bad_ctrl_magic = 0;    // 21325: shorter than 4 bytes or not 'L'
static volatile uint32_t s_bad_ctrl_parse = 0;    // 21325: bad version / length / command / value
static volatile uint32_t s_bad_last_ip = 0;       // last bad datagram: source, port, length, head
static volatile uint16_t s_bad_last_sport = 0;
static volatile uint16_t s_bad_last_dport = 0;
static volatile uint16_t s_bad_last_len = 0;
static volatile uint32_t s_bad_last_head = 0;
static volatile uint32_t s_udp_late = 0;          // diag only
static volatile uint32_t s_udp_gap_worst_us = 0;  // diag only
static volatile uint32_t s_udp_gap_hist[5];       // diag only: 20-50, 50-100, 100-250, 250-500, >500 ms
static int64_t s_udp_last_rx_us = 0;
static volatile uint32_t s_stream_fps = 0;
static uint32_t s_fps_count = 0;
static int64_t s_fps_window_us = 0;
static volatile uint32_t s_loop_max_us = 0;       // diag only (CPU-cycle timed)
static volatile uint64_t s_loop_sum_us = 0;       // diag only
static volatile uint32_t s_loop_n = 0;            // diag only
static volatile uint32_t s_render_max_us = 0;     // diag only: rear_render + encode + start
static volatile uint64_t s_render_sum_us = 0;
static volatile uint32_t s_render_n = 0;
static volatile uint32_t s_rear_renders = 0;
static volatile uint32_t s_rear_skipped = 0;   // renders not sent: same wire bytes as the LEDs hold
static volatile uint32_t s_pwm_deferred = 0;
static volatile uint32_t s_cmd_q_full = 0;
static volatile uint32_t s_httpd_stack_min = 0xFFFFFFFFu;

// ============================================================================
// 1. BOOT-ONCE SAFETY: first thing in app_main(), before Wi-Fi/HW/HTTP
// ============================================================================
static void boot_once_arm_rollback(void)
{
    s_boot_us = esp_timer_get_time();
    s_running_part = esp_ota_get_running_partition();
    s_peer_part = esp_ota_get_next_update_partition(NULL);

    if (s_running_part == NULL || s_peer_part == NULL || s_peer_part == s_running_part) {
        s_boot_once_err = ESP_ERR_NOT_FOUND;
        ESP_LOGE(TAG, "BOOT-ONCE: could not identify peer OTA partition (run=%p peer=%p)",
                 s_running_part, s_peer_part);
        return;
    }

    // Point otadata back at the untouched stock slot at once, so ANY crash, watchdog
    // reset, deliberate reboot or power cut returns to stock. Only /confirm undoes this.
    s_boot_once_err = esp_ota_set_boot_partition(s_peer_part);
    const esp_partition_t *boot_now = esp_ota_get_boot_partition();
    s_boot_once_verified = (s_boot_once_err == ESP_OK && boot_now == s_peer_part);

    ESP_LOGI(TAG, "BOOT-ONCE: running=%s@0x%x peer=%s@0x%x set_boot=%d verified=%d",
             s_running_part->label, s_running_part->address,
             s_peer_part->label, s_peer_part->address,
             s_boot_once_err, s_boot_once_verified ? 1 : 0);
}

static int32_t uptime_s(void)
{
    return (int32_t)((esp_timer_get_time() - s_boot_us) / 1000000);
}

// One confirm attempt: point otadata at the running slot and read it back. Called by the
// supervisor (automatic, after CONFIRM_AFTER_S_DEF healthy seconds) and by POST /confirm.
static bool confirm_attempt(const char *why)
{
    if (s_confirm_mutex == NULL || xSemaphoreTake(s_confirm_mutex, pdMS_TO_TICKS(2000)) != pdTRUE) {
        return false;
    }
    bool ok = s_csm.confirmed;
    if (!ok && !s_csm.reverted && s_running_part != NULL) {
        esp_err_t err = esp_ota_set_boot_partition(s_running_part);
        bool verified = err == ESP_OK && esp_ota_get_boot_partition() == s_running_part;
        confirm_sm_result(&s_csm, uptime_s(), (int32_t)err, verified);
        ok = s_csm.confirmed;
        s_confirmed = ok;
        if (ok) {
            ESP_LOGI(TAG, "CONFIRMED (%s): boot stays on %s@0x%x", why, s_running_part->label,
                     s_running_part->address);
        } else {
            ESP_LOGE(TAG, "confirm (%s) failed: err=%d verified=%d, retry in %d s", why, err,
                     verified ? 1 : 0, CONFIRM_RETRY_S);
        }
    }
    xSemaphoreGive(s_confirm_mutex);
    return ok;
}

// ============================================================================
// 2. Wi-Fi STA (zero NVS), reconnect with backoff, optional WPA2 rescue AP
// ============================================================================
static bool ap_fallback_allowed(void)
{
    return strlen(WIFI_AP_PASSWORD) >= 8;
}

static void enable_fallback_ap(void)
{
    if (s_ap_active || !ap_fallback_allowed()) {
        return;
    }
    wifi_config_t ap_cfg;
    memset(&ap_cfg, 0, sizeof(ap_cfg));
    strncpy((char *)ap_cfg.ap.ssid, WIFI_AP_SSID, sizeof(ap_cfg.ap.ssid) - 1);
    ap_cfg.ap.ssid_len = strlen(WIFI_AP_SSID);
    ap_cfg.ap.channel = 6;
    ap_cfg.ap.max_connection = 2;
    strncpy((char *)ap_cfg.ap.password, WIFI_AP_PASSWORD, sizeof(ap_cfg.ap.password) - 1);
    ap_cfg.ap.authmode = WIFI_AUTH_WPA2_PSK;

    esp_wifi_set_mode(WIFI_MODE_APSTA);
    esp_wifi_set_config(ESP_IF_WIFI_AP, &ap_cfg);
    s_ap_active = true;
    ESP_LOGW(TAG, "Rescue SoftAP active: SSID=%s (192.168.4.1)", WIFI_AP_SSID);
}

static void disable_fallback_ap(void)
{
    if (!s_ap_active) {
        return;
    }
    esp_wifi_set_mode(WIFI_MODE_STA);
    s_ap_active = false;
    ESP_LOGI(TAG, "Rescue SoftAP off (STA back)");
}

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    if (base == WIFI_EVENT) {
        if (id == WIFI_EVENT_STA_START) {
            esp_wifi_connect();
        } else if (id == WIFI_EVENT_STA_DISCONNECTED) {
            if (s_sta_connected) {
                s_wifi_disconnects++;
                s_wifi_down_since_us = esp_timer_get_time();
            }
            s_sta_connected = false;
            strncpy(s_ip_str, "0.0.0.0", sizeof(s_ip_str));
            if (data) {
                s_wifi_last_reason = ((wifi_event_sta_disconnected_t *)data)->reason;
            }
            // First retry at once, then 1, 2, 4 ... 30 s (driven by the supervisor).
            if (s_backoff_ms == 0) {
                s_backoff_ms = 1000;
                s_wifi_reconnect_tries++;
                esp_wifi_connect();
            } else {
                s_reconnect_at_us = esp_timer_get_time() + (int64_t)s_backoff_ms * 1000;
                s_backoff_ms = s_backoff_ms >= 15000 ? 30000 : s_backoff_ms * 2;
            }
        }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *ev = (ip_event_got_ip_t *)data;
        snprintf(s_ip_str, sizeof(s_ip_str), IPSTR, IP2STR(&ev->ip_info.ip));
        s_backoff_ms = 0;
        s_reconnect_at_us = 0;
        s_sta_connected = true;
        ESP_LOGI(TAG, "Wi-Fi STA connected, IP=%s", s_ip_str);
    }
}

static void wifi_start_zero_nvs(void)
{
    tcpip_adapter_init();
    esp_err_t err = esp_event_loop_create_default();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        ESP_LOGE(TAG, "event_loop_create_default failed: %d", err);
    }

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    cfg.nvs_enable = 0;  // NEVER touch the vendor NVS
    err = esp_wifi_init(&cfg);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_wifi_init failed: %d", err);
        return;
    }
    esp_wifi_set_storage(WIFI_STORAGE_RAM);

    esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, &wifi_event_handler, NULL);
    esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, &wifi_event_handler, NULL);

    wifi_config_t sta_cfg;
    memset(&sta_cfg, 0, sizeof(sta_cfg));
    strncpy((char *)sta_cfg.sta.ssid, WIFI_STA_SSID, sizeof(sta_cfg.sta.ssid) - 1);
    strncpy((char *)sta_cfg.sta.password, WIFI_STA_PASSWORD, sizeof(sta_cfg.sta.password) - 1);
    sta_cfg.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;

    s_wifi_down_since_us = esp_timer_get_time();
    esp_wifi_set_mode(WIFI_MODE_STA);
    esp_wifi_set_config(ESP_IF_WIFI_STA, &sta_cfg);
    esp_wifi_start();
    // No modem sleep: a sleeping radio adds tens of ms to every frame.
    esp_wifi_set_ps(WIFI_PS_NONE);
    ESP_LOGI(TAG, "Wi-Fi STA connecting to %s...", WIFI_STA_SSID);
}

// ============================================================================
// 3. Fades
// ============================================================================
// fade_value, fade_active, fade_to: ease.h (pure maths, host-tested).

// ============================================================================
// 4. Configuration and profiles
// ============================================================================
static void profile_load(lamp_cfg_t *c, uint8_t profile)
{
    c->profile = profile == PROFILE_QUALITY ? PROFILE_QUALITY : PROFILE_PERF;
    c->custom = 0;
    c->rear.dither_floor = 64;
    c->rear.dither_max = 64;
    c->rear.tick_hz = 250;
    if (c->profile == PROFILE_QUALITY) {
        c->rear.dither = 1;
        c->rear.rise_ms = 15;
        c->rear.fall_ms = 30;
    } else {
        c->rear.dither = 0;
        c->rear.rise_ms = 0;
        c->rear.fall_ms = 0;
    }
}

static void cfg_defaults(lamp_cfg_t *c)
{
    memset(c, 0, sizeof(*c));
    lamp_hw_cfg_defaults(&c->front);
    rear_cfg_defaults(&c->rear);
    c->rail_hold_ms = RAIL_HOLD_MS_DEF;
    profile_load(c, PROFILE_PERF);
}

// HTTP/UDP side: edit s_cfg_shadow between cfg_lock() and cfg_commit()/cfg_unlock().
static bool cfg_lock(void)
{
    return s_cfg_mutex != NULL && xSemaphoreTake(s_cfg_mutex, pdMS_TO_TICKS(100)) == pdTRUE;
}

static void cfg_commit(void)
{
    lamp_hw_cfg_sanitize(&s_cfg_shadow.front);
    rear_cfg_sanitize(&s_cfg_shadow.rear);
    if (s_cfg_shadow.rail_hold_ms > RAIL_HOLD_MS_MAX) {
        s_cfg_shadow.rail_hold_ms = RAIL_HOLD_MS_MAX;
    }
    if (s_cfg_shadow.fade != FADE_LINEAR) {
        s_cfg_shadow.fade = FADE_SMOOTH;
    }
    s_cfg_pending = true;
    xSemaphoreGive(s_cfg_mutex);
}

static void cfg_unlock(void)
{
    xSemaphoreGive(s_cfg_mutex);
}

// Profile switch from HTTP or UDP. Detailed diagnostics go off with either profile.
static bool cfg_set_profile(uint8_t profile)
{
    if (!cfg_lock()) {
        return false;
    }
    profile_load(&s_cfg_shadow, profile);
    cfg_commit();
    s_diag_on = false;
    ws2812_hspi_set_diag(false);
    return true;
}

static void IRAM_ATTR tick_isr(void *arg)
{
    (void)arg;
    s_tick_count++;
    BaseType_t woken = pdFALSE;
    xSemaphoreGiveFromISR(s_tick_sem, &woken);
    if (woken == pdTRUE) {
        portYIELD_FROM_ISR();
    }
}

static int64_t s_tick_wake_us = 0;

// Arm the next render tick one period after the last wake (the frame of this tick is
// finished by now). Lamp task only.
static void tick_rearm(void)
{
    if (!s_tick_running || s_tick_hz_running == 0) {
        return;
    }
    int64_t period = 1000000 / s_tick_hz_running;
    int64_t rem = period - (mono_us() - s_tick_wake_us);
    if (rem < 20) rem = 20;
    if (rem > period) rem = period;
    hw_timer_alarm_us((uint32_t)rem, false);
}

// Run the FRC1 render tick only while smoothing or dithering is configured.
static void tick_update(void)
{
    bool want = rear_wants_tick() && s_tick_sem != NULL;
    if (want && !s_tick_inited) {
        if (hw_timer_init(tick_isr, NULL) == ESP_OK) {
            s_tick_inited = true;
        } else {
            ESP_LOGE(TAG, "hw_timer_init failed: rear tick falls back to %d ms", TICK_ACTIVE_MS);
            s_tick_sem = NULL;   // never try again; the loop uses the select timeout
            want = false;
        }
    }
    if (want) {
        // One-shot, re-armed by the lamp task after each render (tick_rearm), so the tick
        // interrupt never lands while a WS2812 frame is being clocked out.
        uint16_t hz = s_cfg.rear.tick_hz;
        if (!s_tick_running || s_tick_hz_running != hz) {
            if (hw_timer_alarm_us(1000000u / hz, false) == ESP_OK) {
                s_tick_running = true;
                s_tick_hz_running = hz;
            }
        }
    } else if (s_tick_running) {
        hw_timer_disarm();
        s_tick_running = false;
        s_tick_hz_running = 0;
    }
}

// Lamp task: take over a pending configuration.
static void cfg_apply_pending(void)
{
    if (!s_cfg_pending || s_cfg_mutex == NULL) {
        return;
    }
    if (xSemaphoreTake(s_cfg_mutex, 0) != pdTRUE) {
        return;   // being edited: next loop
    }
    s_cfg = s_cfg_shadow;
    s_cfg_pending = false;
    xSemaphoreGive(s_cfg_mutex);
    lamp_hw_set_cfg(&s_cfg.front);
    rear_set_cfg(&s_cfg.rear);
    tick_update();
    if (s_front_ct_set < s_cfg.front.warm_k) s_front_ct_set = s_cfg.front.warm_k;
    if (s_front_ct_set > s_cfg.front.cold_k) s_front_ct_set = s_cfg.front.cold_k;
    s_front_dirty = true;
    s_rear_dirty = true;
}

// ============================================================================
// 5. Commands
// ============================================================================
static void end_stream(int64_t now, uint32_t fade_ms)
{
    if (!s_stream_live) {
        return;
    }
    s_stream_live = false;
    s_stream_new = false;
    s_stream_src = 0;            // owner released: the next sender starts a new stream
    memcpy(s_fb_from16, s_stream16, sizeof(s_fb_from16));
    s_fb_active = fade_ms > 0;
    s_fb_t0 = now;
    s_fb_dur_us = (int32_t)(fade_ms * 1000u);
    s_fb_curve = s_cfg.fade;
    s_rear_dirty = true;
}

static void apply_cmd(const lamp_cmd_t *c, int64_t now)
{
    switch (c->type) {
    case CMD_FRONT: {
        bool on = (c->flags & FRONT_F_ON) != 0;
        if (c->flags & FRONT_F_BRIGHT) {
            uint16_t b = c->bright_pm > FRONT_PM_MAX ? FRONT_PM_MAX : c->bright_pm;
            if (b == 0) {
                on = false;
            } else {
                s_front_bright_set = b;
            }
        }
        if (c->flags & FRONT_F_CT) {
            uint16_t ct = c->ct_k;
            if (ct < s_cfg.front.warm_k) ct = s_cfg.front.warm_k;
            if (ct > s_cfg.front.cold_k) ct = s_cfg.front.cold_k;
            s_front_ct_set = ct;
            fade_to(&s_f_mired, 1e6f / (float)ct, c->ms, now, s_cfg.fade);
        }
        s_front_on = on;
        fade_to(&s_f_pm, on ? (float)s_front_bright_set : 0.0f, c->ms, now, s_cfg.fade);
        s_front_dirty = true;
        break;
    }
    case CMD_REAR_SOLID:
        s_solid_set[0] = c->r;
        s_solid_set[1] = c->g;
        s_solid_set[2] = c->b;
        for (int i = 0; i < 3; ++i) {
            fade_to(&s_f_rgb[i], (float)s_solid_set[i], c->ms, now, s_cfg.fade);
        }
        s_rear_dirty = true;
        break;
    case CMD_REAR_OFF:
        memset(s_solid_set, 0, sizeof(s_solid_set));
        for (int i = 0; i < 3; ++i) {
            fade_to(&s_f_rgb[i], 0.0f, c->ms, now, s_cfg.fade);
        }
        if (c->flags & REAROFF_F_END_STREAM) {
            end_stream(now, c->ms);
        }
        s_rear_dirty = true;
        break;
    case CMD_PWMRAW:
        s_raw_pwm.cw_us = c->value;
        s_raw_pwm.ww_us = c->v2;
        s_raw_pwm.period_us = c->v3;
        s_raw_active = true;
        s_raw_until_us = now + RAW_TIMEOUT_US;
        s_front_dirty = true;
        break;
    case CMD_PWMRAW_OFF:
        s_raw_active = false;
        s_front_dirty = true;
        break;
    case CMD_SET_GAMMA:
        ws2812_hspi_set_gamma(c->value != 0);
        s_rear_dirty = true;
        break;
    default:
        break;
    }
}

static bool queue_cmd(const lamp_cmd_t *c)
{
    if (!s_cmd_q || xQueueSend(s_cmd_q, c, pdMS_TO_TICKS(50)) != pdTRUE) {
        s_cmd_q_full++;
        return false;
    }
    return true;
}

// ============================================================================
// 6. Output: front PWM, rear frames, power rail
// ============================================================================
static void step_front(int64_t now)
{
    if (s_raw_active && now >= s_raw_until_us) {
        s_raw_active = false;      // test mode not refreshed: back to normal control
        s_front_dirty = true;
    }
    bool animating = fade_active(&s_f_pm, now) || fade_active(&s_f_mired, now);
    bool kicking = lamp_hw_kick_active();
    if (!animating && !s_front_dirty && !kicking) {
        return;
    }
    float pm = fade_value(&s_f_pm, now);
    float mired = fade_value(&s_f_mired, now);
    float ct = 1e6f / mired;
    s_front_pm_cur = pm;
    s_front_ct_cur = ct;

    front_pwm_t p;
    front_apply_t r;
    if (s_raw_active) {
        p = s_raw_pwm;
        if (p.cw_us | p.ww_us) {
            lamp_hw_set_rail(true);
        }
        r = lamp_hw_front_apply_raw(&p, mono_us());
    } else {
        lamp_hw_front_compute(pm, ct, &p);
        if (p.cw_us | p.ww_us) {
            lamp_hw_set_rail(true);   // rail first (with its settle time), then light
        }
        r = lamp_hw_front_apply(&p, mono_us());
    }
    if (r == FRONT_APPLY_OK) {
        s_front_dirty = animating;   // keep stepping while a fade runs
    } else {
        s_front_dirty = true;        // SDK update pending or kick running: next tick
        if (r == FRONT_APPLY_DEFER) {
            s_pwm_deferred++;
        }
    }
}

// Re-send after a torn frame: two tries, then the next tick tries again.
static void finish_rear_frame(void)
{
    for (int attempt = 0;; ++attempt) {
        if (!ws2812_hspi_wait_idle(8) || !ws2812_hspi_take_torn()) {
            break;
        }
        if (attempt >= 2) {
            s_rear_dirty = true;
            break;
        }
        ws2812_hspi_retransmit();
    }
}

static void output_rear(int64_t now, bool force)
{
    uint32_t c0 = cyc_now();
    // A settled output must not jump on the next change: smoothing advances at most one
    // render tick per render.
    uint32_t max_dt = s_tick_running ? 1000000u / s_cfg.rear.tick_hz : (uint32_t)TICK_ACTIVE_MS * 1000u;
    int64_t dt64 = s_rear_last_render_us ? now - s_rear_last_render_us : (int64_t)max_dt;
    uint32_t dt = dt64 < 0 ? 0u : (dt64 > (int64_t)max_dt ? max_dt : (uint32_t)dt64);
    uint32_t flags = rear_render(s_wire, dt);
    s_rear_last_render_us = now;
    s_rear_renders++;
    s_rear_more = (flags & REAR_F_MORE) != 0;
    s_rear_limited = (flags & REAR_F_LIMIT) != 0;
    bool want_lit = (flags & REAR_F_LIT) != 0;

    if (!want_lit && !lamp_hw_power_rail_on()) {
        // LEDs are unpowered and therefore dark: do not drive data into them.
        s_rear_out_valid = true;
        s_rear_lit = false;
        s_rear_dirty = false;
        return;
    }
    // Every transfer can collide with Wi-Fi interrupt latency (torn frame); do not send
    // what the LEDs already show (dithered output that did not change, a repeated stream
    // frame), except for a periodic refresh.
    if (!force && s_wire_sent_valid && lamp_hw_power_rail_on() && (now - s_wire_sent_us) < REAR_REFRESH_US &&
        memcmp(s_wire, s_wire_sent, sizeof(s_wire)) == 0) {
        s_rear_skipped++;
        s_rear_dirty = false;
        if (want_lit) {
            s_rear_lit_at = now;       // still lit: keeps the rail hold running
        }
        return;
    }
    if (want_lit) {
        lamp_hw_set_rail(true);
    }
    bool shown = ws2812_hspi_show(s_wire, WS2812_NUM_LEDS);
    if (s_diag_on) {
        uint32_t us = (cyc_now() - c0) / cyc_per_us();
        if (us > s_render_max_us) s_render_max_us = us;
        s_render_sum_us += us;
        s_render_n++;
    }
    if (!shown) {
        s_rear_dirty = true;   // line stayed busy; try again next tick
        return;
    }
    s_rear_out_valid = true;
    s_rear_dirty = false;
    s_rear_lit = want_lit;
    if (want_lit) {
        s_rear_lit_at = now;
    }
    // Wait for the frame (blocked on the ISR notification, ~1.2 ms).
    finish_rear_frame();
    if (s_rear_dirty) {
        s_wire_sent_valid = false;     // still torn after the re-sends
    } else {
        memcpy(s_wire_sent, s_wire, sizeof(s_wire));
        s_wire_sent_valid = true;
        s_wire_sent_us = now;
    }
}

static inline uint16_t legacy16(uint8_t v)
{
    return (uint16_t)(ws2812_hspi_legacy_map(v) * 257u);
}

static void step_rear(int64_t now)
{
    if (s_stream_live && s_stream_expire_us != 0 && now >= s_stream_expire_us) {
        end_stream(now, STREAM_FALLBACK_MS);
    }

    uint16_t solid16[3];
    for (int i = 0; i < 3; ++i) {
        float f = fade_value(&s_f_rgb[i], now);
        int v = (int)(f + 0.5f);
        uint8_t b = (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
        s_solid_cur[i] = b;
        solid16[i] = legacy16(b);
    }

    bool force = s_rear_dirty || !s_rear_out_valid;
    bool stream_frame = false;
    if (s_stream_live) {
        memcpy(s_tgt16, s_stream16, sizeof(s_tgt16));
        if (s_stream_new) {
            s_stream_new = false;
            stream_frame = true;   // rendered at once; sent only if the wire bytes changed
        }
    } else {
        if (s_fb_active) {
            int64_t dt = now - s_fb_t0;
            if (dt >= s_fb_dur_us || s_fb_dur_us <= 0) {
                s_fb_active = false;
            } else {
                // Cross-fade in the wire-linear domain, along the fade curve.
                uint32_t t = fade_ease_q16((uint32_t)(((int64_t)dt << 16) / s_fb_dur_us), s_fb_curve);
                for (size_t i = 0; i < REAR_NCH; ++i) {
                    int32_t a = s_fb_from16[i];
                    int32_t b = solid16[i % 3u];
                    s_tgt16[i] = (uint16_t)(a + (int32_t)(((int64_t)(b - a) * (int64_t)t) >> 16));
                }
            }
        }
        if (!s_fb_active) {
            for (size_t i = 0; i < WS2812_NUM_LEDS; ++i) {
                s_tgt16[i * 3u + 0u] = solid16[0];
                s_tgt16[i * 3u + 1u] = solid16[1];
                s_tgt16[i * 3u + 2u] = solid16[2];
            }
        }
    }
    bool changed = rear_set_target(s_tgt16);
    if (changed || force || stream_frame || s_rear_more) {
        output_rear(now, force);
    }
}

static void step_rail(int64_t now)
{
    if (lamp_hw_front_lit() || s_raw_active) {
        s_front_lit_at = now;
    }
    if (!lamp_hw_power_rail_on()) {
        return;
    }
    bool front_need = s_front_on || s_raw_active || lamp_hw_front_lit() || fade_active(&s_f_pm, now) ||
                      s_front_dirty || lamp_hw_kick_active();
    int64_t hold = (int64_t)s_cfg.rail_hold_ms * 1000;
    bool recent = (now - s_rear_lit_at) < hold || (now - s_front_lit_at) < hold;
    // PWM is at 0 and the last rear frame was sent dark.
    if (!front_need && !s_rear_lit && !recent && !ws2812_hspi_busy()) {
        lamp_hw_set_rail(false);
        s_wire_sent_valid = false;     // unpowered LEDs forget their state
    }
}

// ============================================================================
// 7. UDP: WLED realtime (21324) and binary control (21325) in the lamp task
// ============================================================================
static int udp_bind(uint16_t port)
{
    int sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_IP);
    if (sock < 0) {
        ESP_LOGE(TAG, "UDP socket :%u failed: errno=%d", port, errno);
        return -1;
    }
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons(port);
    if (bind(sock, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        ESP_LOGE(TAG, "UDP bind :%u failed: errno=%d", port, errno);
        close(sock);
        return -1;
    }
    return sock;
}

enum { WLED_OK = 0, WLED_BAD_PROTO, WLED_BAD_SHORT };

// One realtime packet into s_stream16. Legacy 8-bit values go through the 0.1.x gamma/cap
// LUT (ws2812_hspi_legacy_map) exactly as before; DRGB16 values are taken as they are.
// Only whole frames with a short timeout are accepted (stream_frame.h).
static int parse_wled(const uint8_t *p, int n, uint8_t *timeout_s, uint8_t *kind)
{
    if (!stream_frame_ok(p, n, WS2812_NUM_LEDS)) {
        bool ours = n >= 1 && (p[0] == STREAM_PROTO_DRGB || p[0] == STREAM_PROTO_DRGB16) &&
                    !stream_frame_is_gs(p, n);
        return ours ? WLED_BAD_SHORT : WLED_BAD_PROTO;
    }
    if (p[0] == STREAM_PROTO_DRGB) {
        for (size_t i = 0; i < WS2812_NUM_LEDS * 3u; ++i) {
            s_stream16[i] = legacy16(p[2 + i]);
        }
        *kind = 0;
    } else {
        const uint8_t *q = p + 2;  // linear light
        for (size_t i = 0; i < WS2812_NUM_LEDS * 3u; ++i, q += 2) {
            s_stream16[i] = (uint16_t)(q[0] | ((uint16_t)q[1] << 8));
        }
        *kind = 1;
    }
    *timeout_s = p[1];
    return WLED_OK;
}

static void note_bad(const struct sockaddr_in *from, uint16_t dport, const uint8_t *p, int n)
{
    s_udp_bad++;
    s_bad_last_ip = from->sin_addr.s_addr;
    s_bad_last_sport = ntohs(from->sin_port);
    s_bad_last_dport = dport;
    s_bad_last_len = (uint16_t)(n < 0 ? 0 : n);
    uint32_t h = 0;
    for (int i = 0; i < 4; ++i) {
        h = (h << 8) | (i < n ? p[i] : 0u);
    }
    s_bad_last_head = h;
}

static void note_foreign(const struct sockaddr_in *from, const uint8_t *p, int n)
{
    s_wled_foreign++;
    s_foreign_last_ip = from->sin_addr.s_addr;
    s_foreign_last_sport = ntohs(from->sin_port);
    s_foreign_last_len = (uint16_t)(n < 0 ? 0 : n);
    uint32_t h = 0;
    for (int i = 0; i < 4; ++i) {
        h = (h << 8) | (i < n ? p[i] : 0u);
    }
    s_foreign_last_head = h;
}

static void drain_wled(int sock, int64_t now)
{
    static uint8_t pkt[256];   // DRGB16 for 40 LEDs is 242 bytes
    int got = 0;
    uint8_t timeout_s = 2;
    uint8_t kind = s_stream_kind;
    bool updated = false;
    // A stream past its timeout no longer holds the source (step_rear ends it after this).
    bool live = s_stream_live && !(s_stream_expire_us != 0 && now >= s_stream_expire_us);
    uint32_t owner = live ? s_stream_src : 0;
    uint32_t pending_owner = owner;
    for (int i = 0; i < 16; ++i) {
        struct sockaddr_in from;
        socklen_t flen = sizeof(from);
        int n = recvfrom(sock, pkt, sizeof(pkt), MSG_DONTWAIT, (struct sockaddr *)&from, &flen);
        if (n < 0) {
            break;
        }
        // Source arbitration before the packet touches the stream buffer (anything that
        // is not a frame falls through to parse_wled and is counted there).
        if (stream_frame_ok(pkt, n, WS2812_NUM_LEDS)) {
            uint32_t src = from.sin_addr.s_addr;
            arb_result_t a = stream_arb_decide(live, owner, s_prefer_ip, src);
            if (a == ARB_IGNORE) {
                s_udp_ignored_src++;
                continue;
            }
            if (a == ARB_PREEMPT) {
                s_udp_preempts++;
            }
            pending_owner = src;
        }
        // Packets are applied in order; only one frame is
        // rendered for the whole batch, so older frames are effectively dropped.
        int r = parse_wled(pkt, n, &timeout_s, &kind);
        if (r == WLED_OK) {
            updated = true;
            got++;
            live = true;
            owner = pending_owner;
        } else {
            if (r == WLED_BAD_PROTO) {
                // Not a protocol this lamp speaks (e.g. another device's WLED sync/notifier
                // broadcast on 21324): ignored silently, counted apart from "bad".
                note_foreign(&from, pkt, n);
            } else {
                s_bad_wled_short++;
                note_bad(&from, WLED_UDP_PORT, pkt, n);
            }
        }
    }
    if (!updated) {
        return;
    }
    s_stream_kind = kind;
    s_udp_rx_stream += (uint32_t)got;
    s_udp_superseded += (uint32_t)(got - 1);
    s_fps_count++;
    if (s_diag_on && s_udp_last_rx_us != 0 && s_stream_live) {
        int64_t g = now - s_udp_last_rx_us;
        uint32_t gap = g < 0 ? 0u : (g > 0x7FFFFFFF ? 0x7FFFFFFFu : (uint32_t)g);
        if (gap > s_udp_gap_worst_us) s_udp_gap_worst_us = gap;
        if (gap > UDP_LATE_US) s_udp_late++;
        if (gap >= 20000) {
            int b = gap < 50000 ? 0 : gap < 100000 ? 1 : gap < 250000 ? 2 : gap < 500000 ? 3 : 4;
            s_udp_gap_hist[b]++;
        }
    }
    s_udp_last_rx_us = now;
    s_stream_src = owner;
    s_stream_live = true;
    s_stream_new = true;
    s_fb_active = false;
    s_stream_expire_us = now + (int64_t)timeout_s * 1000000;
}

static inline uint16_t rd16(const uint8_t *p) { return (uint16_t)(p[0] | ((uint16_t)p[1] << 8)); }
static inline void wr16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }

static uint8_t parse_ctrl(const uint8_t *p, int n, lamp_cmd_t *c)
{
    memset(c, 0, sizeof(*c));
    if (p[1] != 1) {
        return RES_BAD_VERSION;
    }
    c->type = p[2];
    switch (c->type) {
    case CMD_FRONT:
        if (n < 11) return RES_BAD_LEN;
        c->flags = p[4];
        c->bright_pm = rd16(p + 5);
        c->ct_k = rd16(p + 7);
        c->ms = rd16(p + 9);
        return RES_OK;
    case CMD_REAR_SOLID:
        if (n < 9) return RES_BAD_LEN;
        c->r = p[4];
        c->g = p[5];
        c->b = p[6];
        c->ms = rd16(p + 7);
        return RES_OK;
    case CMD_REAR_OFF:
        if (n < 7) return RES_BAD_LEN;
        c->flags = p[4];
        c->ms = rd16(p + 5);
        return RES_OK;
    case CMD_STATUS:
        return RES_OK;
    case CMD_PROFILE:
        if (n < 5) return RES_BAD_LEN;
        if (p[4] > PROFILE_QUALITY) return RES_BAD_VALUE;
        c->value = p[4];
        return RES_OK;
    default:
        return RES_BAD_CMD;
    }
}

static int build_status(uint8_t *o, uint8_t seq, uint8_t result)
{
    front_pwm_t pwm;
    lamp_hw_front_get_applied(&pwm);
    wifi_ap_record_t ap;
    int8_t rssi = (s_sta_connected && esp_wifi_sta_get_ap_info(&ap) == ESP_OK) ? ap.rssi : 0;
    uint8_t flags = 0;
    if (s_front_on) flags |= 0x01;
    if (pwm.cw_us | pwm.ww_us) flags |= 0x02;
    if (s_stream_live) flags |= 0x04;
    if (s_rear_lit) flags |= 0x08;
    if (lamp_hw_power_rail_on()) flags |= 0x10;
    if (s_confirmed) flags |= 0x20;
    if (s_ap_active) flags |= 0x40;
    float pm = s_front_pm_cur;
    float ct = s_front_ct_cur;
    uint32_t up = (uint32_t)uptime_s();

    o[0] = 'L';
    o[1] = 1;
    o[2] = CMD_STATUS_REPLY;
    o[3] = seq;
    o[4] = result;
    o[5] = flags;
    wr16(o + 6, s_front_on ? s_front_bright_set : 0);
    wr16(o + 8, (uint16_t)(pm + 0.5f));
    wr16(o + 10, s_front_ct_set);
    wr16(o + 12, (uint16_t)(ct + 0.5f));
    o[14] = s_solid_set[0];
    o[15] = s_solid_set[1];
    o[16] = s_solid_set[2];
    o[17] = s_solid_cur[0];
    o[18] = s_solid_cur[1];
    o[19] = s_solid_cur[2];
    o[20] = (uint8_t)up;
    o[21] = (uint8_t)(up >> 8);
    o[22] = (uint8_t)(up >> 16);
    o[23] = (uint8_t)(up >> 24);
    o[24] = (uint8_t)rssi;
    o[25] = FW_MAJOR;
    o[26] = FW_MINOR;
    o[27] = FW_PATCH;
    o[28] = (uint8_t)(s_cfg_shadow.profile | (s_cfg_shadow.custom ? 0x80u : 0u));
    uint8_t f2 = 0;
    if (s_raw_active) f2 |= 0x01;
    if (lamp_hw_kick_active()) f2 |= 0x02;
    if (s_rear_limited) f2 |= 0x04;
    if (s_tick_running) f2 |= 0x08;
    if (s_stream_live && s_stream_kind == 1) f2 |= 0x10;
    o[29] = f2;
    // 1.2.0: operating information (see PROTOCOL.md "0x84 status reply").
    dial_stats_t ds;
    dial_get_stats(&ds);
    uint32_t heap = esp_get_free_heap_size();
    o[30] = (uint8_t)esp_reset_reason();
    wr16(o + 31, board_adc_raw());
    wr16(o + 33, heap > 0xFFFF ? 0xFFFF : (uint16_t)heap);
    o[35] = ds.seq;
    return 36;
}

static void drain_ctrl(int sock, int64_t now)
{
    static uint8_t pkt[64];
    static uint8_t reply[40];
    for (int i = 0; i < 8; ++i) {
        struct sockaddr_in from;
        socklen_t flen = sizeof(from);
        int n = recvfrom(sock, pkt, sizeof(pkt), MSG_DONTWAIT, (struct sockaddr *)&from, &flen);
        if (n < 0) {
            break;
        }
        if (n < 4 || pkt[0] != 'L') {
            s_bad_ctrl_magic++;
            note_bad(&from, CTRL_UDP_PORT, pkt, n);
            continue;
        }
        s_udp_rx_ctrl++;
        lamp_cmd_t c;
        uint8_t res = parse_ctrl(pkt, n, &c);
        if (res == RES_OK) {
            if (c.type == CMD_PROFILE) {
                if (!cfg_set_profile((uint8_t)c.value)) {
                    res = RES_BAD_VALUE;
                }
            } else if (c.type != CMD_STATUS) {
                apply_cmd(&c, now);
            }
        } else {
            s_bad_ctrl_parse++;
            note_bad(&from, CTRL_UDP_PORT, pkt, n);
        }
        uint8_t seq = pkt[3];
        if (c.type == CMD_STATUS && res == RES_OK) {
            // A status client also gets the wireless dial's events (dial.c).
            dial_note_peer(from.sin_addr.s_addr, from.sin_port);
        }
        if (c.type == CMD_STATUS || seq != 0) {
            int len = build_status(reply, seq, res);
            sendto(sock, reply, (size_t)len, 0, (struct sockaddr *)&from, flen);
        }
    }
}

static void lamp_task(void *arg)
{
    (void)arg;
    ws2812_hspi_set_owner(xTaskGetCurrentTaskHandle());
    int s_wled = udp_bind(WLED_UDP_PORT);
    int s_ctrl = udp_bind(CTRL_UDP_PORT);
    ESP_LOGI(TAG, "UDP: WLED realtime :%d (%s), control :%d (%s)",
             WLED_UDP_PORT, s_wled >= 0 ? "ok" : "FAIL", CTRL_UDP_PORT, s_ctrl >= 0 ? "ok" : "FAIL");
    s_fps_window_us = mono_us();

    for (;;) {
        cfg_apply_pending();
        int64_t now = mono_us();
        bool active = s_front_dirty || s_rear_dirty || s_fb_active || s_rear_more || s_raw_active ||
                      lamp_hw_kick_active() ||
                      fade_active(&s_f_pm, now) || fade_active(&s_f_mired, now) ||
                      fade_active(&s_f_rgb[0], now) || fade_active(&s_f_rgb[1], now) ||
                      fade_active(&s_f_rgb[2], now);
        uint32_t tick_ms = active ? TICK_ACTIVE_MS : TICK_IDLE_MS;

        if (s_rear_more && s_tick_running && s_tick_sem != NULL) {
            // Smoothing/dithering in progress: run on the FRC1 render tick (100-400 Hz)
            // and poll the sockets once per tick (adds <= one tick of latency).
            xSemaphoreTake(s_tick_sem, 2);
            now = mono_us();
            s_tick_wake_us = now;
            if (s_wled >= 0) drain_wled(s_wled, now);
            if (s_ctrl >= 0) drain_ctrl(s_ctrl, now);
        } else if (s_wled >= 0 || s_ctrl >= 0) {
            // Event driven: wake on a packet or after one lamp tick.
            fd_set rf;
            FD_ZERO(&rf);
            int maxfd = -1;
            if (s_wled >= 0) { FD_SET(s_wled, &rf); maxfd = s_wled; }
            if (s_ctrl >= 0) { FD_SET(s_ctrl, &rf); if (s_ctrl > maxfd) maxfd = s_ctrl; }
            struct timeval tv = {.tv_sec = 0, .tv_usec = (int)tick_ms * 1000};
            int sel = select(maxfd + 1, &rf, NULL, NULL, &tv);
            now = mono_us();
            if (sel > 0) {
                if (s_wled >= 0 && FD_ISSET(s_wled, &rf)) drain_wled(s_wled, now);
                if (s_ctrl >= 0 && FD_ISSET(s_ctrl, &rf)) drain_ctrl(s_ctrl, now);
            } else if (sel < 0) {
                vTaskDelay(1);
            }
        } else {
            vTaskDelay(pdMS_TO_TICKS(tick_ms));
            now = mono_us();
        }
        // Work time is measured in CPU cycles (tick-safe), not with esp_timer_get_time().
        uint32_t c_work = cyc_now();
        s_lamp_alive_us = now;

        lamp_cmd_t c;
        while (s_cmd_q && xQueueReceive(s_cmd_q, &c, 0) == pdTRUE) {
            apply_cmd(&c, now);
        }

        step_front(now);
        step_rear(now);
        step_rail(mono_us());
        if (s_rear_more && s_tick_running) {
            tick_rearm();
        }

        if (now - s_fps_window_us >= 1000000) {
            s_stream_fps = s_fps_count;
            s_fps_count = 0;
            s_fps_window_us = now;
        }
        if (s_diag_on) {
            uint32_t dt = (cyc_now() - c_work) / cyc_per_us();
            if (dt > s_loop_max_us) s_loop_max_us = dt;
            s_loop_sum_us += dt;
            s_loop_n++;
        }
    }
}

// ============================================================================
// 8. HTTP: status, diagnostics, control (port 80). No OTA endpoint: from this app
//    the only other slot is the stock image, which must never be written.
// ============================================================================
static esp_err_t send_str(httpd_req_t *req, const char *s)
{
    return httpd_resp_send(req, s, (ssize_t)strlen(s));
}

static esp_err_t send_str_chunk(httpd_req_t *req, const char *s)
{
    if (!s) return httpd_resp_send_chunk(req, NULL, 0);
    return httpd_resp_send_chunk(req, s, (ssize_t)strlen(s));
}

static esp_err_t send_err(httpd_req_t *req, const char *status, const char *msg)
{
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "text/plain");
    return send_str(req, msg);
}

static bool query_param_int(const char *query, const char *key, int *out)
{
    char val[16];
    if (httpd_query_key_value(query, key, val, sizeof(val)) == ESP_OK) {
        *out = atoi(val);
        return true;
    }
    return false;
}

// Decimal with up to two fraction digits, as hundredths ("41.5" -> 4150). No sign.
static bool query_param_cent(const char *query, const char *key, int *out)
{
    char val[16];
    if (httpd_query_key_value(query, key, val, sizeof(val)) != ESP_OK) {
        return false;
    }
    int ip = 0, fp = 0, fd = 0;
    bool any = false, dot = false;
    for (const char *c = val; *c; ++c) {
        if (*c == '.' && !dot) {
            dot = true;
        } else if (*c >= '0' && *c <= '9') {
            any = true;
            if (!dot) {
                if (ip < 1000000) ip = ip * 10 + (*c - '0');
            } else if (fd < 2) {
                fp = fp * 10 + (*c - '0');
                fd++;
            }
        } else {
            return false;
        }
    }
    if (!any) {
        return false;
    }
    if (fd == 1) fp *= 10;
    *out = ip * 100 + fp;
    return true;
}

static void note_httpd_stack(void)
{
    uint32_t w = (uint32_t)uxTaskGetStackHighWaterMark(NULL);
    if (w < s_httpd_stack_min) s_httpd_stack_min = w;
}

static int32_t deadman_remaining(void)
{
    if (s_confirmed || s_keepalive) return -1;   // no dead-man once confirmed
    int32_t rem = DEADMAN_TIMEOUT_S - uptime_s();
    return rem < 0 ? 0 : rem;
}

static int32_t wifi_revert_remaining(void)
{
    if (s_confirmed || s_sta_connected) return -1;
    int32_t down = (int32_t)((esp_timer_get_time() - s_wifi_down_since_us) / 1000000);
    int32_t rem = (int32_t)s_wifi_revert_s - down;
    return rem < 0 ? 0 : rem;
}

static int clampi(int v, int lo, int hi)
{
    return v < lo ? lo : (v > hi ? hi : v);
}

static bool query_param_str(const char *query, const char *key, char *out, size_t len)
{
    return httpd_query_key_value(query, key, out, len) == ESP_OK;
}

static const char *jbool(bool b) { return b ? "true" : "false"; }
static const char *fade_name(uint8_t curve) { return curve == FADE_LINEAR ? "linear" : "smooth"; }

static esp_err_t send_json_buf(httpd_req_t *req, const char *buf, int len, size_t cap)
{
    if (len < 0 || len >= (int)cap) {
        return send_err(req, HTTPD_500, "json overflow");
    }
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, buf, len);
}

static int32_t raw_remaining_s(void)
{
    if (!s_raw_active) return -1;
    int64_t rem = s_raw_until_us - mono_us();
    return rem < 0 ? 0 : (int32_t)(rem / 1000000);
}

static esp_err_t handle_info(httpd_req_t *req)
{
    note_httpd_stack();
    const esp_partition_t *boot_now = esp_ota_get_boot_partition();
    wifi_ap_record_t ap_info;
    int rssi = (s_sta_connected && esp_wifi_sta_get_ap_info(&ap_info) == ESP_OK) ? ap_info.rssi : 0;
    front_pwm_t pwm;
    lamp_hw_front_get_applied(&pwm);
    ws2812_stats_t ws;
    ws2812_hspi_get_stats(&ws);
    rear_stats_t rs;
    rear_get_stats(&rs);
    const char *rear_mode = s_stream_live ? "stream" : (s_fb_active ? "fallback" : "solid");
    const lamp_cfg_t *c = &s_cfg_shadow;   // requested values (active within one loop)
    uint32_t src = s_stream_live ? s_stream_src : 0, pref = s_prefer_ip;

    static char buf[2560];
    int len = snprintf(buf, sizeof(buf),
        "{"
        "\"fw\":\"%s\","
        "\"running_slot\":\"%s\",\"running_addr\":\"0x%x\","
        "\"boot_slot\":\"%s\",\"boot_addr\":\"0x%x\","
        "\"peer_slot\":\"%s\",\"peer_addr\":\"0x%x\","
        "\"boot_once_err\":%d,\"boot_once_verified\":%s,"
        "\"confirmed\":%s,\"confirm_after_s\":%d,\"confirm_rem_s\":%d,\"confirm_attempts\":%u,"
        "\"confirm_err\":%d,\"reverted\":%s,"
        "\"keepalive\":%s,\"deadman_rem_s\":%d,"
        "\"wifi_revert_s\":%u,\"wifi_revert_rem_s\":%d,"
        "\"uptime_s\":%d,\"free_heap\":%u,\"min_free_heap\":%u,\"cpu_mhz\":%u,"
        "\"ip\":\"%s\",\"rssi\":%d,\"ap_active\":%s,\"diag\":%s,"
        "\"rail_on\":%s,\"rail_settle_us\":%u,\"rail_hold_ms\":%u,"
        "\"profile\":{\"name\":\"%s\",\"custom\":%s,\"dither\":%s,\"dither_floor\":%u,\"dither_max\":%u,"
        "\"rise_ms\":%u,\"fall_ms\":%u,\"tick_hz\":%u,\"tick_running\":%s,\"fade\":\"%s\"},"
        "\"front\":{\"on\":%s,\"bright\":%u,\"ct\":%u,\"cur_pm\":%u,\"cur_ct\":%u,"
        "\"cw_us\":%u,\"ww_us\":%u,\"period_us\":%u,\"period_nom_us\":%u,\"period_win_pm\":%u,"
        "\"d0_cw\":%u.%02u,\"d0_ww\":%u.%02u,\"floor_us\":%u.%02u,"
        "\"knee_lo_pm\":%u,\"knee_hi_pm\":%u,\"eff_ct\":%u,"
        "\"kick_ms\":%u,\"kick_us\":%u,\"kick_active\":%s,\"kicks\":%u,"
        "\"raw\":%s,\"raw_rem_s\":%d,"
        "\"cw_gain\":%u,\"ww_gain\":%u,\"cold_k\":%u,\"warm_k\":%u,\"lum_norm\":%u,"
        "\"total_cap\":%u,\"cw_cap\":%u,\"ww_cap\":%u,\"cct_points\":%u},"
        "\"back\":{\"mode\":\"%s\",\"kind\":\"%s\",\"lit\":%s,\"gamma\":%s,\"rgb\":[%u,%u,%u],\"cur\":[%u,%u,%u],"
        "\"stream_fps\":%u,\"udp_packets\":%u,\"src\":\"%u.%u.%u.%u\",\"prefer\":\"%u.%u.%u.%u\","
        "\"max_pm\":%u,\"budget_ma\":%u,\"ma_per_ch\":%u,\"est_ma\":%u,\"est_ma_peak\":%u,"
        "\"limit_pm\":%u,\"limited\":%u,\"renders\":%u},"
        "\"ws\":{\"frames\":%u,\"torn\":%u,\"aborted\":%u,\"late_chunks\":%u,\"retx\":%u,\"abort_gap_us\":%u}"
        "}\n",
        FW_VERSION,
        s_running_part ? s_running_part->label : "?",
        s_running_part ? (unsigned)s_running_part->address : 0u,
        boot_now ? boot_now->label : "?",
        boot_now ? (unsigned)boot_now->address : 0u,
        s_peer_part ? s_peer_part->label : "?",
        s_peer_part ? (unsigned)s_peer_part->address : 0u,
        (int)s_boot_once_err, jbool(s_boot_once_verified),
        jbool(s_confirmed), CONFIRM_AFTER_S_DEF,
        s_confirmed || s_csm.reverted ? -1 : (int)(uptime_s() >= CONFIRM_AFTER_S_DEF ? 0 : CONFIRM_AFTER_S_DEF - uptime_s()),
        (unsigned)s_csm.attempts, (int)s_csm.last_err, jbool(s_csm.reverted),
        jbool(s_keepalive), (int)deadman_remaining(),
        (unsigned)s_wifi_revert_s, (int)wifi_revert_remaining(),
        (int)uptime_s(), (unsigned)esp_get_free_heap_size(), (unsigned)esp_get_minimum_free_heap_size(),
        (unsigned)(esp_clk_cpu_freq() / 1000000),
        s_ip_str, rssi, jbool(s_ap_active), jbool(s_diag_on),
        jbool(lamp_hw_power_rail_on()), (unsigned)c->front.rail_settle_us, (unsigned)c->rail_hold_ms,
        c->profile == PROFILE_QUALITY ? "quality" : "perf", jbool(c->custom), jbool(c->rear.dither),
        (unsigned)c->rear.dither_floor, (unsigned)c->rear.dither_max,
        (unsigned)c->rear.rise_ms, (unsigned)c->rear.fall_ms,
        (unsigned)c->rear.tick_hz, jbool(s_tick_running), fade_name(c->fade),
        jbool(s_front_on), (unsigned)s_front_bright_set, (unsigned)s_front_ct_set,
        (unsigned)(s_front_pm_cur + 0.5f), (unsigned)(s_front_ct_cur + 0.5f),
        (unsigned)pwm.cw_us, (unsigned)pwm.ww_us, (unsigned)pwm.period_us,
        (unsigned)c->front.period_us, (unsigned)c->front.period_win_pm,
        (unsigned)(c->front.d0_cw_cus / 100), (unsigned)(c->front.d0_cw_cus % 100),
        (unsigned)(c->front.d0_ww_cus / 100), (unsigned)(c->front.d0_ww_cus % 100),
        (unsigned)(c->front.floor_cus / 100), (unsigned)(c->front.floor_cus % 100),
        (unsigned)c->front.knee_lo_pm, (unsigned)c->front.knee_hi_pm,
        (pwm.cw_us | pwm.ww_us) && !s_raw_active ? (unsigned)lamp_hw_eff_ct_k() : 0u,
        (unsigned)c->front.kick_ms, (unsigned)c->front.kick_us, jbool(lamp_hw_kick_active()),
        (unsigned)lamp_hw_kicks(),
        jbool(s_raw_active), (int)raw_remaining_s(),
        (unsigned)c->front.cw_gain_m, (unsigned)c->front.ww_gain_m, (unsigned)c->front.cold_k,
        (unsigned)c->front.warm_k, (unsigned)c->front.lum_norm,
        (unsigned)c->front.total_cap_pm, (unsigned)c->front.cw_cap_pm, (unsigned)c->front.ww_cap_pm,
        (unsigned)c->front.cct_n,
        rear_mode, s_stream_kind ? "drgb16" : "drgb", jbool(s_rear_lit), jbool(ws2812_hspi_get_gamma()),
        s_solid_set[0], s_solid_set[1], s_solid_set[2],
        s_solid_cur[0], s_solid_cur[1], s_solid_cur[2],
        (unsigned)s_stream_fps, (unsigned)s_udp_rx_stream,
        (unsigned)(src & 0xFF), (unsigned)((src >> 8) & 0xFF), (unsigned)((src >> 16) & 0xFF), (unsigned)(src >> 24),
        (unsigned)(pref & 0xFF), (unsigned)((pref >> 8) & 0xFF), (unsigned)((pref >> 16) & 0xFF), (unsigned)(pref >> 24),
        (unsigned)c->rear.max_pm, (unsigned)c->rear.budget_ma, (unsigned)c->rear.ma_per_ch,
        (unsigned)rs.est_ma, (unsigned)rs.est_ma_peak, (unsigned)rs.scale_pm, (unsigned)rs.limited,
        (unsigned)rs.renders,
        (unsigned)ws.frames, (unsigned)ws.torn, (unsigned)ws.aborted, (unsigned)ws.late_chunks,
        (unsigned)ws.retransmits, (unsigned)ws2812_hspi_get_abort_gap_us());
    return send_json_buf(req, buf, len, sizeof(buf));
}

static const char *reset_reason_name(esp_reset_reason_t r)
{
    switch (r) {
    case ESP_RST_POWERON: return "poweron";
    case ESP_RST_EXT: return "ext";
    case ESP_RST_SW: return "sw";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_INT_WDT: return "int_wdt";
    case ESP_RST_TASK_WDT: return "task_wdt";
    case ESP_RST_WDT: return "wdt";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_SDIO: return "sdio";
    case ESP_RST_FAST_SW: return "fast_sw";
    default: return "unknown";
    }
}

// Operating information in one small page (1.2.0): what a client shows about the lamp's
// health, without the tuning detail of /info.
static esp_err_t handle_ops(httpd_req_t *req)
{
    wifi_ap_record_t ap_info;
    int rssi = (s_sta_connected && esp_wifi_sta_get_ap_info(&ap_info) == ESP_OK) ? ap_info.rssi : 0;
    dial_stats_t ds;
    dial_get_stats(&ds);
    ws2812_stats_t ws;
    ws2812_hspi_get_stats(&ws);
    rear_stats_t rs;
    rear_get_stats(&rs);
    uint16_t adc = board_adc_raw();
    uint32_t adc_mean = board_adc_mean_x100();
    int64_t now = mono_us();
    static char buf[768];
    int len = snprintf(buf, sizeof(buf),
        "{\"fw\":\"%s\",\"uptime_s\":%d,\"confirmed\":%s,\"reset\":\"%s\",\"rssi\":%d,"
        "\"free_heap\":%u,\"min_free_heap\":%u,\"wifi_reconnects\":%u,"
        "\"board_adc\":{\"raw\":%d,\"mean_x100\":%u},"
        "\"dial\":{\"events\":%u,\"seq\":%u,\"last\":\"%s\",\"last_step\":%d,\"last_age_s\":%d,"
        "\"frames\":%u,\"repeats\":%u,\"bad_sum\":%u,\"bad_cmd\":%u,\"framing_errors\":%u,"
        "\"drops\":%u,\"sent\":%u,\"peers\":%u,\"flood_pauses\":%u,"
        "\"decode_us_last\":%u,\"decode_us_max\":%u},"
        "\"rear\":{\"est_ma\":%u,\"est_ma_peak\":%u,\"limited\":%u},"
        "\"ws\":{\"frames\":%u,\"torn\":%u,\"aborted\":%u,\"retx\":%u}}\n",
        FW_VERSION, (int)uptime_s(), jbool(s_confirmed), reset_reason_name(esp_reset_reason()), rssi,
        (unsigned)esp_get_free_heap_size(), (unsigned)esp_get_minimum_free_heap_size(),
        (unsigned)s_wifi_reconnect_tries,
        adc > 1023 ? -1 : (int)adc, (unsigned)adc_mean,
        (unsigned)ds.events, (unsigned)ds.seq, dial_cmd_name(ds.last_cmd), (int)ds.last_step,
        ds.last_us ? (int)((now - ds.last_us) / 1000000) : -1,
        (unsigned)ds.frames, (unsigned)ds.repeats, (unsigned)ds.bad_sum, (unsigned)ds.bad_cmd,
        (unsigned)ds.framing_errors, (unsigned)ds.drops, (unsigned)ds.sent, (unsigned)ds.peers,
        (unsigned)ds.flood_pauses,
        (unsigned)ds.decode_us_last, (unsigned)ds.decode_us_max,
        (unsigned)rs.est_ma, (unsigned)rs.est_ma_peak, (unsigned)rs.limited,
        (unsigned)ws.frames, (unsigned)ws.torn, (unsigned)ws.aborted, (unsigned)ws.retransmits);
    return send_json_buf(req, buf, len, sizeof(buf));
}

static esp_err_t handle_diag_get(httpd_req_t *req)
{
    note_httpd_stack();
    ws2812_stats_t ws;
    ws2812_hspi_get_stats(&ws);
    wifi_ap_record_t ap_info;
    int rssi = (s_sta_connected && esp_wifi_sta_get_ap_info(&ap_info) == ESP_OK) ? ap_info.rssi : 0;
    uint32_t loop_n = s_loop_n;
    uint32_t loop_avg = loop_n ? (uint32_t)(s_loop_sum_us / loop_n) : 0;
    uint32_t render_n = s_render_n;
    uint32_t render_avg = render_n ? (uint32_t)(s_render_sum_us / render_n) : 0;
    uint32_t ip = s_bad_last_ip;
    uint32_t fip = s_foreign_last_ip;

    static char buf[2048];
    int len = snprintf(buf, sizeof(buf),
        "{"
        "\"fw\":\"%s\",\"diag\":%s,\"uptime_s\":%d,\"cpu_mhz\":%u,"
        "\"ws\":{\"frames\":%u,\"retx\":%u,\"torn\":%u,\"aborted\":%u,\"late_chunks\":%u,"
        "\"hung\":%u,\"busy_drops\":%u,\"abort_gap_us\":%u,"
        "\"gap_worst_ns\":%u,\"gap_avg_ns\":%u,\"gaps\":%u},"
        "\"udp\":{\"stream_rx\":%u,\"ctrl_rx\":%u,\"superseded\":%u,\"bad\":%u,"
        "\"bad_wled_short\":%u,\"bad_ctrl_magic\":%u,\"bad_ctrl_parse\":%u,"
        "\"bad_last\":{\"from\":\"%u.%u.%u.%u:%u\",\"port\":%u,\"len\":%u,\"head\":\"%08x\"},"
        "\"foreign\":%u,\"foreign_last\":{\"from\":\"%u.%u.%u.%u:%u\",\"len\":%u,\"head\":\"%08x\"},"
        "\"ignored_source\":%u,\"preempts\":%u,"
        "\"late\":%u,\"gap_worst_us\":%u,\"gap_hist_ms\":{\"20-50\":%u,\"50-100\":%u,\"100-250\":%u,"
        "\"250-500\":%u,\">500\":%u},\"stream_fps\":%u,\"stream_live\":%s},"
        "\"wifi\":{\"connected\":%s,\"rssi\":%d,\"disconnects\":%u,\"reconnect_tries\":%u,"
        "\"last_reason\":%u,\"backoff_ms\":%u},"
        "\"heap\":{\"free\":%u,\"min_free\":%u},"
        "\"stack_free\":{\"lamp\":%u,\"sup\":%u,\"httpd\":%u},"
        "\"loop\":{\"max_us\":%u,\"avg_us\":%u,\"n\":%u},"
        "\"render\":{\"max_us\":%u,\"avg_us\":%u,\"n\":%u,\"total\":%u,\"skipped\":%u,\"tick_running\":%s,\"tick_hz\":%u,\"ticks\":%u},"
        "\"pwm_deferred\":%u,\"cmd_q_full\":%u,\"kicks\":%u"
        "}\n",
        FW_VERSION, jbool(s_diag_on), (int)uptime_s(), (unsigned)(esp_clk_cpu_freq() / 1000000),
        (unsigned)ws.frames, (unsigned)ws.retransmits, (unsigned)ws.torn, (unsigned)ws.aborted,
        (unsigned)ws.late_chunks, (unsigned)ws.hung, (unsigned)ws.busy_drops,
        (unsigned)ws2812_hspi_get_abort_gap_us(),
        (unsigned)ws.gap_worst_ns, (unsigned)ws.gap_avg_ns, (unsigned)ws.gap_count,
        (unsigned)s_udp_rx_stream, (unsigned)s_udp_rx_ctrl, (unsigned)s_udp_superseded, (unsigned)s_udp_bad,
        (unsigned)s_bad_wled_short, (unsigned)s_bad_ctrl_magic,
        (unsigned)s_bad_ctrl_parse,
        (unsigned)(ip & 0xFF), (unsigned)((ip >> 8) & 0xFF), (unsigned)((ip >> 16) & 0xFF),
        (unsigned)(ip >> 24), (unsigned)s_bad_last_sport, (unsigned)s_bad_last_dport,
        (unsigned)s_bad_last_len, (unsigned)s_bad_last_head,
        (unsigned)s_wled_foreign,
        (unsigned)(fip & 0xFF), (unsigned)((fip >> 8) & 0xFF), (unsigned)((fip >> 16) & 0xFF),
        (unsigned)(fip >> 24), (unsigned)s_foreign_last_sport, (unsigned)s_foreign_last_len,
        (unsigned)s_foreign_last_head,
        (unsigned)s_udp_ignored_src, (unsigned)s_udp_preempts,
        (unsigned)s_udp_late, (unsigned)s_udp_gap_worst_us,
        (unsigned)s_udp_gap_hist[0], (unsigned)s_udp_gap_hist[1], (unsigned)s_udp_gap_hist[2],
        (unsigned)s_udp_gap_hist[3], (unsigned)s_udp_gap_hist[4],
        (unsigned)s_stream_fps, jbool(s_stream_live),
        jbool(s_sta_connected), rssi, (unsigned)s_wifi_disconnects,
        (unsigned)s_wifi_reconnect_tries, (unsigned)s_wifi_last_reason, (unsigned)s_backoff_ms,
        (unsigned)esp_get_free_heap_size(), (unsigned)esp_get_minimum_free_heap_size(),
        s_lamp_task ? (unsigned)uxTaskGetStackHighWaterMark(s_lamp_task) : 0u,
        s_sup_task ? (unsigned)uxTaskGetStackHighWaterMark(s_sup_task) : 0u,
        (unsigned)s_httpd_stack_min,
        (unsigned)s_loop_max_us, (unsigned)loop_avg, (unsigned)loop_n,
        (unsigned)s_render_max_us, (unsigned)render_avg, (unsigned)render_n, (unsigned)s_rear_renders,
        (unsigned)s_rear_skipped,
        jbool(s_tick_running), (unsigned)s_tick_hz_running, (unsigned)s_tick_count,
        (unsigned)s_pwm_deferred, (unsigned)s_cmd_q_full, (unsigned)lamp_hw_kicks());
    return send_json_buf(req, buf, len, sizeof(buf));
}

static void diag_reset(void)
{
    ws2812_hspi_reset_stats();
    rear_reset_stats();
    s_udp_rx_stream = 0;
    s_udp_rx_ctrl = 0;
    s_udp_superseded = 0;
    s_udp_ignored_src = 0;
    s_udp_preempts = 0;
    s_udp_bad = 0;
    s_wled_foreign = 0;
    s_bad_wled_short = 0;
    s_bad_ctrl_magic = 0;
    s_bad_ctrl_parse = 0;
    s_udp_late = 0;
    s_udp_gap_worst_us = 0;
    memset((void *)s_udp_gap_hist, 0, sizeof(s_udp_gap_hist));
    s_loop_max_us = 0;
    s_loop_sum_us = 0;
    s_loop_n = 0;
    s_render_max_us = 0;
    s_render_sum_us = 0;
    s_render_n = 0;
    s_rear_skipped = 0;
    s_pwm_deferred = 0;
    s_cmd_q_full = 0;
    s_wifi_disconnects = 0;
    s_wifi_reconnect_tries = 0;
    s_httpd_stack_min = 0xFFFFFFFFu;
}

static esp_err_t handle_diag_post(httpd_req_t *req)
{
    note_httpd_stack();
    char q[96];
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK) {
        int v = 0;
        if (query_param_int(q, "on", &v)) {
            s_diag_on = (v != 0);
            ws2812_hspi_set_diag(v != 0);
        }
        if (query_param_int(q, "reset", &v) && v != 0) {
            diag_reset();
        }
        if (query_param_int(q, "abort_gap_us", &v) && v > 0) {
            ws2812_hspi_set_abort_gap_us((uint32_t)v);
        }
    }
    char resp[96];
    snprintf(resp, sizeof(resp), "{\"ok\":true,\"diag\":%s,\"abort_gap_us\":%u}\n",
             s_diag_on ? "true" : "false", (unsigned)ws2812_hspi_get_abort_gap_us());
    httpd_resp_set_type(req, "application/json");
    return send_str(req, resp);
}

static esp_err_t handle_partitions_json(httpd_req_t *req)
{
    httpd_resp_set_type(req, "application/json");
    send_str_chunk(req, "[\n");

    uint8_t entry[32];
    bool first = true;
    for (uint32_t off = 0; off < 0x1000; off += 32) {
        if (spi_flash_read(0x8000 + off, entry, 32) != ESP_OK) break;
        uint16_t magic = (uint16_t)entry[0] | ((uint16_t)entry[1] << 8);
        if (magic != 0x50AA) break;
        uint8_t type = entry[2];
        uint8_t subtype = entry[3];
        uint32_t addr = (uint32_t)entry[4] | ((uint32_t)entry[5] << 8) | ((uint32_t)entry[6] << 16) | ((uint32_t)entry[7] << 24);
        uint32_t size = (uint32_t)entry[8] | ((uint32_t)entry[9] << 8) | ((uint32_t)entry[10] << 16) | ((uint32_t)entry[11] << 24);
        char label[17];
        memcpy(label, entry + 12, 16);
        label[16] = '\0';

        char line[160];
        snprintf(line, sizeof(line),
                 "%s  {\"label\":\"%s\",\"type\":%u,\"subtype\":%u,\"offset\":\"0x%x\",\"size\":\"0x%x\",\"size_kb\":%u}\n",
                 first ? "" : ",", label, type, subtype, (unsigned)addr, (unsigned)size, (unsigned)(size / 1024u));
        send_str_chunk(req, line);
        first = false;
    }
    send_str_chunk(req, "]\n");
    return send_str_chunk(req, NULL);
}

static esp_err_t send_flash_range(httpd_req_t *req, uint32_t start, uint32_t len)
{
    httpd_resp_set_type(req, "application/octet-stream");
    uint8_t chunk[512];
    uint32_t done = 0;
    while (done < len) {
        uint32_t n = (len - done) > sizeof(chunk) ? sizeof(chunk) : (len - done);
        if (spi_flash_read(start + done, chunk, n) != ESP_OK) {
            return ESP_FAIL;
        }
        esp_err_t err = httpd_resp_send_chunk(req, (const char *)chunk, (ssize_t)n);
        if (err != ESP_OK) {
            return err;
        }
        done += n;
    }
    return httpd_resp_send_chunk(req, NULL, 0);
}

static esp_err_t handle_dump_partitions(httpd_req_t *req)
{
    return send_flash_range(req, 0x8000, 0x1000);
}

static esp_err_t handle_dump_otadata(httpd_req_t *req)
{
    const esp_partition_t *ota_data = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_OTA, NULL);
    if (!ota_data) {
        return send_err(req, HTTPD_500, "otadata not found");
    }
    return send_flash_range(req, ota_data->address, ota_data->size);
}

static esp_err_t handle_keepalive(httpd_req_t *req)
{
    char q[48];
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK) {
        int v = 0;
        if (query_param_int(q, "wifi_revert_s", &v)) {
            if (v < WIFI_REVERT_S_MIN) v = WIFI_REVERT_S_MIN;
            if (v > WIFI_REVERT_S_MAX) v = WIFI_REVERT_S_MAX;
            s_wifi_revert_s = (uint32_t)v;
        }
    }
    s_keepalive = true;
    ESP_LOGI(TAG, "Keepalive armed (deadman off; otadata still points to stock; Wi-Fi revert %us)",
             (unsigned)s_wifi_revert_s);
    char resp[80];
    snprintf(resp, sizeof(resp), "{\"ok\":true,\"keepalive\":true,\"wifi_revert_s\":%u}\n",
             (unsigned)s_wifi_revert_s);
    httpd_resp_set_type(req, "application/json");
    return send_str(req, resp);
}

static esp_err_t handle_confirm(httpd_req_t *req)
{
    if (!s_running_part) {
        return send_err(req, HTTPD_500, "no running partition");
    }
    if (!confirm_attempt("POST /confirm")) {
        char msg[80];
        snprintf(msg, sizeof(msg), "confirm failed: err=%d (retried automatically)", (int)s_csm.last_err);
        return send_err(req, HTTPD_500, msg);
    }
    httpd_resp_set_type(req, "application/json");
    return send_str(req, "{\"ok\":true,\"confirmed\":true}\n");
}

static void delayed_reboot_task(void *arg)
{
    (void)arg;
    vTaskDelay(pdMS_TO_TICKS(500));
    esp_restart();
}

static esp_err_t handle_revert(httpd_req_t *req)
{
    if (!s_peer_part) {
        return send_err(req, HTTPD_500, "no peer partition");
    }
    // Under the confirm lock, and marked reverted first, so the supervisor cannot confirm
    // again between this write and the reboot.
    if (s_confirm_mutex == NULL || xSemaphoreTake(s_confirm_mutex, pdMS_TO_TICKS(2000)) != pdTRUE) {
        return send_err(req, HTTPD_500, "confirm lock busy");
    }
    confirm_sm_revert(&s_csm);
    s_confirmed = false;
    esp_err_t err = esp_ota_set_boot_partition(s_peer_part);
    if (err != ESP_OK) {
        // Report what otadata really points at now (it was not changed).
        s_csm.confirmed = esp_ota_get_boot_partition() == s_running_part;
        s_confirmed = s_csm.confirmed;
    }
    xSemaphoreGive(s_confirm_mutex);
    if (err != ESP_OK) {
        char msg[64];
        snprintf(msg, sizeof(msg), "revert set_boot failed: %d", err);
        return send_err(req, HTTPD_500, msg);
    }
    ESP_LOGW(TAG, "Reverting to %s@0x%x and rebooting...", s_peer_part->label, s_peer_part->address);
    httpd_resp_set_type(req, "application/json");
    send_str(req, "{\"ok\":true,\"reverting\":true}\n");
    xTaskCreate(delayed_reboot_task, "reboot", 1024, NULL, 5, NULL);
    return ESP_OK;
}

// Plain restart (no otadata change): when confirmed this firmware comes back; before the
// confirmation, Boot-Once has pointed boot at stock, so stock comes up.
static esp_err_t handle_reboot(httpd_req_t *req)
{
    httpd_resp_set_type(req, "application/json");
    send_str(req, s_confirmed ? "{\"ok\":true,\"rebooting\":true,\"next\":\"this firmware\"}\n"
                              : "{\"ok\":true,\"rebooting\":true,\"next\":\"stock\"}\n");
    xTaskCreate(delayed_reboot_task, "reboot", 1024, NULL, 5, NULL);
    return ESP_OK;
}

static esp_err_t handle_front(httpd_req_t *req)
{
    note_httpd_stack();
    lamp_cmd_t c;
    memset(&c, 0, sizeof(c));
    c.type = CMD_FRONT;
    bool on = s_front_on;
    bool light_param = false, tune_param = false;
    bool ok = true;
    static char q[256];
    bool have_q = httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK;
    if (have_q) {
        int v = 0;
        if (cfg_lock()) {
            front_cfg_t *f = &s_cfg_shadow.front;
            // 0.3.0's min_hz / min_pulse_us are accepted and ignored (no-ops since 0.3.1).
            if (query_param_int(q, "min_hz", &v) || query_param_int(q, "min_pulse_us", &v)) { tune_param = true; }
            if (query_param_int(q, "period_us", &v))      { f->period_us = (uint16_t)clampi(v, 250, 4000); tune_param = true; }
            if (query_param_int(q, "period_win_pm", &v))  { f->period_win_pm = (uint16_t)clampi(v, 0, 300); tune_param = true; }
            if (query_param_cent(q, "d0_cw", &v))         { f->d0_cw_cus = (uint16_t)clampi(v, 0, 20000); tune_param = true; }
            if (query_param_cent(q, "d0_ww", &v))         { f->d0_ww_cus = (uint16_t)clampi(v, 0, 20000); tune_param = true; }
            if (query_param_cent(q, "floor_us", &v))      { f->floor_cus = (uint16_t)clampi(v, 1, 2000); tune_param = true; }
            if (query_param_int(q, "knee_lo_pm", &v))     { f->knee_lo_pm = (uint16_t)clampi(v, 0, 1000); tune_param = true; }
            if (query_param_int(q, "knee_hi_pm", &v))     { f->knee_hi_pm = (uint16_t)clampi(v, 0, 1000); tune_param = true; }
            if (query_param_cent(q, "split_on_us", &v))   { f->split_on_cus = (uint16_t)clampi(v, 1, 5000); tune_param = true; }
            if (query_param_cent(q, "split_off_us", &v))  { f->split_off_cus = (uint16_t)clampi(v, 0, 5000); tune_param = true; }
            if (tune_param) lamp_hw_cfg_sanitize(f);
            if (query_param_int(q, "kick_ms", &v))        { f->kick_ms = (uint16_t)clampi(v, 0, 500); tune_param = true; }
            if (query_param_int(q, "kick_us", &v))        { f->kick_us = (uint16_t)clampi(v, 1, 400); tune_param = true; }
            if (query_param_int(q, "rail_settle_us", &v)) { f->rail_settle_us = (uint16_t)clampi(v, 0, 20000); tune_param = true; }
            if (query_param_int(q, "rail_hold_ms", &v))   { s_cfg_shadow.rail_hold_ms = (uint32_t)clampi(v, 0, RAIL_HOLD_MS_MAX); tune_param = true; }
            if (tune_param) cfg_commit(); else cfg_unlock();
        } else {
            ok = false;
        }
        if (query_param_int(q, "on", &v)) { on = (v != 0); light_param = true; }
        if (query_param_int(q, "bright", &v)) {
            c.flags |= FRONT_F_BRIGHT;
            c.bright_pm = (uint16_t)clampi(v, 0, FRONT_PM_MAX);
            light_param = true;
        } else if (query_param_int(q, "pct", &v)) {
            c.flags |= FRONT_F_BRIGHT;
            c.bright_pm = (uint16_t)(clampi(v, 0, 100) * 10);
            light_param = true;
        }
        if (query_param_int(q, "ct", &v)) {
            c.flags |= FRONT_F_CT;
            c.ct_k = (uint16_t)clampi(v, 0, 65535);
            light_param = true;
        }
        if (query_param_int(q, "ms", &v)) {
            c.ms = (uint16_t)clampi(v, 0, 65535);
            light_param = true;
        }
    }
    if (on) c.flags |= FRONT_F_ON;
    // A request with only tuning parameters does not touch the light state.
    if (light_param || !tune_param) {
        ok &= queue_cmd(&c);
    }
    const front_cfg_t *f = &s_cfg_shadow.front;
    static char resp[480];   // httpd runs one handler at a time
    snprintf(resp, sizeof(resp),
             "{\"ok\":%s,\"on\":%s,\"bright\":%u,\"ct\":%u,\"ms\":%u,"
             "\"period_us\":%u,\"period_win_pm\":%u,\"d0_cw\":%u.%02u,\"d0_ww\":%u.%02u,\"floor_us\":%u.%02u,"
             "\"knee_lo_pm\":%u,\"knee_hi_pm\":%u,\"split_on_us\":%u.%02u,\"split_off_us\":%u.%02u,"
             "\"kick_ms\":%u,\"kick_us\":%u,"
             "\"rail_settle_us\":%u,\"rail_hold_ms\":%u}\n",
             jbool(ok), jbool(on),
             (unsigned)((c.flags & FRONT_F_BRIGHT) ? c.bright_pm : s_front_bright_set),
             (unsigned)((c.flags & FRONT_F_CT) ? c.ct_k : s_front_ct_set), (unsigned)c.ms,
             (unsigned)f->period_us, (unsigned)f->period_win_pm,
             (unsigned)(f->d0_cw_cus / 100), (unsigned)(f->d0_cw_cus % 100),
             (unsigned)(f->d0_ww_cus / 100), (unsigned)(f->d0_ww_cus % 100),
             (unsigned)(f->floor_cus / 100), (unsigned)(f->floor_cus % 100),
             (unsigned)f->knee_lo_pm, (unsigned)f->knee_hi_pm,
             (unsigned)(f->split_on_cus / 100), (unsigned)(f->split_on_cus % 100),
             (unsigned)(f->split_off_cus / 100), (unsigned)(f->split_off_cus % 100),
             (unsigned)f->kick_ms, (unsigned)f->kick_us,
             (unsigned)f->rail_settle_us, (unsigned)s_cfg_shadow.rail_hold_ms);
    httpd_resp_set_type(req, "application/json");
    return send_str(req, resp);
}

static esp_err_t handle_back(httpd_req_t *req)
{
    note_httpd_stack();
    bool ok = true;
    static char q[256];
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK) {
        int v = 0;
        int ms = 0;
        if (query_param_int(q, "ms", &v)) ms = clampi(v, 0, 65535);
        char ipbuf[20];
        if (query_param_str(q, "prefer", ipbuf, sizeof(ipbuf))) {
            uint32_t ip = 0;
            if (stream_arb_parse_ip(ipbuf, &ip)) {
                s_prefer_ip = ip;          // 0.0.0.0 = no preferred source
            } else {
                ok = false;
            }
        }
        if (query_param_int(q, "gamma", &v)) {
            lamp_cmd_t g = {.type = CMD_SET_GAMMA, .value = (uint32_t)(v != 0)};
            ok &= queue_cmd(&g);
        }
        bool has_max = query_param_int(q, "max_pm", &v);
        int max_pm = v;
        bool has_budget = query_param_int(q, "budget_ma", &v);
        int budget = v;
        bool has_mapc = query_param_int(q, "ma_per_ch", &v);
        int mapc = v;
        if (has_max || has_budget || has_mapc) {
            if (cfg_lock()) {
                if (has_max) s_cfg_shadow.rear.max_pm = (uint16_t)clampi(max_pm, 0, 1000);
                if (has_budget) s_cfg_shadow.rear.budget_ma = (uint16_t)clampi(budget, 100, 5000);
                if (has_mapc) s_cfg_shadow.rear.ma_per_ch = (uint16_t)clampi(mapc, 1, 60);
                cfg_commit();
            } else {
                ok = false;
            }
        }
        if (query_param_int(q, "off", &v) && v != 0) {
            lamp_cmd_t c = {.type = CMD_REAR_OFF, .ms = (uint16_t)ms};
            if (query_param_int(q, "end", &v) && v != 0) c.flags |= REAROFF_F_END_STREAM;
            ok &= queue_cmd(&c);
        } else {
            int r = 0, g = 0, b = 0;
            bool has_r = query_param_int(q, "r", &r);
            bool has_g = query_param_int(q, "g", &g);
            bool has_b = query_param_int(q, "b", &b);
            if (has_r || has_g || has_b) {
                lamp_cmd_t c = {.type = CMD_REAR_SOLID, .ms = (uint16_t)ms};
                c.r = (uint8_t)clampi(r, 0, 255);
                c.g = (uint8_t)clampi(g, 0, 255);
                c.b = (uint8_t)clampi(b, 0, 255);
                ok &= queue_cmd(&c);
            }
        }
    }
    char resp[192];
    uint32_t pref = s_prefer_ip;
    snprintf(resp, sizeof(resp),
             "{\"ok\":%s,\"max_pm\":%u,\"budget_ma\":%u,\"ma_per_ch\":%u,\"prefer\":\"%u.%u.%u.%u\"}\n",
             jbool(ok), (unsigned)s_cfg_shadow.rear.max_pm, (unsigned)s_cfg_shadow.rear.budget_ma,
             (unsigned)s_cfg_shadow.rear.ma_per_ch,
             (unsigned)(pref & 0xFF), (unsigned)((pref >> 8) & 0xFF), (unsigned)((pref >> 16) & 0xFF),
             (unsigned)(pref >> 24));
    httpd_resp_set_type(req, "application/json");
    return send_str(req, resp);
}

static esp_err_t send_profile(httpd_req_t *req, bool ok)
{
    const lamp_cfg_t *c = &s_cfg_shadow;
    static char resp[320];   // httpd runs one handler at a time
    int len = snprintf(resp, sizeof(resp),
        "{\"ok\":%s,\"name\":\"%s\",\"custom\":%s,\"dither\":%u,\"dither_floor\":%u,\"dither_max\":%u,"
        "\"rise_ms\":%u,\"fall_ms\":%u,\"tick_hz\":%u,\"tick_running\":%s,\"diag\":%s,\"fade\":\"%s\"}\n",
        jbool(ok), c->profile == PROFILE_QUALITY ? "quality" : "perf", jbool(c->custom),
        (unsigned)c->rear.dither, (unsigned)c->rear.dither_floor, (unsigned)c->rear.dither_max,
        (unsigned)c->rear.rise_ms,
        (unsigned)c->rear.fall_ms, (unsigned)c->rear.tick_hz, jbool(s_tick_running), jbool(s_diag_on),
        fade_name(c->fade));
    if (!ok) {
        httpd_resp_set_status(req, "400 Bad Request");
    }
    return send_json_buf(req, resp, len, sizeof(resp));
}

static esp_err_t handle_profile_get(httpd_req_t *req)
{
    note_httpd_stack();
    return send_profile(req, true);
}

static esp_err_t handle_profile_post(httpd_req_t *req)
{
    note_httpd_stack();
    static char q[256];
    bool ok = true;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK) {
        // `fade` is lamp-wide and not part of a profile: loading one keeps it.
        char name[16];
        int fade = -1;
        if (query_param_str(q, "fade", name, sizeof(name))) {
            if (strcmp(name, "smooth") == 0) {
                fade = FADE_SMOOTH;
            } else if (strcmp(name, "linear") == 0) {
                fade = FADE_LINEAR;
            } else {
                ok = false;
            }
        }
        if (ok && query_param_str(q, "name", name, sizeof(name))) {
            if (strcmp(name, "perf") == 0) {
                ok = cfg_set_profile(PROFILE_PERF);
            } else if (strcmp(name, "quality") == 0) {
                ok = cfg_set_profile(PROFILE_QUALITY);
            } else {
                ok = false;
            }
        }
        if (ok && cfg_lock()) {
            rear_cfg_t *r = &s_cfg_shadow.rear;
            bool any = false;
            int v = 0;
            if (query_param_int(q, "dither", &v))       { r->dither = v ? 1 : 0; any = true; }
            if (query_param_int(q, "dither_floor", &v)) { r->dither_floor = (uint8_t)clampi(v, 0, 128); any = true; }
            if (query_param_int(q, "dither_max", &v))   { r->dither_max = (uint8_t)clampi(v, 0, 255); any = true; }
            if (query_param_int(q, "rise_ms", &v))      { r->rise_ms = (uint16_t)clampi(v, 0, 2000); any = true; }
            if (query_param_int(q, "fall_ms", &v))      { r->fall_ms = (uint16_t)clampi(v, 0, 2000); any = true; }
            if (query_param_int(q, "tick_hz", &v))      { r->tick_hz = (uint16_t)clampi(v, 100, 400); any = true; }
            if (any) {
                s_cfg_shadow.custom = 1;
            }
            if (fade >= 0) {
                s_cfg_shadow.fade = (uint8_t)fade;
            }
            if (any || fade >= 0) {
                cfg_commit();
            } else {
                cfg_unlock();
            }
        }
    }
    return send_profile(req, ok);
}

static esp_err_t send_calib(httpd_req_t *req, bool ok)
{
    const front_cfg_t *f = &s_cfg_shadow.front;
    front_pwm_t pwm;
    lamp_hw_front_get_applied(&pwm);
    static char buf[640];
    int len = snprintf(buf, sizeof(buf),
        "{\"ok\":%s,\"cw_gain\":%u,\"ww_gain\":%u,\"cold_k\":%u,\"warm_k\":%u,\"lum_norm\":%u,"
        "\"total_cap\":%u,\"cw_cap\":%u,\"ww_cap\":%u,"
        "\"cct\":[%d,%d,%d,%d,%d,%d,%d,%d],\"cct_points\":%u,"
        "\"cur_ct\":%u,\"cur_pm\":%u,\"share_cw\":%u,"
        "\"cw_us\":%u,\"ww_us\":%u,\"period_us\":%u,\"d0_cw\":%u.%02u,\"d0_ww\":%u.%02u,\"floor_us\":%u.%02u}\n",
        jbool(ok), (unsigned)f->cw_gain_m, (unsigned)f->ww_gain_m, (unsigned)f->cold_k, (unsigned)f->warm_k,
        (unsigned)f->lum_norm, (unsigned)f->total_cap_pm, (unsigned)f->cw_cap_pm, (unsigned)f->ww_cap_pm,
        f->cct_mired[0], f->cct_mired[1], f->cct_mired[2], f->cct_mired[3],
        f->cct_mired[4], f->cct_mired[5], f->cct_mired[6], f->cct_mired[7], (unsigned)f->cct_n,
        (unsigned)(s_front_ct_cur + 0.5f), (unsigned)(s_front_pm_cur + 0.5f),
        (unsigned)lamp_hw_last_share_cw_m(),
        (unsigned)pwm.cw_us, (unsigned)pwm.ww_us, (unsigned)pwm.period_us,
        (unsigned)(f->d0_cw_cus / 100), (unsigned)(f->d0_cw_cus % 100),
        (unsigned)(f->d0_ww_cus / 100), (unsigned)(f->d0_ww_cus % 100),
        (unsigned)(f->floor_cus / 100), (unsigned)(f->floor_cus % 100));
    if (!ok) {
        httpd_resp_set_status(req, "400 Bad Request");
    }
    return send_json_buf(req, buf, len, sizeof(buf));
}

static esp_err_t handle_calib_get(httpd_req_t *req)
{
    note_httpd_stack();
    return send_calib(req, true);
}

// Parse "a,b,c" (up to 8 signed mired offsets). Returns the count, 0 for "off"/empty, -1 on error.
static int parse_cct_list(const char *s, int16_t *out)
{
    if (s[0] == '\0' || strcmp(s, "off") == 0) {
        return 0;
    }
    int n = 0;
    const char *p = s;
    while (*p) {
        if (n >= 8) return -1;
        char *end = NULL;
        long v = strtol(p, &end, 10);
        if (end == p) return -1;
        out[n++] = (int16_t)clampi((int)(v < -1000 ? -1000 : (v > 1000 ? 1000 : v)), -150, 150);
        p = end;
        if (*p == ',') {
            ++p;
        } else if (*p != '\0') {
            return -1;
        }
    }
    return n >= 2 ? n : -1;
}

static esp_err_t handle_calib_post(httpd_req_t *req)
{
    note_httpd_stack();
    static char q[256];
    bool ok = true;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK) {
        if (!cfg_lock()) {
            return send_calib(req, false);
        }
        front_cfg_t *f = &s_cfg_shadow.front;
        int v = 0;
        if (query_param_int(q, "reset", &v) && v != 0) {
            front_cfg_t d;
            lamp_hw_cfg_defaults(&d);
            f->cw_gain_m = d.cw_gain_m;
            f->ww_gain_m = d.ww_gain_m;
            f->cold_k = d.cold_k;
            f->warm_k = d.warm_k;
            f->lum_norm = d.lum_norm;
            f->total_cap_pm = d.total_cap_pm;
            f->cw_cap_pm = d.cw_cap_pm;
            f->ww_cap_pm = d.ww_cap_pm;
            f->cct_n = 0;
            memset(f->cct_mired, 0, sizeof(f->cct_mired));
        }
        if (query_param_int(q, "cw_gain", &v))   f->cw_gain_m = (uint16_t)clampi(v, 0, 2000);
        if (query_param_int(q, "ww_gain", &v))   f->ww_gain_m = (uint16_t)clampi(v, 0, 2000);
        if (query_param_int(q, "cold_k", &v))    f->cold_k = (uint16_t)clampi(v, 2000, 20000);
        if (query_param_int(q, "warm_k", &v))    f->warm_k = (uint16_t)clampi(v, 1700, 10000);
        if (query_param_int(q, "lum_norm", &v))  f->lum_norm = v ? 1 : 0;
        if (query_param_int(q, "total_cap", &v)) f->total_cap_pm = (uint16_t)clampi(v, 50, 1000);
        if (query_param_int(q, "cw_cap", &v))    f->cw_cap_pm = (uint16_t)clampi(v, 0, 1000);
        if (query_param_int(q, "ww_cap", &v))    f->ww_cap_pm = (uint16_t)clampi(v, 0, 1000);
        char list[96];
        if (query_param_str(q, "cct", list, sizeof(list))) {
            int16_t tmp[8] = {0};
            int n = parse_cct_list(list, tmp);
            if (n < 0) {
                ok = false;
            } else {
                f->cct_n = (uint8_t)n;
                memset(f->cct_mired, 0, sizeof(f->cct_mired));
                memcpy(f->cct_mired, tmp, sizeof(int16_t) * (size_t)n);
            }
        }
        cfg_commit();
    }
    return send_calib(req, ok);
}

// TEST ENDPOINT: raw front PWM, bypassing all brightness/colour maths. Falls back to normal
// control 30 s after the last call (send it again to keep it), or at once with off=1.
static esp_err_t handle_pwmraw(httpd_req_t *req)
{
    note_httpd_stack();
    static char q[128];
    char resp[200];
    int v = 0;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) != ESP_OK) {
        return send_err(req, "400 Bad Request", "need cw_us, ww_us, period_us or off=1\n");
    }
    if (query_param_int(q, "off", &v) && v != 0) {
        lamp_cmd_t c = {.type = CMD_PWMRAW_OFF};
        bool ok = queue_cmd(&c);
        snprintf(resp, sizeof(resp), "{\"ok\":%s,\"raw\":false}\n", jbool(ok));
        httpd_resp_set_type(req, "application/json");
        return send_str(req, resp);
    }
    int cw = 0, ww = 0, per = 0;
    if (!query_param_int(q, "period_us", &per)) {
        return send_err(req, "400 Bad Request", "period_us missing\n");
    }
    query_param_int(q, "cw_us", &cw);
    query_param_int(q, "ww_us", &ww);
    uint32_t cap = s_cfg_shadow.front.total_cap_pm;
    if (per < RAW_PERIOD_MIN || per > RAW_PERIOD_MAX || cw < 0 || ww < 0 ||
        cw > per || ww > per || (uint64_t)(cw + ww) * 1000u > (uint64_t)per * cap) {
        snprintf(resp, sizeof(resp), "period_us %d-%d, cw_us/ww_us >= 0, (cw_us+ww_us)/period_us <= total_cap %u/1000\n",
                 RAW_PERIOD_MIN, RAW_PERIOD_MAX, (unsigned)cap);
        return send_err(req, "400 Bad Request", resp);
    }
    lamp_cmd_t c = {.type = CMD_PWMRAW, .value = (uint32_t)cw, .v2 = (uint32_t)ww, .v3 = (uint32_t)per};
    bool ok = queue_cmd(&c);
    snprintf(resp, sizeof(resp),
             "{\"ok\":%s,\"raw\":true,\"cw_us\":%d,\"ww_us\":%d,\"period_us\":%d,"
             "\"sdk_cw_us\":%u,\"sdk_ww_us\":%u,\"timeout_s\":%d}\n",
             jbool(ok), cw, ww, per,
             (unsigned)lamp_hw_sdk_edge((uint32_t)per, (uint32_t)cw),
             (unsigned)lamp_hw_sdk_edge((uint32_t)per, (uint32_t)ww), RAW_TIMEOUT_US / 1000000);
    httpd_resp_set_type(req, "application/json");
    return send_str(req, resp);
}

static void start_http_server(void)
{
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.max_uri_handlers = 22;
    cfg.max_open_sockets = 3;
    cfg.lru_purge_enable = true;
    cfg.stack_size = 4096;

    httpd_handle_t srv = NULL;
    if (httpd_start(&srv, &cfg) == ESP_OK) {
        s_http_ok = true;
    } else {
        ESP_LOGE(TAG, "httpd_start failed");
        return;
    }

    const httpd_uri_t uris[] = {
        {.uri = "/",                .method = HTTP_GET,  .handler = handle_info},
        {.uri = "/info",            .method = HTTP_GET,  .handler = handle_info},
        {.uri = "/ops",             .method = HTTP_GET,  .handler = handle_ops},
        {.uri = "/diag",            .method = HTTP_GET,  .handler = handle_diag_get},
        {.uri = "/diag",            .method = HTTP_POST, .handler = handle_diag_post},
        {.uri = "/partitions",      .method = HTTP_GET,  .handler = handle_partitions_json},
        {.uri = "/dump/partitions", .method = HTTP_GET,  .handler = handle_dump_partitions},
        {.uri = "/dump/otadata",    .method = HTTP_GET,  .handler = handle_dump_otadata},
        {.uri = "/keepalive",       .method = HTTP_POST, .handler = handle_keepalive},
        {.uri = "/confirm",         .method = HTTP_POST, .handler = handle_confirm},
        {.uri = "/revert",          .method = HTTP_POST, .handler = handle_revert},
        {.uri = "/reboot",          .method = HTTP_POST, .handler = handle_reboot},
        {.uri = "/front",           .method = HTTP_POST, .handler = handle_front},
        {.uri = "/back",            .method = HTTP_POST, .handler = handle_back},
        {.uri = "/profile",         .method = HTTP_GET,  .handler = handle_profile_get},
        {.uri = "/profile",         .method = HTTP_POST, .handler = handle_profile_post},
        {.uri = "/calib",           .method = HTTP_GET,  .handler = handle_calib_get},
        {.uri = "/calib",           .method = HTTP_POST, .handler = handle_calib_post},
        {.uri = "/pwmraw",          .method = HTTP_POST, .handler = handle_pwmraw},
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); ++i) {
        httpd_register_uri_handler(srv, &uris[i]);
    }
#if LAMP15_PROBE
    probe_register_http(srv);
#endif
    ESP_LOGI(TAG, "HTTP server started on port 80");
}

// ============================================================================
// 9. Supervisor: beacon, Wi-Fi backoff, rescue AP, dead-man, Wi-Fi-down revert,
//    lamp-task liveness
// ============================================================================
static void send_udp_beacon(int32_t up_s)
{
    if (!s_sta_connected || s_beacon_ip == 0) return;
    int s = socket(AF_INET, SOCK_DGRAM, IPPROTO_IP);
    if (s < 0) return;
    struct sockaddr_in dst;
    memset(&dst, 0, sizeof(dst));
    dst.sin_family = AF_INET;
    dst.sin_port = htons(BEACON_PORT);
    dst.sin_addr.s_addr = s_beacon_ip;
    char msg[160];
    int n = snprintf(msg, sizeof(msg),
                     "LAMP15 fw=%s ip=%s up=%d heap=%u run=%s boot_once=%d confirmed=%d\n",
                     FW_VERSION, s_ip_str, (int)up_s, (unsigned)esp_get_free_heap_size(),
                     s_running_part ? s_running_part->label : "?",
                     s_boot_once_verified ? 1 : 0, s_confirmed ? 1 : 0);
    sendto(s, msg, (size_t)n, 0, (struct sockaddr *)&dst, sizeof(dst));
    close(s);
}

static void supervisor_task(void *arg)
{
    (void)arg;
    int32_t last_beacon_s = -1;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(250));
        int64_t now = esp_timer_get_time();
        int32_t up_s = (int32_t)((now - s_boot_us) / 1000000);

        // Wi-Fi reconnect backoff
        if (!s_sta_connected && s_reconnect_at_us != 0 && now >= s_reconnect_at_us) {
            s_reconnect_at_us = 0;
            s_wifi_reconnect_tries++;
            esp_wifi_connect();
        }

        if (s_sta_connected) {
            if (s_ap_active) {
                disable_fallback_ap();
            }
            if (up_s != last_beacon_s && (up_s <= 15 || (up_s % 5) == 0)) {
                last_beacon_s = up_s;
                send_udp_beacon(up_s);
            }
        } else {
            int32_t down_s = (int32_t)((now - s_wifi_down_since_us) / 1000000);
            if (!s_confirmed) {
                // Unconfirmed (only reachable if this boot never became healthy): a build
                // that cannot reach the network must not keep the lamp away from the vendor
                // app: reboot, and Boot-Once has already pointed boot at stock.
                if (confirm_sm_wifi_revert_due(&s_csm, down_s, (int32_t)s_wifi_revert_s)) {
                    ESP_LOGW(TAG, "No Wi-Fi for %ds while unconfirmed -> reboot into stock", (int)down_s);
                    esp_restart();
                }
            } else if (down_s >= AP_FALLBACK_DELAY_S && !s_ap_active) {
                enable_fallback_ap();
            }
        }

        // Self-confirm once this boot has been healthy for CONFIRM_AFTER_S_DEF seconds:
        // lamp task looping and HTTP server up. Wi-Fi is not required (after a power cut
        // the router may come back later than the lamp).
        {
            int64_t alive = s_lamp_alive_us;
            bool healthy = s_http_ok && alive != 0 && (now - alive) < 2000000;
            if (confirm_sm_due(&s_csm, up_s, CONFIRM_AFTER_S_DEF, healthy)) {
                confirm_attempt("healthy boot");
            }
        }

        if (confirm_sm_deadman_due(&s_csm, s_keepalive, up_s, DEADMAN_TIMEOUT_S)) {
            ESP_LOGW(TAG, "Dead-man's-switch expired (%ds) -> rebooting into peer/stock slot", (int)up_s);
            esp_restart();
        }

        int64_t alive = s_lamp_alive_us;
        if (alive != 0 && (now - alive) > LAMP_STALL_US) {
            ESP_LOGE(TAG, "Lamp task stalled for %d ms -> restart", (int)((now - alive) / 1000));
            esp_restart();
        }
    }
}

void app_main(void)
{
    // FIRST: arm Boot-Once rollback before anything else can fail.
    boot_once_arm_rollback();

    // 160 MHz CPU: halves ISR entry latency and the time the Wi-Fi blob spends with
    // interrupts masked. SPI (APB 80 MHz), PWM (MAC 1 us timer), UART and esp_timer
    // do not depend on it. The SDK's own default does the same call before app_main;
    // here it runs after Boot-Once so that nothing precedes the rollback.
    esp_set_cpu_freq(ESP_CPU_FREQ_160M);

    ESP_LOGI(TAG, "lamp15-ambilight %s starting (cpu=%d MHz, free_heap=%u)",
             FW_VERSION, esp_clk_cpu_freq() / 1000000, (unsigned)esp_get_free_heap_size());

    s_confirm_mutex = xSemaphoreCreateMutex();
    if (!stream_arb_parse_ip(LAMP_PREFER_IP, (uint32_t *)&s_prefer_ip)) s_prefer_ip = 0;
    if (!stream_arb_parse_ip(LAMP_BEACON_HOST, &s_beacon_ip)) s_beacon_ip = 0;

    // Supervisor first so the dead-man and Wi-Fi-down revert are armed early.
    xTaskCreate(supervisor_task, "sup", SUP_TASK_STACK, NULL, SUP_TASK_PRIO, &s_sup_task);

    s_cmd_q = xQueueCreate(8, sizeof(lamp_cmd_t));
    cfg_defaults(&s_cfg);
    s_cfg_shadow = s_cfg;
    s_cfg_mutex = xSemaphoreCreateMutex();
    s_tick_sem = xSemaphoreCreateBinary();

    // Hardware: rail OFF, PWM at 0, WS2812 idle.
    lamp_hw_init();
    lamp_hw_set_cfg(&s_cfg.front);
    rear_init();
    rear_set_cfg(&s_cfg.rear);
    ws2812_hspi_init();

    wifi_start_zero_nvs();
    dial_start();   // after the network stack is up: its task uses a socket
    start_http_server();
    xTaskCreate(lamp_task, "lamp", LAMP_TASK_STACK, NULL, LAMP_TASK_PRIO, &s_lamp_task);
#if LAMP15_PROBE
    probe_start(&s_front_pm_cur);
#endif
}
