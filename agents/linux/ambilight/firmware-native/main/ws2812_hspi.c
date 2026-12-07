#include "ws2812_hspi.h"

#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "cyc_time.h"
#include "driver/spi.h"
#include "esp8266/pin_mux_register.h"
#include "esp8266/spi_struct.h"

static const char *TAG = "ws2812_hspi";

// 3-bit encoding at 2.5 MHz: every WS2812 bit is 3 SPI bits (100 = 0, 110 = 1), 400 ns each.
// One LED = 24 bits = 72 SPI bits = 9 bytes.
//
// Chunks are aligned to LED boundaries: 7 LEDs (63 bytes, 504 bits) per 64-byte FIFO load,
// 6 chunks for 40 LEDs (7+7+7+7+7+5). If a chunk boundary ever stretches past the LEDs'
// reset time, the LEDs latch whole pixels of the new frame and keep the rest of the old
// frame; no pixel ever receives another pixel's bits.
//
// Each chunk sits in its own 16-word slot so the ISR copies whole words.
#define LEDS_PER_CHUNK   7
#define NUM_CHUNKS       ((WS2812_NUM_LEDS + LEDS_PER_CHUNK - 1) / LEDS_PER_CHUNK)
#define CHUNK_WORDS      16
#define BYTES_PER_LED    9
#define SPI_BITS_PER_LED 72
#define NS_PER_SPI_BIT   400
#define LATCH_US         320    // >= 280 us reset for WS2812B-V5; also covers older parts
#define DEFAULT_ABORT_US 30     // gap above which a frame is cut (well below the 50 us datasheet reset)
#define MAX_ABORT_US     250
#define WAIT_HUNG_MS     6      // a 40-LED frame takes ~1.15 ms; anything past this is a lost interrupt


// Two encoded frames: the ISR sends s_buf[s_cur], show() encodes into the other one.
static DRAM_ATTR uint32_t s_buf[2][NUM_CHUNKS][CHUNK_WORDS];
static DRAM_ATTR uint16_t s_chunk_bits[NUM_CHUNKS];
static DRAM_ATTR uint32_t s_chunk_cyc[NUM_CHUNKS];   // chunk duration in CPU cycles

static DRAM_ATTR volatile uint8_t s_cur = 0;
static DRAM_ATTR volatile uint8_t s_busy = 0;
static DRAM_ATTR volatile uint8_t s_chunk = 0;
static DRAM_ATTR volatile uint8_t s_frame_torn = 0;
static DRAM_ATTR volatile uint8_t s_torn_pending = 0;
static DRAM_ATTR volatile uint8_t s_diag = 0;
static DRAM_ATTR volatile uint32_t s_chunk_start = 0;  // cycle stamp when the current chunk started
static DRAM_ATTR volatile uint32_t s_end_cyc = 0;      // cycle stamp when the line last went idle
static DRAM_ATTR uint32_t s_abort_cyc = 0;
static DRAM_ATTR TaskHandle_t s_owner = NULL;

// Counters (ISR + owner task)
static DRAM_ATTR volatile uint32_t s_n_torn = 0;
static DRAM_ATTR volatile uint32_t s_n_aborted = 0;
static DRAM_ATTR volatile uint32_t s_n_late = 0;
static DRAM_ATTR volatile uint32_t s_gap_worst = 0;     // cycles
static DRAM_ATTR volatile uint64_t s_gap_sum = 0;       // cycles
static DRAM_ATTR volatile uint32_t s_gap_n = 0;
static uint32_t s_n_frames = 0;
static uint32_t s_n_retx = 0;
static uint32_t s_n_hung = 0;
static uint32_t s_n_busy_drops = 0;

static bool s_inited = false;
static bool s_gamma_enabled = true;
static bool s_lit = false;
static uint32_t s_abort_us = DEFAULT_ABORT_US;
static uint32_t s_cyc_per_us = 80;

