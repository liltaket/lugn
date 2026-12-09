// The wireless dial and the board ADC. See dial.h and PROTOCOL.md "Wireless dial".
#include "dial.h"

#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "esp_attr.h"
#include "esp_log.h"

#include "driver/adc.h"
#include "driver/gpio.h"
#include "esp8266/gpio_struct.h"

#include "lwip/sockets.h"

#include "cyc_time.h"
#include "dial_frame.h"
#include "soft_uart.h"

static const char *TAG = "dial";

#define DIAL_GPIO           2
#define DIAL_BAUD           4800
#define DIAL_TASK_PRIO      6         // below the lamp task (7) and tcpip (8), above httpd (5) and supervisor (3)
#define DIAL_TASK_STACK     2048
#define RING_SIZE           256       // edge records (power of two); a frame has <= 10 edges
#define FLOOD_EDGES_S       3000      // more than this per second: not the receiver, pause
#define FLOOD_PAUSE_S       10
#define PEER_N              4
#define PEER_TTL_US         30000000  // a status client gets events for 30 s
#define RESEND_US           40000     // each event goes out twice, 40 ms apart
#define ADC_EVERY_US        2000000

typedef struct { uint32_t t_us; uint8_t level; } edge_rec_t;
static edge_rec_t s_ring[RING_SIZE];
static volatile uint16_t s_head, s_tail;
static volatile uint32_t s_drops, s_edges;

static uart_dec_t s_dec;
static dial_parser_t s_parser;
static TaskHandle_t s_task;

typedef struct { uint32_t ip; uint16_t port; int64_t seen_us; } peer_t;
static peer_t s_peers[PEER_N];

static dial_stats_t s_st;

static bool s_adc_ok;
static volatile uint16_t s_adc_raw = 0xFFFF;
static uint64_t s_adc_sum;
static uint32_t s_adc_n;

static void IRAM_ATTR dial_isr(void *arg)
{
    (void)arg;
    uint32_t tpu = g_esp_ticks_per_us ? g_esp_ticks_per_us : 80u;
    uint32_t now = (uint32_t)g_esp_os_us + soc_get_ccount() / tpu;
    uint8_t lv = (uint8_t)((GPIO.in >> DIAL_GPIO) & 1);
    s_edges++;
    uint16_t next = (uint16_t)((s_head + 1) & (RING_SIZE - 1));
    if (next == s_tail) {
        s_drops++;
        return;
    }
    bool was_empty = s_head == s_tail;
    s_ring[s_head].t_us = now;
    s_ring[s_head].level = lv;
    s_head = next;
    // Wake the task at the first edge of a burst rather than at its next tick (10 ms);
    // it drains the ring, so the next edge after that wakes it again.
    if (was_empty && s_task) {
        BaseType_t woken = pdFALSE;
        vTaskNotifyGiveFromISR(s_task, &woken);
        if (woken == pdTRUE) portYIELD_FROM_ISR();
    }
}

void dial_note_peer(uint32_t ip, uint16_t port)
{
    int64_t now = mono_us();
    portENTER_CRITICAL();
    int slot = -1, oldest = 0;
    for (int i = 0; i < PEER_N; ++i) {
        if (s_peers[i].ip == ip && s_peers[i].port == port) { slot = i; break; }
        if (s_peers[i].seen_us < s_peers[oldest].seen_us) oldest = i;
    }
    if (slot < 0) slot = oldest;
    s_peers[slot].ip = ip;
    s_peers[slot].port = port;
    s_peers[slot].seen_us = now;
    portEXIT_CRITICAL();
}

static int live_peers(peer_t *out, int64_t now)
{
    int n = 0;
    portENTER_CRITICAL();
    for (int i = 0; i < PEER_N; ++i) {
        if (s_peers[i].ip != 0 && now - s_peers[i].seen_us < PEER_TTL_US) out[n++] = s_peers[i];
    }
    portEXIT_CRITICAL();
    return n;
}

