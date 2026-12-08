// Hardware probe (debug build only). See probe.h and PROTOCOL.md "Hardware probe".
#include "probe.h"

#if LAMP15_PROBE

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "esp_attr.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_wifi.h"

#include "driver/adc.h"
#include "driver/gpio.h"
#include "esp8266/gpio_struct.h"

#include "cyc_time.h"
#include "probe_logic.h"
#include "rear.h"

static const char *TAG = "probe";

extern uint32_t spi_flash_get_id(void);

#define PROBE_TASK_PRIO     2         // below the supervisor (3): the probe never delays it
#define PROBE_TASK_STACK    2560
#define PROBE_START_DELAY_MS 5000     // first scan 5 s after boot (a crash here lands in stock)
#define PROBE_BUSY_EDGES_S  2000      // more edges per second than this: stop watching the pin
#define RING_SIZE           256       // edge records for the UART pin (power of two)
#define HIST_N              60        // ADC history: 60 entries
#define HIST_EVERY_S        10        //   one every 10 s = 10 minutes
#define UART_DEF_GPIO       -1        // off: dial.c owns GPIO2 (the dial's receiver)
#define UART_DEF_BAUD       4800

// ---------------------------------------------------------------------------------------
// Pins the probe may look at. GPIO4, 5, 12 and 13 drive the light; GPIO1 is our own log
// output (UART0 TX); GPIO6..11 are the flash. None of those is ever touched.
// ---------------------------------------------------------------------------------------
typedef struct {
    uint8_t gpio;
    bool config;          // the probe may set the pad's function, direction and pull
    bool isr;             // edges can be counted by interrupt (GPIO16 cannot: polled)
    bool may_drive;       // an explicit pulse or I2C request may drive it
    const char *note;
    // last scan
    pin_class_t cls;
    uint8_t n, free_ones, pulled_ones;
    uint8_t level;
    // edge monitor (written by the ISR)
    volatile uint32_t edges;
    volatile uint32_t last_us;
    volatile uint32_t min_gap_us;
    uint32_t edges_prev;
    uint32_t rate;        // edges in the last second
    bool busy;            // stopped watching: too many edges
} probe_pin_t;

static probe_pin_t s_pins[] = {
    {.gpio = 0,  .config = true,  .isr = true,  .may_drive = true,  .note = "boot strap, must be high at reset"},
    {.gpio = 3,  .config = false, .isr = true,  .may_drive = false, .note = "UART0 RX, read only"},
    {.gpio = 14, .config = true,  .isr = true,  .may_drive = true,  .note = "HSPI CLK pad, unused by this firmware"},
    {.gpio = 15, .config = true,  .isr = true,  .may_drive = true,  .note = "boot strap, must be low at reset"},
    {.gpio = 16, .config = true,  .isr = false, .may_drive = true,  .note = "RTC GPIO: pull-down only, polled"},
};
#define N_PINS (sizeof(s_pins) / sizeof(s_pins[0]))

static SemaphoreHandle_t s_lock;
static const volatile float *s_front_pm;
static int32_t s_scan_count;
static int64_t s_scan_at_us;
static int64_t s_boot_us;
static bool s_isr_ok;

// UART pin edge ring (ISR producer, probe task consumer)
typedef struct { uint32_t t_us; uint8_t level; } edge_rec_t;
static edge_rec_t s_ring[RING_SIZE];
static volatile uint16_t s_ring_head, s_ring_tail;
static volatile uint32_t s_ring_drops;
static volatile int8_t s_uart_idx = -1;      // index into s_pins, -1 = off
static uint32_t s_uart_baud = UART_DEF_BAUD;
static uart_dec_t s_dec;
static probe_msgs_t s_msgs;

// ADC (TOUT)
static esp_err_t s_adc_err = ESP_FAIL;
static adc_stats_t s_adc;                    // since boot, one reading per second
typedef struct { uint16_t raw; uint16_t front_pm; uint16_t rear_ma; } hist_t;
static hist_t s_hist[HIST_N];
static uint8_t s_hist_head;
static uint8_t s_hist_n;

// GPIO16 poll
static uint8_t s_gpio16_last = 0xFF;