// Legacy (8-bit DRGB/DNRGB/WARLS and solid colour) mapping: gamma 2.2 with a 90 % cap
// (230/255), unchanged since 0.1.x. DRGB16 does not use it.
static const uint8_t s_gamma22_90[256] = {
      0,   0,   0,   0,   0,   0,   0,   0,   0,   0,   0,   0,   0,   0,   0,   0,
      0,   0,   1,   1,   1,   1,   1,   1,   1,   1,   1,   2,   2,   2,   2,   2,
      2,   3,   3,   3,   3,   4,   4,   4,   4,   5,   5,   5,   6,   6,   6,   7,
      7,   7,   8,   8,   8,   9,   9,  10,  10,  10,  11,  11,  12,  12,  13,  13,
     14,  14,  15,  15,  16,  16,  17,  17,  18,  19,  19,  20,  20,  21,  22,  22,
     23,  24,  24,  25,  26,  26,  27,  28,  29,  29,  30,  31,  32,  32,  33,  34,
     35,  36,  36,  37,  38,  39,  40,  41,  42,  43,  43,  44,  45,  46,  47,  48,
     49,  50,  51,  52,  53,  54,  55,  56,  57,  58,  59,  61,  62,  63,  64,  65,
     66,  67,  68,  70,  71,  72,  73,  74,  76,  77,  78,  79,  81,  82,  83,  85,
     86,  87,  89,  90,  91,  93,  94,  95,  97,  98, 100, 101, 103, 104, 105, 107,
    108, 110, 111, 113, 114, 116, 118, 119, 121, 122, 124, 126, 127, 129, 130, 132,
    134, 135, 137, 139, 140, 142, 144, 146, 147, 149, 151, 153, 154, 156, 158, 160,
    162, 164, 165, 167, 169, 171, 173, 175, 177, 179, 181, 183, 185, 187, 189, 191,
    193, 195, 197, 199, 201, 203, 205, 207, 209, 211, 213, 215, 218, 220, 222, 224,
    226, 228, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230,
    230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230
};

#define now_cyc_locked cyc_now_locked
#define now_cyc        cyc_now

static inline void IRAM_ATTR load_chunk(uint8_t buf, uint8_t chunk)
{
    const uint32_t *src = s_buf[buf][chunk];
    for (int i = 0; i < CHUNK_WORDS; ++i) {
        SPI1.data_buf[i] = src[i];
    }
    SPI1.user1.usr_mosi_bitlen = (uint32_t)s_chunk_bits[chunk] - 1u;
}

static inline void IRAM_ATTR frame_finished_isr(uint32_t end)
{
    s_end_cyc = end;
    if (s_frame_torn) {
        s_torn_pending = 1;
        s_n_torn++;
    }
    s_busy = 0;
    if (s_owner) {
        BaseType_t woken = pdFALSE;
        vTaskNotifyGiveFromISR(s_owner, &woken);
        if (woken == pdTRUE) {
            portYIELD_FROM_ISR();
        }
    }
}

// Runs inside the SDK SPI ISR on TRANS_DONE. Kept short: compute the gap, then either
// start the next chunk at once or cut the frame.
static IRAM_ATTR void hspi_event_cb(int event, void *arg)
{
    (void)arg;
    if (event != SPI_TRANS_DONE_EVENT || !s_busy) {
        return;
    }
    uint32_t now = now_cyc_locked();
    uint8_t chunk = s_chunk;
    uint32_t expected_end = s_chunk_start + s_chunk_cyc[chunk];
    uint32_t gap = now - expected_end;
    if ((int32_t)gap < 0) {
        gap = 0;
    }
    uint8_t next = (uint8_t)(chunk + 1u);
    if (next >= NUM_CHUNKS) {
        frame_finished_isr(expected_end);
        return;
    }
    if (gap > s_abort_cyc) {
        // The line has been low too long: the LEDs may already have latched. Stop here so
        // nothing is shifted onto the wrong pixels; the owner task re-sends the frame.
        s_n_late++;
        s_n_aborted++;
        s_frame_torn = 1;
        frame_finished_isr(expected_end);
        return;
    }
    load_chunk(s_cur, next);
    SPI1.cmd.usr = 1;
    uint32_t started = now_cyc_locked();
    s_chunk = next;
    s_chunk_start = started;
    // An NMI (Wi-Fi/PWM) between the check above and the start can still stretch the
    // gap. Measure the real gap and mark the frame for a re-send if it got too long.
    uint32_t real_gap = started - expected_end;
    if ((int32_t)real_gap < 0) {
        real_gap = 0;
    }
    if (real_gap > s_abort_cyc) {
        s_n_late++;
        s_frame_torn = 1;
    }
    if (s_diag) {
        if (real_gap > s_gap_worst) {
            s_gap_worst = real_gap;
        }
        s_gap_sum += real_gap;
        s_gap_n++;
    }
}

static void recompute_timing(void)
{
    uint32_t tpu = g_esp_ticks_per_us;
    if (tpu == 0) {
        tpu = 80;
    }
    s_cyc_per_us = tpu;
    for (int c = 0; c < NUM_CHUNKS; ++c) {
        int leds = WS2812_NUM_LEDS - c * LEDS_PER_CHUNK;
        if (leds > LEDS_PER_CHUNK) {
            leds = LEDS_PER_CHUNK;
        }
        s_chunk_bits[c] = (uint16_t)(leds * SPI_BITS_PER_LED);
        s_chunk_cyc[c] = (uint32_t)s_chunk_bits[c] * NS_PER_SPI_BIT * tpu / 1000u;
    }
    s_abort_cyc = s_abort_us * tpu;
}

