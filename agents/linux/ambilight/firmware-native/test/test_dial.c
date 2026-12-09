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

// Bytes at 4800 baud: about 2 ms each, starting at `t_us`.
static int feed_at(dial_parser_t *p, const char *hex, int64_t t_us, dial_event_t *evs, int max)
{
    uint8_t b[256];
    int n = hexbytes(hex, b), k = 0;
    for (int i = 0; i < n; ++i) {
        dial_event_t ev;
        if (dial_parser_byte(p, b[i], t_us + 2083 * i, &ev) && k < max) evs[k++] = ev;
    }
    return k;
}

static int64_t s_t;
static int feed(dial_parser_t *p, const char *hex, dial_event_t *evs, int max)
{
    s_t += 100000;
    return feed_at(p, hex, s_t, evs, max);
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

    // The same id within DIAL_FORGET_US is a repeat; after a longer silence it is new.
    dial_parser_init(&p);
    k = feed_at(&p, "5a0f020100000000", 0, ev, 16);   // sum: 5a+0f+02+01 = 6c, not 00
    CHECK(k == 0, "bad sum");
    k = feed_at(&p, "5a0f02010000006c", 20000, ev, 16);
    CHECK(k == 1 && ev[0].cmd == DIAL_PRESS, "press");
    k = feed_at(&p, "5a0f02010000006c", 60000, ev, 16);
    CHECK(k == 0, "repeat");
    k = feed_at(&p, "5a0f02010000006c", 60000 + DIAL_FORGET_US + 1, ev, 16);
    CHECK(k == 1, "same id after a silence");

    // Seen 2026-12-08 on 1.2.0: the first event after a silence came out twice. Its
    // three copies, arriving long after the previous event, must make one event.
    dial_parser_init(&p);
    k = feed_at(&p, "5a240206000000865a24020600000086", 0, ev, 16);
    CHECK(k == 1 && ev[0].cmd == DIAL_LONG_PRESS, "long press");
    k = feed_at(&p,
                "5a250206000000875a250206000000875a25020600000087",
                30000000, ev, 16);
    CHECK(k == 1 && ev[0].id == 0x25, "long press after 30 s silence: one event, got %d", k);

    // Expecting-repeat hint identifies repeat frames as soon as byte 1 (id) arrives,
    // without suppressing new ids or ids past DIAL_FORGET_US.
    dial_parser_init(&p);
    k = feed_at(&p, "5a31020401000092", 1000, ev, 16);
    CHECK(k == 1 && !dial_parser_expecting_repeat(&p, 20000), "idle parser not expecting repeat");
    dial_event_t tmp;
    CHECK(!dial_parser_byte(&p, 0x5a, 20000, &tmp), "sync only");
    CHECK(!dial_parser_expecting_repeat(&p, 20000), "no id yet");
    CHECK(!dial_parser_byte(&p, 0x31, 22083, &tmp), "repeat id");
    CHECK(dial_parser_expecting_repeat(&p, 22083), "same id within forget window");
    CHECK(!dial_parser_expecting_repeat(&p, 22083 + DIAL_FORGET_US + 1),
          "same id after forget window is new");
    // Finish the repeat frame and start a new id: must not be flagged as repeat.
    k = feed_at(&p, "0204010000925a32", 24166, ev, 16);
    CHECK(k == 0 && !dial_parser_expecting_repeat(&p, 40000), "new id not a repeat");

    if (fails) {
        printf("test_dial: %d failure(s)\n", fails);
        return 1;
    }
    printf("test_dial: ok\n");
    return 0;
}