static int pin_index(int gpio)
{
    for (size_t i = 0; i < N_PINS; ++i) {
        if (s_pins[i].gpio == gpio) return (int)i;
    }
    return -1;
}

static inline uint32_t IRAM_ATTR isr_now_us(void)
{
    // Same base as mono_us(); inside an ISR the tick cannot run between the two loads.
    uint32_t tpu = g_esp_ticks_per_us ? g_esp_ticks_per_us : 80u;
    return (uint32_t)g_esp_os_us + soc_get_ccount() / tpu;
}

static void IRAM_ATTR edge_isr(void *arg)
{
    int i = (int)arg;
    probe_pin_t *p = &s_pins[i];
    uint32_t now = isr_now_us();
    uint8_t lv = (uint8_t)((GPIO.in >> p->gpio) & 1);
    if (p->edges) {
        uint32_t gap = now - p->last_us;
        if (gap < p->min_gap_us) p->min_gap_us = gap;
    }
    p->last_us = now;
    p->edges++;
    if (i == s_uart_idx) {
        uint16_t next = (uint16_t)((s_ring_head + 1) & (RING_SIZE - 1));
        if (next == s_ring_tail) {
            s_ring_drops++;
        } else {
            s_ring[s_ring_head].t_us = now;
            s_ring[s_ring_head].level = lv;
            s_ring_head = next;
        }
    }
}

static void pin_watch(probe_pin_t *p, bool on)
{
    if (!p->isr || !s_isr_ok) return;
    gpio_set_intr_type(p->gpio, on && !p->busy ? GPIO_INTR_ANYEDGE : GPIO_INTR_DISABLE);
}

static void pin_pull(const probe_pin_t *p, bool on)
{
    if (p->gpio == 16) {
        if (on) gpio_pulldown_en(16); else gpio_pulldown_dis(16);
    } else {
        if (on) gpio_pullup_en(p->gpio); else gpio_pullup_dis(p->gpio);
    }
}

static int read_ones(int gpio, int n)
{
    int ones = 0;
    for (int k = 0; k < n; ++k) {
        ones += gpio_get_level(gpio) ? 1 : 0;
        cyc_delay_us(200);
    }
    return ones;
}

// Read every pin with the pull off and on, classify it, and leave it as an input with
// the pull on (a floating pin stays quiet that way). Caller holds s_lock.
static void scan_pins(void)
{
    const int n = 16;
    for (size_t i = 0; i < N_PINS; ++i) {
        probe_pin_t *p = &s_pins[i];
        pin_watch(p, false);
        if (p->config) gpio_set_direction(p->gpio, GPIO_MODE_INPUT);
        pin_pull(p, false);
        vTaskDelay(pdMS_TO_TICKS(20));
        p->free_ones = (uint8_t)read_ones(p->gpio, n);
        pin_pull(p, true);
        vTaskDelay(pdMS_TO_TICKS(20));
        p->pulled_ones = (uint8_t)read_ones(p->gpio, n);
        p->n = (uint8_t)n;
        p->cls = pin_classify(n, p->free_ones, p->pulled_ones, p->gpio != 16);
        p->level = (uint8_t)gpio_get_level(p->gpio);
        pin_watch(p, true);
    }
    s_scan_count++;
    s_scan_at_us = mono_us();
}

static void uart_reset(int idx, uint32_t baud)
{
    s_uart_idx = -1;                // the ISR stops recording first
    s_ring_tail = s_ring_head;
    uart_dec_init(&s_dec, baud);
    if (idx >= 0) s_dec.level = gpio_get_level(s_pins[idx].gpio) != 0;
    // A pause of three byte times ends a message.
    probe_msgs_init(&s_msgs, s_dec.bit_us * 30);
    s_uart_baud = baud;
    s_uart_idx = (int8_t)idx;
}

