// Frames from the wireless dial's receiver (the "puck"), pure logic, host-tested in
// test/test_dial.c.
//
// The receiver on the bar's board sends 8N1 at 4800 baud on GPIO2 and is never written
// to. A frame is 8 bytes:
//
//   5A <id> 02 <cmd> <step> 00 00 <sum>
//
// `sum` is the low byte of the sum of bytes 0..6. The receiver repeats each event a few
// times with the same id, so an id equal to the previous one is the same event. `cmd`:
// 01 press, 02 press and turn right, 03 press and turn left, 04 turn right, 05 turn left,
// 06 long press. `step` (i8) is the number of clicks for a turn, ±1 slowly and up to ±3
// on a fast turn; it can read ff on a press.
// Seen on the bar 2026-12-08 with the probe build; the command table follows K-4U's
// ESPHome `yeelight_remote` component.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#define DIAL_SYNC      0x5A
#define DIAL_FRAME_LEN 8

enum {
    DIAL_PRESS = 1,
    DIAL_PRESS_RIGHT = 2,
    DIAL_PRESS_LEFT = 3,
    DIAL_RIGHT = 4,
    DIAL_LEFT = 5,
    DIAL_LONG_PRESS = 6,
};

typedef struct {
    uint8_t buf[DIAL_FRAME_LEN];
    uint8_t n;
    bool have_last_id;
    uint8_t last_id;
    uint32_t frames, repeats, bad_sum, bad_cmd;
} dial_parser_t;

typedef struct {
    uint8_t id;
    uint8_t cmd;
    int8_t step;
} dial_event_t;

static inline void dial_parser_init(dial_parser_t *p) { memset(p, 0, sizeof(*p)); }

// Forget the last id (for example after a long silence) so a new event with the same id
// is not taken for a repeat. The receiver counts ids up, so this only matters on a wrap.
static inline void dial_parser_forget(dial_parser_t *p) { p->have_last_id = false; }

// Feed one byte. Returns true and fills `ev` when a new event is complete.
static inline bool dial_parser_byte(dial_parser_t *p, uint8_t b, dial_event_t *ev)
{
    if (p->n == 0) {
        if (b != DIAL_SYNC) return false;     // hunt for the start byte
        p->buf[p->n++] = b;
        return false;
    }
    p->buf[p->n++] = b;
    if (p->n < DIAL_FRAME_LEN) return false;
    p->n = 0;

    uint8_t sum = 0;
    for (int i = 0; i < DIAL_FRAME_LEN - 1; ++i) sum = (uint8_t)(sum + p->buf[i]);
    if (sum != p->buf[DIAL_FRAME_LEN - 1]) {
        p->bad_sum++;
        // The bad frame may have started on a data byte that equals the start byte:
        // look for another start byte inside it and resume from there.
        for (int i = 1; i < DIAL_FRAME_LEN; ++i) {
            if (p->buf[i] == DIAL_SYNC) {
                uint8_t rest = (uint8_t)(DIAL_FRAME_LEN - i);
                memmove(p->buf, p->buf + i, rest);
                p->n = rest;
                break;
            }
        }
        return false;
    }
    uint8_t cmd = p->buf[3];
    if (cmd < DIAL_PRESS || cmd > DIAL_LONG_PRESS) {
        p->bad_cmd++;
        return false;
    }
    p->frames++;
    if (p->have_last_id && p->buf[1] == p->last_id) {
        p->repeats++;
        return false;
    }
    p->have_last_id = true;
    p->last_id = p->buf[1];
    ev->id = p->buf[1];
    ev->cmd = cmd;
    ev->step = (int8_t)p->buf[4];
    return true;
}

static inline const char *dial_cmd_name(uint8_t cmd)
{
    switch (cmd) {
    case DIAL_PRESS: return "press";
    case DIAL_PRESS_RIGHT: return "press_right";
    case DIAL_PRESS_LEFT: return "press_left";
    case DIAL_RIGHT: return "right";
    case DIAL_LEFT: return "left";
    case DIAL_LONG_PRESS: return "long_press";
    default: return "none";
    }
}
