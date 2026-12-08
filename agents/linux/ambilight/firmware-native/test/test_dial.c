// The dial's frames: the bytes captured from the bar's receiver with the probe build.
#include <stdio.h>
#include <string.h>
#include "dial_frame.h"
static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { printf("FAIL: " __VA_ARGS__); printf("\n"); fails++; } } while (0)

static int hexbytes(const char *hex, uint8_t *out)
{
    int n = 0;
    for (; hex[0] && hex[1]; hex += 2) {
        unsigned v;
        sscanf(hex, "%2x", &v);
        out[n++] = (uint8_t)v;
    }
    return n;
}

static int feed(dial_parser_t *p, const char *hex, dial_event_t *evs, int max)
{
    uint8_t b[256];
    int n = hexbytes(hex, b), k = 0;
    for (int i = 0; i < n; ++i) {
        dial_event_t ev;
        if (dial_parser_byte(p, b[i], &ev) && k < max) evs[k++] = ev;
    }
    return k;
}

int main(void)
{
    dial_parser_t p;
    dial_event_t ev[16];
    dial_parser_init(&p);

    // Captured 2026-12-08: turn left, press+right twice, press+left twice, long press.
    // Each event arrives three times with the same id.
    int k = feed(&p,
                 "5a0a0205ff00006a5a0a0205ff00006a5a0a0205ff00006a"
                 "5a0b02020100006a5a0b02020100006a5a0b02020100006a"
                 "5a0c02020100006b5a0c02020100006b5a0c02020100006b"
                 "5a120203ff0000705a120203ff0000705a120203ff000070"
                 "5a170203ff0000755a170203ff0000755a170203ff000075"
                 "5a180206ff0000795a180206ff0000795a180206ff000079",
                 ev, 16);
    CHECK(k == 6, "six events, got %d", k);
    CHECK(ev[0].cmd == DIAL_LEFT && ev[0].step == -1 && ev[0].id == 0x0a, "left");
    CHECK(ev[1].cmd == DIAL_PRESS_RIGHT && ev[1].step == 1, "press right");
    CHECK(ev[2].cmd == DIAL_PRESS_RIGHT && ev[2].id == 0x0c, "press right again (new id)");
    CHECK(ev[3].cmd == DIAL_PRESS_LEFT && ev[3].step == -1, "press left");
    CHECK(ev[5].cmd == DIAL_LONG_PRESS, "long press");
    CHECK(p.frames == 18 && p.repeats == 12 && p.bad_sum == 0, "frames %u repeats %u bad %u",
          (unsigned)p.frames, (unsigned)p.repeats, (unsigned)p.bad_sum);
    CHECK(strcmp(dial_cmd_name(DIAL_LONG_PRESS), "long_press") == 0, "name");

    // Noise before a frame, and a broken checksum, are skipped.
    dial_parser_init(&p);
    k = feed(&p, "00ff705a0d0204010000005a0d02040100006e", ev, 16);
    CHECK(k == 1 && ev[0].cmd == DIAL_RIGHT && ev[0].step == 1 && ev[0].id == 0x0d,
          "recovered after a bad frame: k=%d", k);
    CHECK(p.bad_sum == 1, "one bad checksum (%u)", (unsigned)p.bad_sum);

    // An unknown command is not an event.
    dial_parser_init(&p);
    k = feed(&p, "5a0e020900000073", ev, 16);
    CHECK(k == 0 && p.bad_cmd == 1, "unknown command");

    // The same id after forgetting counts again.
    dial_parser_init(&p);
    k = feed(&p, "5a0f020100000000", ev, 16);   // sum: 5a+0f+02+01 = 6c, not 00
    CHECK(k == 0, "bad sum");
    k = feed(&p, "5a0f02010000006c", ev, 16);
    CHECK(k == 1 && ev[0].cmd == DIAL_PRESS, "press");
    k = feed(&p, "5a0f02010000006c", ev, 16);
    CHECK(k == 0, "repeat");
    dial_parser_forget(&p);
    k = feed(&p, "5a0f02010000006c", ev, 16);
    CHECK(k == 1, "after forget");

    if (fails) {
        printf("test_dial: %d failure(s)\n", fails);
        return 1;
    }
    printf("test_dial: ok\n");
    return 0;
}
