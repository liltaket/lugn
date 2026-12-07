// Which datagrams on the realtime port may light the LEDs.
//
// Port 21324 is WLED's, and other devices on a LAN broadcast their own protocols on it.
// Their first bytes can look like a WLED protocol number, so a datagram is a frame only
// if everything about it is right: a whole frame for this lamp, exactly, and a short
// timeout so that the light always ends by itself. Pure logic, host-tested.
#pragma once
#include <stdbool.h>
#include <stdint.h>

#define STREAM_PROTO_DRGB    2     // [2, timeout, R, G, B, ...]
#define STREAM_PROTO_DRGB16  0x20  // [0x20, timeout, R lo, R hi, G lo, G hi, B lo, B hi, ...]
#define STREAM_TIMEOUT_MAX_S 10

// One broadcaster seen in the wild puts "GS" at offset 2 and its own payload length
// (datagram length - 6, little endian) at offset 4.
static inline bool stream_frame_is_gs(const uint8_t *p, int n)
{
    return n >= 6 && p[2] == 'G' && p[3] == 'S' && (p[4] | (p[5] << 8)) == n - 6;
}

static inline bool stream_frame_ok(const uint8_t *p, int n, int leds)
{
    if (n < 2) return false;
    int want = p[0] == STREAM_PROTO_DRGB ? 2 + leds * 3
             : p[0] == STREAM_PROTO_DRGB16 ? 2 + leds * 6
             : -1;
    if (n != want) return false;
    if (p[1] == 0 || p[1] > STREAM_TIMEOUT_MAX_S) return false;
    return !stream_frame_is_gs(p, n);
}