esp_err_t ws2812_hspi_init(void)
{
    if (s_inited) {
        return ESP_OK;
    }
    memset(s_buf, 0, sizeof(s_buf));
    recompute_timing();

    spi_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    // - miso_en = 0 keeps GPIO12 free for the cold-white PWM.
    // - cs_en = 0 leaves GPIO15 alone.
    // - bit_tx_order = 0 is hardware MSB-first (the SDK's SPI_BIT_ORDER_MSB_FIRST macro is inverted).
    // - byte_tx_order = 0 sends bytes in memory order.
    cfg.interface.val = 0;
    cfg.interface.mosi_en = 1;
    cfg.interface.miso_en = 0;
    cfg.interface.cs_en = 0;
    cfg.interface.bit_tx_order = 0;
    cfg.interface.byte_tx_order = 0;
    cfg.mode = SPI_MASTER_MODE;
    // APB (80 MHz, independent of the 80/160 MHz CPU clock) / 32 = 2.5 MHz -> 400 ns per SPI bit.
    cfg.clk_div = (spi_clk_div_t)32;
    cfg.intr_enable.val = SPI_MASTER_DEFAULT_INTR_ENABLE;
    cfg.event_cb = hspi_event_cb;

    esp_err_t err = spi_init(HSPI_HOST, &cfg);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "spi_init(HSPI_HOST) failed: %d", err);
        return err;
    }

    // GPIO14 (HSPI_CLK) back to plain GPIO; no pull-up on GPIO13 (MOSI).
    PIN_FUNC_SELECT(PERIPHS_IO_MUX_MTMS_U, FUNC_GPIO14);
    PIN_PULLUP_DIS(PERIPHS_IO_MUX_MTCK_U);

    SPI1.user.usr_command = 0;
    SPI1.user.usr_addr = 0;
    SPI1.user.usr_dummy = 0;
    SPI1.user.usr_miso = 0;
    SPI1.user.usr_mosi = 1;
    SPI1.user.usr_mosi_highpart = 0;
    SPI1.user.cs_setup = 0;
    SPI1.user.cs_hold = 0;

    s_end_cyc = now_cyc();
    s_inited = true;
    ESP_LOGI(TAG, "HSPI WS2812 on GPIO13: %d LEDs, 2.5 MHz 3-bit, %d LED-aligned chunks, cpu %u MHz",
             WS2812_NUM_LEDS, NUM_CHUNKS, (unsigned)s_cyc_per_us);
    return ESP_OK;
}

void ws2812_hspi_set_owner(TaskHandle_t task) { s_owner = task; }
void ws2812_hspi_set_gamma(bool enabled) { s_gamma_enabled = enabled; }
bool ws2812_hspi_get_gamma(void) { return s_gamma_enabled; }
bool ws2812_hspi_is_lit(void) { return s_lit; }
bool ws2812_hspi_busy(void) { return s_busy != 0; }
void ws2812_hspi_set_diag(bool on) { s_diag = on ? 1 : 0; }
uint32_t ws2812_hspi_get_abort_gap_us(void) { return s_abort_us; }

void ws2812_hspi_set_abort_gap_us(uint32_t us)
{
    if (us < 5) us = 5;
    if (us > MAX_ABORT_US) us = MAX_ABORT_US;
    s_abort_us = us;
    portENTER_CRITICAL();
    s_abort_cyc = us * s_cyc_per_us;
    portEXIT_CRITICAL();
}

bool ws2812_hspi_take_torn(void)
{
    if (!s_torn_pending) {
        return false;
    }
    s_torn_pending = 0;
    return true;
}

bool ws2812_hspi_wait_idle(uint32_t timeout_ms)
{
    if (!s_busy) {
        return true;
    }
    int64_t t0 = mono_us();
    while (s_busy) {
        int64_t el = mono_us() - t0;
        if (el > (int64_t)timeout_ms * 1000) {
            if (el > (int64_t)WAIT_HUNG_MS * 1000 && SPI1.cmd.usr == 0) {
                // Hardware is idle but the completion interrupt never came: recover.
                portENTER_CRITICAL();
                if (s_busy) {
                    s_busy = 0;
                    s_end_cyc = now_cyc_locked();
                    s_n_hung++;
                }
                portEXIT_CRITICAL();
                return true;
            }
            return false;
        }
        // Woken by the ISR at frame end; one tick (10 ms) is only a safety net.
        ulTaskNotifyTake(pdTRUE, 1);
    }
    return true;
}