static void send_event(int *sock, const uint8_t *pkt, int64_t now)
{
    peer_t peers[PEER_N];
    int n = live_peers(peers, now);
    s_st.peers = (uint8_t)n;
    if (n == 0) return;
    // Opened on first use: a peer only exists once a status request came in over the
    // network, so lwip is up by then. socket() before tcpip_adapter_init() asserts.
    if (*sock < 0) *sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_IP);
    if (*sock < 0) return;
    for (int i = 0; i < n; ++i) {
        struct sockaddr_in dst;
        memset(&dst, 0, sizeof(dst));
        dst.sin_family = AF_INET;
        dst.sin_addr.s_addr = peers[i].ip;
        dst.sin_port = peers[i].port;
        if (sendto(*sock, pkt, 8, 0, (struct sockaddr *)&dst, sizeof(dst)) == 8) s_st.sent++;
    }
}

static void dial_task(void *arg)
{
    (void)arg;
    int sock = -1;
    uint8_t pkt[8];
    int64_t resend_at = 0;
    int64_t next_adc = mono_us();
    int64_t window_start = mono_us();
    uint32_t window_edges = s_edges;
    int64_t paused_until = 0;
    TickType_t wait = 1;

    for (;;) {
        // Edges wake the task; one tick is the longest it sleeps (flood check, resend, ADC).
        if (wait) ulTaskNotifyTake(pdTRUE, wait);
        wait = 1;
        int64_t now = mono_us();

        // A line that toggles far faster than 4800 baud is not the receiver: stop
        // listening for a while instead of spending the CPU in the interrupt.
        if (now - window_start >= 1000000) {
            uint32_t e = s_edges;
            if (paused_until == 0 && e - window_edges > FLOOD_EDGES_S) {
                gpio_set_intr_type(DIAL_GPIO, GPIO_INTR_DISABLE);
                paused_until = now + (int64_t)FLOOD_PAUSE_S * 1000000;
                s_st.flood_pauses++;
                ESP_LOGW(TAG, "GPIO%d: %u edges/s, paused", DIAL_GPIO, (unsigned)(e - window_edges));
            }
            window_edges = e;
            window_start = now;
        }
        if (paused_until != 0 && now >= paused_until) {
            paused_until = 0;
            s_tail = s_head;
            uart_dec_init(&s_dec, DIAL_BAUD);
            gpio_set_intr_type(DIAL_GPIO, GPIO_INTR_ANYEDGE);
        }

        int out = -1;
        bool have = false;
        dial_event_t ev;
        uint32_t byte_start = 0;   // start of the byte that completed the event
        while (s_tail != s_head) {
            edge_rec_t e = s_ring[s_tail];
            s_tail = (uint16_t)((s_tail + 1) & (RING_SIZE - 1));
            byte_start = s_dec.start_us;   // an edge finishes the byte open before it
            if (uart_dec_edge(&s_dec, e.t_us, e.level != 0, &out) == 1 &&
                dial_parser_byte(&s_parser, (uint8_t)out, now, &ev)) {
                have = true;
                if (s_tail != s_head) wait = 0;   // the rest of the ring next pass, at once
                break;   // one event per pass; the rest waits in the ring
            }
        }
        // The frame's last byte (the checksum) has no edge after it: for a new event
        // (not a repeat of the id already emitted), wait out its remaining bits (at most
        // ~2 ms) rather than sleeping a 10 ms tick, then take it on an immediate pass
        // that first drains any edges that arrived meanwhile.
        if (!have && s_dec.in_frame && s_parser.n == DIAL_FRAME_LEN - 1 &&
            !dial_parser_expecting_repeat(&s_parser, now)) {
            now = mono_us();
            int32_t left = (int32_t)(s_dec.start_us + 10u * s_dec.bit_us - (uint32_t)now);
            if (left > 0 && left <= (int32_t)(10u * s_dec.bit_us)) {
                cyc_delay_us((uint32_t)left + 20u);
                wait = 0;
                continue;
            }
        }
        // If preemption let new edges land in the ring after the drain loop above,
        // process them before checking idle so a stop-bit edge is never missed.
        if (!have && s_tail != s_head) {
            wait = 0;
            continue;
        }
        if (!have) {
            now = mono_us();
            byte_start = s_dec.start_us;
            if (uart_dec_idle(&s_dec, (uint32_t)now, &out) == 1 &&
                dial_parser_byte(&s_parser, (uint8_t)out, now, &ev)) {
                have = true;
            }
        }

        if (have) {
            s_st.events++;
            s_st.seq++;
            s_st.last_cmd = ev.cmd;
            s_st.last_step = ev.step;
            s_st.last_us = now;
            pkt[0] = 'L';
            pkt[1] = 1;
            pkt[2] = DIAL_EVENT_REPLY;
            pkt[3] = s_st.seq;
            pkt[4] = ev.cmd;
            pkt[5] = (uint8_t)ev.step;
            pkt[6] = ev.id;
            pkt[7] = 0;
            send_event(&sock, pkt, now);
            resend_at = now + RESEND_US;
            int32_t lat = (int32_t)((uint32_t)mono_us() - (byte_start + 10u * s_dec.bit_us));
            s_st.decode_us_last = lat > 0 ? (uint32_t)lat : 0;
            if (s_st.decode_us_last > s_st.decode_us_max) s_st.decode_us_max = s_st.decode_us_last;
        } else if (resend_at != 0 && now >= resend_at) {
            send_event(&sock, pkt, now);
            resend_at = 0;
        }

        s_st.frames = s_parser.frames;
        s_st.repeats = s_parser.repeats;
        s_st.bad_sum = s_parser.bad_sum;
        s_st.bad_cmd = s_parser.bad_cmd;
        s_st.framing_errors = s_dec.framing_errors;
        s_st.drops = s_drops;

        // Defer periodic ADC reads while a dial frame or turn burst is active so
        // adc_read() never stalls decoding or Wi-Fi transmission.
        bool dial_busy = s_dec.in_frame || s_parser.n != 0 ||
                         (s_st.last_us != 0 && now - s_st.last_us < 500000);
        if (s_adc_ok && !dial_busy && now >= next_adc) {
            next_adc = now + ADC_EVERY_US;
            uint16_t v = 0;
            if (adc_read(&v) == ESP_OK && v <= 1023) {
                s_adc_raw = v;
                s_adc_sum += v;
                s_adc_n++;
            }
        }
    }
}