static void hw_init(void)
{
    // Pads to GPIO function, inputs, pull on, no interrupt yet. GPIO3 keeps its UART
    // function (read only).
    for (size_t i = 0; i < N_PINS; ++i) {
        probe_pin_t *p = &s_pins[i];
        p->min_gap_us = UINT32_MAX;
        if (!p->config) {
            pin_pull(p, true);
            continue;
        }
        gpio_config_t io = {
            .pin_bit_mask = 1u << p->gpio,
            .mode = GPIO_MODE_INPUT,
            .pull_up_en = p->gpio != 16,
            .pull_down_en = p->gpio == 16,
            .intr_type = GPIO_INTR_DISABLE,
        };
        gpio_config(&io);
    }
    // dial.c normally installed the ISR service already; adding a handler tells.
    gpio_install_isr_service(0);
    s_isr_ok = true;
    for (size_t i = 0; i < N_PINS; ++i) {
        if (s_pins[i].isr && gpio_isr_handler_add(s_pins[i].gpio, edge_isr, (void *)i) != ESP_OK) s_isr_ok = false;
    }
    if (!s_isr_ok) {
        ESP_LOGW(TAG, "no GPIO ISR service: edges are not counted");
    }

    adc_config_t ac = {.mode = ADC_READ_TOUT_MODE, .clk_div = 8};
    s_adc_err = adc_init(&ac);
    if (s_adc_err != ESP_OK) {
        uint16_t v;
        s_adc_err = adc_read(&v);   // dial.c initialised it already
    }
    adc_stats_reset(&s_adc);
}

static void drain_uart(uint32_t now)
{
    int out = -1;
    while (s_ring_tail != s_ring_head) {
        edge_rec_t e = s_ring[s_ring_tail];
        s_ring_tail = (uint16_t)((s_ring_tail + 1) & (RING_SIZE - 1));
        if (uart_dec_edge(&s_dec, e.t_us, e.level != 0, &out) == 1) {
            probe_msgs_add(&s_msgs, e.t_us, (uint8_t)out);
        }
    }
    if (uart_dec_idle(&s_dec, now, &out) == 1) probe_msgs_add(&s_msgs, now, (uint8_t)out);
}

static void probe_task(void *arg)
{
    (void)arg;
    vTaskDelay(pdMS_TO_TICKS(PROBE_START_DELAY_MS));
    xSemaphoreTake(s_lock, portMAX_DELAY);
    hw_init();
    scan_pins();
    uart_reset(pin_index(UART_DEF_GPIO), UART_DEF_BAUD);
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "first scan done, adc %s", s_adc_err == ESP_OK ? "ok" : "unavailable");

    int64_t next_s = mono_us() + 1000000;
    int32_t secs = 0;
    for (;;) {
        vTaskDelay(1);
        int64_t now = mono_us();
        xSemaphoreTake(s_lock, portMAX_DELAY);
        drain_uart((uint32_t)now);

        // GPIO16 has no interrupt: count its changes here (10 ms resolution).
        int i16 = pin_index(16);
        if (i16 >= 0) {
            uint8_t lv = (uint8_t)gpio_get_level(16);
            if (s_gpio16_last != 0xFF && lv != s_gpio16_last) {
                probe_pin_t *p = &s_pins[i16];
                uint32_t t = (uint32_t)now;
                if (p->edges && (t - p->last_us) < p->min_gap_us) p->min_gap_us = t - p->last_us;
                p->last_us = t;
                p->edges++;
            }
            s_gpio16_last = lv;
        }

        if (now >= next_s) {
            next_s += 1000000;
            secs++;
            for (size_t i = 0; i < N_PINS; ++i) {
                probe_pin_t *p = &s_pins[i];
                uint32_t e = p->edges;
                p->rate = e - p->edges_prev;
                p->edges_prev = e;
                if (p->isr && !p->busy && p->rate > PROBE_BUSY_EDGES_S) {
                    p->busy = true;
                    pin_watch(p, false);
                    ESP_LOGW(TAG, "GPIO%u: %u edges/s, no longer watched", p->gpio, (unsigned)p->rate);
                }
            }
            if (s_adc_err == ESP_OK) {
                uint16_t v = 0;
                if (adc_read(&v) == ESP_OK && v != 0xFFFF) {
                    adc_stats_add(&s_adc, v);
                    if (secs % HIST_EVERY_S == 0) {
                        rear_stats_t rs;
                        rear_get_stats(&rs);
                        float pm = s_front_pm ? *s_front_pm : 0.0f;
                        s_hist_head = (uint8_t)((s_hist_head + 1) % HIST_N);
                        s_hist[s_hist_head].raw = v;
                        s_hist[s_hist_head].front_pm = (uint16_t)(pm + 0.5f);
                        s_hist[s_hist_head].rear_ma = (uint16_t)(rs.est_ma > 65535 ? 65535 : rs.est_ma);
                        if (s_hist_n < HIST_N) s_hist_n++;
                    }
                }
            }
        }
        xSemaphoreGive(s_lock);
    }
}

