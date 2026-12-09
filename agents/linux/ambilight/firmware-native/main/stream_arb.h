#pragma once

// Realtime stream source arbitration (UDP 21324), pure logic so it can be host-tested.
//
// - No live stream: any sender starts one and becomes the owner.
// - Live stream: only the owner's frames are taken, except that the preferred source
//   (if set, != 0) always takes over from another owner.
// - The owner is released when its stream ends (timeout or an explicit end); the next
//   sender then starts a new stream with the usual rules.
// Addresses are IPv4 in network byte order (struct in_addr.s_addr); 0 = none.

#include <stdbool.h>
#include <stdint.h>

typedef enum {
    ARB_ACCEPT = 0,     // owner's frame, or a new stream
    ARB_PREEMPT,        // the preferred source takes over a live stream of another sender
    ARB_IGNORE,         // another sender while a stream is live
} arb_result_t;

static inline arb_result_t stream_arb_decide(bool live, uint32_t owner, uint32_t prefer, uint32_t src)
{
    if (!live || src == owner) {
        return ARB_ACCEPT;
    }
    if (prefer != 0 && src == prefer) {
        return ARB_PREEMPT;
    }
    return ARB_IGNORE;
}

// "a.b.c.d" -> network byte order; false on malformed input. "0.0.0.0" -> 0.
static inline bool stream_arb_parse_ip(const char *s, uint32_t *out)
{
    uint32_t v = 0;
    for (int i = 0; i < 4; ++i) {
        uint32_t o = 0;
        int d = 0;
        while (*s >= '0' && *s <= '9') {
            o = o * 10u + (uint32_t)(*s - '0');
            if (++d > 3 || o > 255u) return false;
            ++s;
        }
        if (d == 0) return false;
        v |= o << (8 * i);
        if (i < 3) {
            if (*s != '.') return false;
            ++s;
        }
    }
    if (*s != '\0') return false;
    *out = v;
    return true;
}