uint8_t ws2812_hspi_legacy_map(uint8_t v)
{
    if (s_gamma_enabled) {
        return s_gamma22_90[v];
    }
    return (uint8_t)(((uint32_t)v * 230u) / 255u);
}

static inline void encode_byte_3bit(uint8_t val, uint8_t *dst)
{
    uint32_t acc = 0;
    for (int i = 7; i >= 0; --i) {
        acc = (acc << 3) | (((val >> i) & 1u) ? 0x6u : 0x4u);
    }
    dst[0] = (uint8_t)(acc >> 16);
    dst[1] = (uint8_t)(acc >> 8);
    dst[2] = (uint8_t)acc;
}

static bool line_ready(void)
{
    if (!ws2812_hspi_wait_idle(WAIT_HUNG_MS + 2)) {
        s_n_busy_drops++;
        return false;
    }
    // Keep the reset/latch low time since the end of the previous frame.
    // (Not ets_delay_us: it spins on raw ccount and ends early across a tick.)
    uint32_t need = LATCH_US * s_cyc_per_us;
    while ((uint32_t)(now_cyc() - s_end_cyc) < need) {
    }
    return true;
}

static void start_frame(void)
{
    portENTER_CRITICAL();
    s_chunk = 0;
    s_frame_torn = 0;
    s_busy = 1;
    load_chunk(s_cur, 0);
    SPI1.cmd.usr = 1;
    s_chunk_start = now_cyc_locked();
    portEXIT_CRITICAL();
    s_n_frames++;
}

bool ws2812_hspi_show(const uint8_t *wire, size_t num_leds)
{
    if (!s_inited) {
        return false;
    }
    // Encode into the buffer the ISR is not reading. s_cur only changes in this task.
    uint8_t back = (uint8_t)(s_cur ^ 1u);
    bool any_lit = false;
    size_t count = num_leds > WS2812_NUM_LEDS ? WS2812_NUM_LEDS : num_leds;
    for (size_t i = 0; i < WS2812_NUM_LEDS; ++i) {
        uint8_t r = 0, g = 0, b = 0;
        if (i < count && wire != NULL) {
            r = wire[i * 3u + 0u];
            g = wire[i * 3u + 1u];
            b = wire[i * 3u + 2u];
        }
        any_lit |= (r | g | b) != 0;
        uint8_t *dst = (uint8_t *)s_buf[back][i / LEDS_PER_CHUNK] + (i % LEDS_PER_CHUNK) * BYTES_PER_LED;
        // WS2812 wire order: G, R, B
        encode_byte_3bit(g, dst + 0);
        encode_byte_3bit(r, dst + 3);
        encode_byte_3bit(b, dst + 6);
    }
    if (!line_ready()) {
        return false;
    }
    s_cur = back;
    s_lit = any_lit;
    s_torn_pending = 0;   // a new full frame supersedes any pending re-send
    start_frame();
    return true;
}

bool ws2812_hspi_retransmit(void)
{
    if (!s_inited || !line_ready()) {
        return false;
    }
    s_n_retx++;
    start_frame();
    return true;
}

void ws2812_hspi_get_stats(ws2812_stats_t *out)
{
    uint32_t worst, n;
    uint64_t sum;
    portENTER_CRITICAL();
    worst = s_gap_worst;
    n = s_gap_n;
    sum = s_gap_sum;
    portEXIT_CRITICAL();
    uint32_t tpu = s_cyc_per_us ? s_cyc_per_us : 80;
    out->frames = s_n_frames;
    out->retransmits = s_n_retx;
    out->torn = s_n_torn;
    out->aborted = s_n_aborted;
    out->late_chunks = s_n_late;
    out->hung = s_n_hung;
    out->busy_drops = s_n_busy_drops;
    out->gap_worst_ns = (uint32_t)(((uint64_t)worst * 1000u) / tpu);
    out->gap_avg_ns = n ? (uint32_t)((sum * 1000u) / ((uint64_t)n * tpu)) : 0u;
    out->gap_count = n;
}

void ws2812_hspi_reset_stats(void)
{
    portENTER_CRITICAL();
    s_n_torn = 0;
    s_n_aborted = 0;
    s_n_late = 0;
    s_gap_worst = 0;
    s_gap_sum = 0;
    s_gap_n = 0;
    portEXIT_CRITICAL();
    s_n_frames = 0;
    s_n_retx = 0;
    s_n_hung = 0;
    s_n_busy_drops = 0;
}