void probe_start(const volatile float *front_pm)
{
    s_front_pm = front_pm;
    s_boot_us = mono_us();
    s_lock = xSemaphoreCreateMutex();
    uart_dec_init(&s_dec, UART_DEF_BAUD);
    probe_msgs_init(&s_msgs, s_dec.bit_us * 30);
    xTaskCreate(probe_task, "probe", PROBE_TASK_STACK, NULL, PROBE_TASK_PRIO, NULL);
}

// ---------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------
static const char *reset_name(esp_reset_reason_t r)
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

typedef struct { char *b; size_t cap; int len; } jbuf_t;

static void jb(jbuf_t *j, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void jb(jbuf_t *j, const char *fmt, ...)
{
    if (j->len < 0 || (size_t)j->len >= j->cap) { j->len = -1; return; }
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(j->b + j->len, j->cap - (size_t)j->len, fmt, ap);
    va_end(ap);
    if (n < 0 || (size_t)(j->len + n) >= j->cap) j->len = -1;
    else j->len += n;
}

static esp_err_t send_json(httpd_req_t *req, const jbuf_t *j)
{
    if (j->len < 0) {
        httpd_resp_set_status(req, HTTPD_500);
        return httpd_resp_send(req, "json overflow", 13);
    }
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, j->b, j->len);
}

static esp_err_t send_status(httpd_req_t *req, const char *status, const char *json)
{
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, json, (ssize_t)strlen(json));
}

// Short ids of what the probe has seen, for a client that only wants the gist.
static void json_found(jbuf_t *j)
{
    bool first = true;
#define FOUND(...) do { jb(j, first ? "\"" : ",\""); jb(j, __VA_ARGS__); jb(j, "\""); first = false; } while (0)
    jb(j, "\"found\":[");
    if (s_msgs.count) FOUND("uart-gpio%u", (unsigned)s_pins[s_uart_idx >= 0 ? s_uart_idx : 0].gpio);
    if (s_adc_err == ESP_OK && s_adc.n && s_adc.max > 10) FOUND("adc");
    for (size_t i = 0; i < N_PINS; ++i) {
        const probe_pin_t *p = &s_pins[i];
        if (p->edges) FOUND("gpio%u-signal", p->gpio);
        else if (p->cls == PIN_CLASS_HIGH || p->cls == PIN_CLASS_LOW || p->cls == PIN_CLASS_ACTIVE)
            FOUND("gpio%u-%s", p->gpio, pin_class_name(p->cls));
    }
    jb(j, "]");
#undef FOUND
}

