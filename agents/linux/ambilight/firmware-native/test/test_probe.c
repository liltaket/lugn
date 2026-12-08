// Hardware probe logic: pin classes, the soft UART decoder, message grouping, ADC stats.
#include <stdio.h>
#include <string.h>
#include "probe_logic.h"
static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { printf("FAIL: " __VA_ARGS__); printf("\n"); fails++; } } while (0)

// Feed one 8N1 byte starting at t (only the edges, as the ISR records them). Returns the
// time just after the stop bit.
static uint32_t send_byte(uart_dec_t *d, uint32_t t, uint32_t bit, uint8_t v, bool stop,
                          int *got, int *n_got, int *errs)
{
    bool bits[10];
    bits[0] = false;
    for (int i = 0; i < 8; ++i) bits[1 + i] = (v >> i) & 1;
    bits[9] = stop;
    bool level = d->level;
    for (int i = 0; i < 10; ++i) {
        if (bits[i] != level) {
            int out = -1;
            int r = uart_dec_edge(d, t + (uint32_t)i * bit, bits[i], &out);
            if (r == 1) got[(*n_got)++] = out;
            if (r < 0) (*errs)++;
            level = bits[i];
        }
    }
    if (!stop) {
        // Back to idle after a broken stop bit so the next start edge exists.
        int out = -1;
        int r = uart_dec_edge(d, t + 10 * bit, true, &out);
        if (r == 1) got[(*n_got)++] = out;
        if (r < 0) (*errs)++;
    }
    return t + 10 * bit;
}