void dial_start(void)
{
    uart_dec_init(&s_dec, DIAL_BAUD);
    dial_parser_init(&s_parser);

    gpio_config_t io = {
        .pin_bit_mask = 1u << DIAL_GPIO,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = 1,              // the receiver drives it; idle is high
        .pull_down_en = 0,
        .intr_type = GPIO_INTR_DISABLE,
    };
    gpio_config(&io);
    s_dec.level = gpio_get_level(DIAL_GPIO) != 0;
    if (gpio_install_isr_service(0) != ESP_OK) {
        ESP_LOGW(TAG, "GPIO ISR service already installed");
    }
    if (gpio_isr_handler_add(DIAL_GPIO, dial_isr, NULL) == ESP_OK) {
        gpio_set_intr_type(DIAL_GPIO, GPIO_INTR_ANYEDGE);
    } else {
        ESP_LOGE(TAG, "no GPIO interrupt: the dial is not read");
    }

    adc_config_t ac = {.mode = ADC_READ_TOUT_MODE, .clk_div = 8};
    s_adc_ok = adc_init(&ac) == ESP_OK;

    xTaskCreate(dial_task, "dial", DIAL_TASK_STACK, NULL, DIAL_TASK_PRIO, &s_task);
}

void dial_get_stats(dial_stats_t *out)
{
    *out = s_st;
}

uint16_t board_adc_raw(void)
{
    return s_adc_raw;
}

uint32_t board_adc_mean_x100(void)
{
    uint32_t n = s_adc_n;
    return n ? (uint32_t)((s_adc_sum * 100 + n / 2) / n) : 0;
}