static void json_hw(jbuf_t *j)
{
    uint8_t mac[6] = {0};
    esp_wifi_get_mac(ESP_IF_WIFI_STA, mac);
    uint32_t now = (uint32_t)mono_us();
    int64_t now64 = mono_us();

    jb(j, "{\"probe\":1,\"uptime_s\":%d,", (int)((now64 - s_boot_us) / 1000000));
    jb(j, "\"chip\":{\"mac\":\"%02x:%02x:%02x:%02x:%02x:%02x\",\"reset\":\"%s\",\"flash_id\":\"0x%06x\","
          "\"sdk\":\"%s\",\"free_heap\":%u},",
       mac[0], mac[1], mac[2], mac[3], mac[4], mac[5], reset_name(esp_reset_reason()),
       (unsigned)(spi_flash_get_id() & 0xFFFFFF), esp_get_idf_version(), (unsigned)esp_get_free_heap_size());
    jb(j, "\"scan\":{\"count\":%d,\"age_s\":%d},", (int)s_scan_count,
       s_scan_count ? (int)((now64 - s_scan_at_us) / 1000000) : -1);

    // ADC: the raw reading is 0..1023 for 0..~1.0 V on the TOUT pin.
    jb(j, "\"adc\":{\"ok\":%s", s_adc_err == ESP_OK ? "true" : "false");
    if (s_adc_err == ESP_OK && s_adc.n) {
        jb(j, ",\"raw\":%u,\"mv\":%u,\"min\":%u,\"max\":%u,\"mean_x100\":%u,\"var_x100\":%u,\"n\":%u",
           s_adc.last, (unsigned)((uint32_t)s_adc.last * 1000 / 1023), s_adc.min, s_adc.max,
           (unsigned)adc_stats_mean_x100(&s_adc), (unsigned)adc_stats_var_x100(&s_adc), (unsigned)s_adc.n);
    }
    jb(j, ",\"hist_every_s\":%d,\"hist\":[", HIST_EVERY_S);
    for (int k = s_hist_n - 1; k >= 0; --k) {     // oldest first
        const hist_t *h = &s_hist[(s_hist_head + HIST_N - k) % HIST_N];
        jb(j, "%s[%u,%u,%u]", k == s_hist_n - 1 ? "" : ",", h->raw, h->front_pm, h->rear_ma);
    }
    jb(j, "]},");

    jb(j, "\"pins\":[");
    for (size_t i = 0; i < N_PINS; ++i) {
        const probe_pin_t *p = &s_pins[i];
        uint32_t edges = p->edges;
        jb(j, "%s{\"gpio\":%u,\"class\":\"%s\",\"free_ones\":%u,\"pulled_ones\":%u,\"of\":%u,"
              "\"level\":%u,\"edges\":%u,\"rate\":%u,\"min_gap_us\":%d,\"last_age_ms\":%d,"
              "\"watched\":%s,\"may_drive\":%s,\"note\":\"%s\"}",
           i ? "," : "", p->gpio, pin_class_name(p->cls), p->free_ones, p->pulled_ones, p->n,
           (unsigned)gpio_get_level(p->gpio), (unsigned)edges, (unsigned)p->rate,
           edges > 1 ? (int)p->min_gap_us : -1, edges ? (int)((now - p->last_us) / 1000) : -1,
           (p->isr && s_isr_ok && !p->busy) || p->gpio == 16 ? "true" : "false",
           p->may_drive ? "true" : "false", p->note);
    }
    jb(j, "],");

    int ui = s_uart_idx;
    jb(j, "\"uart\":{\"gpio\":%d,\"baud\":%u,\"bytes\":%u,\"framing_errors\":%u,\"drops\":%u,\"messages\":%u,\"recent\":[",
       ui >= 0 ? s_pins[ui].gpio : -1, (unsigned)s_uart_baud, (unsigned)s_dec.bytes,
       (unsigned)s_dec.framing_errors, (unsigned)s_ring_drops, (unsigned)s_msgs.count);
    for (int k = 0; k < PROBE_MSG_SLOTS; ++k) {
        const probe_msg_t *m = probe_msgs_get(&s_msgs, k);
        if (!m) break;
        jb(j, "%s{\"age_ms\":%u,\"len\":%u,\"truncated\":%s,\"hex\":\"", k ? "," : "",
           (unsigned)((now - m->t_us) / 1000), m->len, m->truncated ? "true" : "false");
        for (int b = 0; b < m->len; ++b) jb(j, "%02x", m->b[b]);
        jb(j, "\"}");
    }
    jb(j, "]},");
    json_found(j);
    jb(j, "}\n");
}

static esp_err_t handle_hw(httpd_req_t *req)
{
    static char buf[3584];
    jbuf_t j = {.b = buf, .cap = sizeof(buf), .len = 0};
    if (!s_lock || xSemaphoreTake(s_lock, pdMS_TO_TICKS(2000)) != pdTRUE) {
        return send_status(req, "503 Service Unavailable", "{\"ok\":false,\"err\":\"probe busy\"}\n");
    }
    json_hw(&j);
    xSemaphoreGive(s_lock);
    return send_json(req, &j);
}