int main(void)
{
    // --- pin classes (GPIO0..15: pull-up) ---
    CHECK(pin_classify(8, 8, 8, true) == PIN_CLASS_HIGH, "high");
    CHECK(pin_classify(8, 0, 0, true) == PIN_CLASS_LOW, "low");
    CHECK(pin_classify(8, 0, 8, true) == PIN_CLASS_FLOATING, "floating follows pull-up");
    CHECK(pin_classify(8, 3, 8, true) == PIN_CLASS_FLOATING, "wandering free, held by pull-up");
    CHECK(pin_classify(8, 8, 3, true) == PIN_CLASS_ACTIVE, "moves under the pull");
    CHECK(pin_classify(8, 8, 0, true) == PIN_CLASS_ACTIVE, "high free, low pulled up: a signal");
    CHECK(pin_classify(0, 0, 0, true) == PIN_CLASS_UNKNOWN, "no reads");
    // --- GPIO16: pull-down ---
    CHECK(pin_classify(8, 8, 0, false) == PIN_CLASS_FLOATING, "gpio16 follows pull-down");
    CHECK(pin_classify(8, 8, 8, false) == PIN_CLASS_HIGH, "gpio16 high");
    CHECK(pin_classify(8, 0, 0, false) == PIN_CLASS_LOW, "gpio16 low");
    CHECK(pin_classify(8, 4, 0, false) == PIN_CLASS_FLOATING, "gpio16 wandering free");
    CHECK(strcmp(pin_class_name(PIN_CLASS_FLOATING), "floating") == 0, "name");

    // --- soft UART at 4800 baud ---
    uart_dec_t d;
    uart_dec_init(&d, 4800);
    CHECK(d.bit_us == 208, "bit time %u", (unsigned)d.bit_us);
    int got[64], n = 0, errs = 0;
    const uint8_t msg[] = {0x55, 0x00, 0xFF, 0xA5, 0x01, 0x80, 0x7E};
    uint32_t t = 1000;
    for (size_t i = 0; i < sizeof(msg); ++i) {
        t = send_byte(&d, t, 208, msg[i], true, got, &n, &errs);
        t += 50;   // a short idle gap between bytes
    }
    int out = -1;
    if (uart_dec_idle(&d, t + 5000, &out) == 1) got[n++] = out;
    CHECK(errs == 0, "no framing errors (%d)", errs);
    CHECK(n == (int)sizeof(msg), "byte count %d", n);
    for (int i = 0; i < n && i < (int)sizeof(msg); ++i) {
        CHECK(got[i] == msg[i], "byte %d: %02x != %02x", i, got[i], msg[i]);
    }
    CHECK(d.bytes == sizeof(msg), "decoder byte counter");

    // Back-to-back bytes (no idle gap) and a baud off by 3 % still decode.
    uart_dec_init(&d, 4800);
    n = 0; errs = 0; t = 0;
    for (int i = 0; i < 4; ++i) t = send_byte(&d, t, 214, (uint8_t)(0x30 + i), true, got, &n, &errs);
    if (uart_dec_idle(&d, t + 5000, &out) == 1) got[n++] = out;
    CHECK(n == 4 && errs == 0, "back to back: %d bytes, %d errors", n, errs);
    for (int i = 0; i < n; ++i) CHECK(got[i] == 0x30 + i, "b2b byte %d = %02x", i, got[i]);

    // A broken stop bit counts as a framing error, and decoding recovers afterwards.
    uart_dec_init(&d, 4800);
    n = 0; errs = 0; t = 0;
    t = send_byte(&d, t, 208, 0x12, false, got, &n, &errs);
    t += 2000;
    t = send_byte(&d, t, 208, 0x34, true, got, &n, &errs);
    if (uart_dec_idle(&d, t + 5000, &out) == 1) got[n++] = out;
    CHECK(d.framing_errors == 1, "framing errors %u", (unsigned)d.framing_errors);
    CHECK(n == 1 && got[0] == 0x34, "recovered: n=%d first=%02x", n, n ? got[0] : -1);

    // Idle does not finish a frame before its stop bit.
    uart_dec_init(&d, 4800);
    uart_dec_edge(&d, 100, false, &out);
    CHECK(uart_dec_idle(&d, 100 + 9 * 208, &out) == 0, "too early");
    uart_dec_edge(&d, 100 + 9 * 208, true, &out);   // the stop bit's rising edge
    CHECK(uart_dec_idle(&d, 100 + 10 * 208, &out) == 1 && out == 0x00, "all-zero byte with stop");
    // Without that edge the line stayed low: a break, not a byte.
    uart_dec_init(&d, 4800);
    uart_dec_edge(&d, 100, false, &out);
    CHECK(uart_dec_idle(&d, 100 + 10 * 208, &out) == -1, "break is a framing error");

    // Wrap-around of the microsecond counter.
    uart_dec_init(&d, 4800);
    n = 0; errs = 0;
    t = send_byte(&d, 0xFFFFFF00u, 208, 0xC3, true, got, &n, &errs);
    if (uart_dec_idle(&d, t + 5000, &out) == 1) got[n++] = out;
    CHECK(n == 1 && got[0] == 0xC3, "wrap: n=%d %02x", n, n ? got[0] : -1);

    // --- messages ---
    probe_msgs_t m;
    probe_msgs_init(&m, 5000);
    CHECK(probe_msgs_get(&m, 0) == NULL, "empty");
    probe_msgs_add(&m, 100, 1);
    probe_msgs_add(&m, 2200, 2);
    probe_msgs_add(&m, 4300, 3);
    probe_msgs_add(&m, 50000, 9);
    CHECK(m.count == 2, "two messages (%u)", (unsigned)m.count);
    const probe_msg_t *a = probe_msgs_get(&m, 1), *b = probe_msgs_get(&m, 0);
    CHECK(a && a->len == 3 && a->b[0] == 1 && a->b[2] == 3 && a->t_us == 100, "first message");
    CHECK(b && b->len == 1 && b->b[0] == 9, "second message");
    CHECK(probe_msgs_get(&m, 2) == NULL, "only two");
    for (int i = 0; i < 40; ++i) probe_msgs_add(&m, 50001 + (uint32_t)i, (uint8_t)i);
    b = probe_msgs_get(&m, 0);
    CHECK(b && b->len == PROBE_MSG_MAX && b->truncated, "truncated long message");
    for (int i = 0; i < 20; ++i) probe_msgs_add(&m, 1000000u + (uint32_t)i * 100000u, (uint8_t)i);
    CHECK(probe_msgs_get(&m, PROBE_MSG_SLOTS - 1) != NULL, "ring full");
    CHECK(probe_msgs_get(&m, PROBE_MSG_SLOTS) == NULL, "ring bound");
    CHECK(probe_msgs_get(&m, 0)->b[0] == 19, "newest is last");

    // --- ADC stats ---
    adc_stats_t s;
    adc_stats_reset(&s);
    CHECK(adc_stats_mean_x100(&s) == 0 && adc_stats_var_x100(&s) == 0, "empty stats");
    for (int i = 0; i < 100; ++i) adc_stats_add(&s, 500);
    CHECK(s.min == 500 && s.max == 500 && adc_stats_mean_x100(&s) == 50000, "steady mean");
    CHECK(adc_stats_var_x100(&s) == 0, "steady variance");
    adc_stats_reset(&s);
    adc_stats_add(&s, 0);
    adc_stats_add(&s, 1023);
    CHECK(adc_stats_mean_x100(&s) == 51150, "mean %u", (unsigned)adc_stats_mean_x100(&s));
    CHECK(adc_stats_var_x100(&s) == 26163225, "variance %u", (unsigned)adc_stats_var_x100(&s));
    adc_stats_reset(&s);
    for (int i = 0; i < 4096; ++i) adc_stats_add(&s, (i & 1) ? 1023 : 0);
    CHECK(adc_stats_var_x100(&s) == 26163225, "large n variance %u", (unsigned)adc_stats_var_x100(&s));

    if (fails) {
        printf("test_probe: %d failure(s)\n", fails);
        return 1;
    }
    printf("test_probe: ok\n");
    return 0;
}