static bool qint(const char *q, const char *key, int *out)
{
    char v[16];
    if (httpd_query_key_value(q, key, v, sizeof(v)) != ESP_OK) return false;
    char *end = NULL;
    long x = strtol(v, &end, 10);
    if (end == v || *end != '\0') return false;
    *out = (int)x;
    return true;
}

// do=adc: burst of readings for telling a microphone or light sensor from a steady divider.
static esp_err_t probe_adc_burst(httpd_req_t *req, const char *q)
{
    int n = 256, us = 500;
    qint(q, "n", &n);
    qint(q, "us", &us);
    if (n < 1) n = 1;
    if (n > 1024) n = 1024;
    if (us < 100) us = 100;
    if (us > 10000) us = 10000;
    if ((int64_t)n * us > 2000000) n = 2000000 / us;   // at most 2 s
    if (s_adc_err != ESP_OK) return send_status(req, "409 Conflict", "{\"ok\":false,\"err\":\"adc unavailable\"}\n");

    adc_stats_t st;
    adc_stats_reset(&st);
    uint16_t first[32];
    int nf = 0;
    int64_t t0 = mono_us(), last_yield = t0;
    for (int k = 0; k < n; ++k) {
        uint16_t v = 0;
        if (adc_read(&v) != ESP_OK || v == 0xFFFF) continue;
        adc_stats_add(&st, v);
        if (nf < 32) first[nf++] = v;
        int64_t due = t0 + (int64_t)(k + 1) * us;
        int64_t now = mono_us();
        if (now - last_yield > 10000) {      // let lower tasks run every 10 ms
            vTaskDelay(1);
            last_yield = mono_us();
        } else if (due > now) {
            cyc_delay_us((uint32_t)(due - now));
        }
    }
    int64_t span = mono_us() - t0;
    static char buf[640];
    jbuf_t j = {.b = buf, .cap = sizeof(buf), .len = 0};
    jb(&j, "{\"ok\":true,\"n\":%u,\"span_us\":%d,\"min\":%u,\"max\":%u,\"mean_x100\":%u,\"var_x100\":%u,\"first\":[",
       (unsigned)st.n, (int)span, st.n ? st.min : 0, st.max, (unsigned)adc_stats_mean_x100(&st),
       (unsigned)adc_stats_var_x100(&st));
    for (int k = 0; k < nf; ++k) jb(&j, "%s%u", k ? "," : "", first[k]);
    jb(&j, "]}\n");
    return send_json(req, &j);
}

// do=pulse: drive one floating pin for a moment so a person can see what it lights.
static esp_err_t probe_pulse(httpd_req_t *req, const char *q)
{
    int gpio = -1, level = 1, ms = 500;
    if (!qint(q, "gpio", &gpio)) return send_status(req, "400 Bad Request", "{\"ok\":false,\"err\":\"gpio missing\"}\n");
    qint(q, "level", &level);
    qint(q, "ms", &ms);
    level = level ? 1 : 0;
    int idx = pin_index(gpio);
    if (idx < 0 || !s_pins[idx].may_drive) {
        return send_status(req, "403 Forbidden", "{\"ok\":false,\"err\":\"not a pin the probe may drive\"}\n");
    }
    probe_pin_t *p = &s_pins[idx];
    if (p->cls != PIN_CLASS_FLOATING || p->edges) {
        // Something drives it (or a signal was seen): driving it too would fight that.
        return send_status(req, "409 Conflict", "{\"ok\":false,\"err\":\"pin is not floating\"}\n");
    }
    // A reset while a strap pin is held at its wrong level would boot into the ROM loader
    // (GPIO0/2 low) or the SDIO mode (GPIO15 high): keep those pulses short.
    bool strap_risk = ((gpio == 0 || gpio == 2) && level == 0) || (gpio == 15 && level == 1);
    int max_ms = strap_risk ? 500 : 3000;
    if (ms < 10) ms = 10;
    if (ms > max_ms) ms = max_ms;

    xSemaphoreTake(s_lock, portMAX_DELAY);
    pin_watch(p, false);
    gpio_set_level(gpio, (uint32_t)level);
    gpio_set_direction(gpio, GPIO_MODE_OUTPUT);
    vTaskDelay(pdMS_TO_TICKS(ms));
    gpio_set_direction(gpio, GPIO_MODE_INPUT);
    pin_pull(p, true);
    vTaskDelay(1);
    p->edges = 0;                    // our own pulse is not a signal
    p->min_gap_us = UINT32_MAX;
    pin_watch(p, true);
    xSemaphoreGive(s_lock);

    char out[96];
    snprintf(out, sizeof(out), "{\"ok\":true,\"gpio\":%d,\"level\":%d,\"ms\":%d}\n", gpio, level, ms);
    return send_status(req, "200 OK", out);
}

// do=i2c: a slow open-drain address scan on two pins.
#define I2C_HALF_US 50     // 10 kHz

static inline void od(int pin, bool high)
{
    if (high) {
        gpio_set_direction(pin, GPIO_MODE_INPUT);
    } else {
        gpio_set_level(pin, 0);
        gpio_set_direction(pin, GPIO_MODE_OUTPUT);
    }
}

static bool scl_high(int scl)
{
    od(scl, true);
    for (int k = 0; k < 20 && !gpio_get_level(scl); ++k) cyc_delay_us(50);   // clock stretch, 1 ms
    return gpio_get_level(scl) != 0;
}

static bool i2c_probe_addr(int sda, int scl, uint8_t addr)
{
    // START
    od(sda, true); scl_high(scl); cyc_delay_us(I2C_HALF_US);
    od(sda, false); cyc_delay_us(I2C_HALF_US);
    od(scl, false); cyc_delay_us(I2C_HALF_US);
    uint8_t byte = (uint8_t)(addr << 1);   // write
    for (int b = 7; b >= 0; --b) {
        od(sda, (byte >> b) & 1);
        cyc_delay_us(I2C_HALF_US);
        scl_high(scl);
        cyc_delay_us(I2C_HALF_US);
        od(scl, false);
    }
    od(sda, true);
    cyc_delay_us(I2C_HALF_US);
    scl_high(scl);
    cyc_delay_us(I2C_HALF_US / 2);
    bool ack = gpio_get_level(sda) == 0;
    cyc_delay_us(I2C_HALF_US / 2);
    od(scl, false);
    cyc_delay_us(I2C_HALF_US);
    // STOP
    od(sda, false); cyc_delay_us(I2C_HALF_US);
    scl_high(scl); cyc_delay_us(I2C_HALF_US);
    od(sda, true); cyc_delay_us(I2C_HALF_US);
    return ack;
}

static bool i2c_pin_ok(const probe_pin_t *p, bool driven_ok)
{
    if (!p->may_drive || p->gpio == 16) return false;   // GPIO16 has no open drain
    if (p->edges || p->cls == PIN_CLASS_ACTIVE || p->cls == PIN_CLASS_LOW) return false;
    if (p->cls == PIN_CLASS_HIGH) return driven_ok;     // an external pull-up, or a driver
    return p->cls == PIN_CLASS_FLOATING;
}

static esp_err_t probe_i2c(httpd_req_t *req, const char *q)
{
    int sda = -1, scl = -1, driven_ok = 0;
    qint(q, "sda", &sda);
    qint(q, "scl", &scl);
    qint(q, "driven_ok", &driven_ok);
    int is = pin_index(sda), ic = pin_index(scl);
    if (is < 0 || ic < 0 || is == ic) {
        return send_status(req, "400 Bad Request", "{\"ok\":false,\"err\":\"sda and scl must be two probe pins\"}\n");
    }
    probe_pin_t *ps = &s_pins[is], *pc = &s_pins[ic];
    if (!i2c_pin_ok(ps, driven_ok) || !i2c_pin_ok(pc, driven_ok)) {
        return send_status(req, "409 Conflict",
                           "{\"ok\":false,\"err\":\"a pin is low, active or has edges (high pins need driven_ok=1)\"}\n");
    }

    xSemaphoreTake(s_lock, portMAX_DELAY);
    pin_watch(ps, false);
    pin_watch(pc, false);
    pin_pull(ps, true);
    pin_pull(pc, true);
    od(sda, true);
    od(scl, true);
    cyc_delay_us(200);
    bool idle_high = gpio_get_level(sda) && gpio_get_level(scl);
    uint8_t found[16];
    int nfound = 0;
    if (idle_high) {
        for (int a = 0x08; a <= 0x77; ++a) {
            if (i2c_probe_addr(sda, scl, (uint8_t)a) && nfound < (int)sizeof(found)) found[nfound++] = (uint8_t)a;
            if ((a & 7) == 7) vTaskDelay(1);
        }
    }
    od(sda, true);
    od(scl, true);
    vTaskDelay(1);
    ps->edges = 0; pc->edges = 0;
    ps->min_gap_us = UINT32_MAX; pc->min_gap_us = UINT32_MAX;
    pin_watch(ps, true);
    pin_watch(pc, true);
    xSemaphoreGive(s_lock);

    static char buf[256];
    jbuf_t j = {.b = buf, .cap = sizeof(buf), .len = 0};
    jb(&j, "{\"ok\":true,\"sda\":%d,\"scl\":%d,\"bus\":\"%s\",\"found\":[", sda, scl, idle_high ? "idle" : "stuck_low");
    for (int k = 0; k < nfound; ++k) jb(&j, "%s\"0x%02x\"", k ? "," : "", found[k]);
    jb(&j, "]}\n");
    return send_json(req, &j);
}

static esp_err_t probe_uart(httpd_req_t *req, const char *q)
{
    int gpio = s_uart_idx >= 0 ? s_pins[s_uart_idx].gpio : UART_DEF_GPIO, baud = (int)s_uart_baud;
    qint(q, "gpio", &gpio);
    qint(q, "baud", &baud);
    int idx = gpio < 0 ? -1 : pin_index(gpio);
    if (gpio >= 0 && (idx < 0 || !s_pins[idx].isr)) {
        return send_status(req, "400 Bad Request", "{\"ok\":false,\"err\":\"not an interrupt-capable probe pin\"}\n");
    }
    if (baud < 300) baud = 300;
    if (baud > 57600) baud = 57600;    // edge timestamps are taken in an ISR: keep bits >= 17 us
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uart_reset(idx, (uint32_t)baud);
    xSemaphoreGive(s_lock);
    char out[80];
    snprintf(out, sizeof(out), "{\"ok\":true,\"gpio\":%d,\"baud\":%d}\n", idx >= 0 ? gpio : -1, baud);
    return send_status(req, "200 OK", out);
}

static esp_err_t handle_probe(httpd_req_t *req)
{
    char q[128] = {0}, what[12] = {0};
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) != ESP_OK ||
        httpd_query_key_value(q, "do", what, sizeof(what)) != ESP_OK) {
        return send_status(req, "400 Bad Request", "{\"ok\":false,\"err\":\"do=scan|adc|uart|pulse|i2c\"}\n");
    }
    if (!s_lock || s_scan_count == 0) {
        return send_status(req, "503 Service Unavailable", "{\"ok\":false,\"err\":\"probe not started yet\"}\n");
    }
    if (strcmp(what, "scan") == 0) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        scan_pins();
        xSemaphoreGive(s_lock);
        return handle_hw(req);
    }
    if (strcmp(what, "adc") == 0) return probe_adc_burst(req, q);
    if (strcmp(what, "uart") == 0) return probe_uart(req, q);
    if (strcmp(what, "pulse") == 0) return probe_pulse(req, q);
    if (strcmp(what, "i2c") == 0) return probe_i2c(req, q);
    return send_status(req, "400 Bad Request", "{\"ok\":false,\"err\":\"do=scan|adc|uart|pulse|i2c\"}\n");
}

void probe_register_http(httpd_handle_t srv)
{
    const httpd_uri_t uris[] = {
        {.uri = "/hw",    .method = HTTP_GET,  .handler = handle_hw},
        {.uri = "/probe", .method = HTTP_POST, .handler = handle_probe},
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); ++i) {
        httpd_register_uri_handler(srv, &uris[i]);
    }
}

#endif  // LAMP15_PROBE
