// Which datagrams may light the LEDs: our senders' frames, and nothing a bystander sends.
#include <stdio.h>
#include <string.h>
#include "stream_frame.h"
static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { printf("FAIL: " __VA_ARGS__); printf("\n"); fails++; } } while (0)

int main(void)
{
    static uint8_t p[300];

    // The frames the senders use: full DRGB and DRGB16, 1 or 2 seconds.
    memset(p, 0x40, sizeof(p));
    p[0] = 2; p[1] = 1;
    CHECK(stream_frame_ok(p, 122, 40), "drgb 1 s");
    p[0] = 0x20; p[1] = 2;
    CHECK(stream_frame_ok(p, 242, 40), "drgb16 2 s");

    // A frame must end by itself.
    p[1] = 0;   CHECK(!stream_frame_ok(p, 242, 40), "timeout 0");
    p[1] = 11;  CHECK(!stream_frame_ok(p, 242, 40), "timeout 11");
    p[1] = 255; CHECK(!stream_frame_ok(p, 242, 40), "timeout 255");

    // Partial and oversized frames, and protocols nobody here sends.
    p[1] = 2;
    CHECK(!stream_frame_ok(p, 241, 40), "short drgb16");
    CHECK(!stream_frame_ok(p, 243, 40), "long drgb16");
    p[0] = 2;
    CHECK(!stream_frame_ok(p, 57, 40), "partial drgb");
    p[0] = 1; CHECK(!stream_frame_ok(p, 122, 40), "warls");
    p[0] = 4; CHECK(!stream_frame_ok(p, 122, 40), "dnrgb");

    // Every possible head on the two datagram sizes the bystander sends.
    const int sizes[] = {57, 153};
    for (int s = 0; s < 2; ++s) {
        for (int head = 0; head < 65536; ++head) {
            p[0] = head & 255; p[1] = head >> 8; p[2] = 'G'; p[3] = 'S';
            p[4] = sizes[s] - 6; p[5] = 0;
            CHECK(!stream_frame_ok(p, sizes[s], 40), "bystander %d head %04x", sizes[s], head);
            if (fails > 5) return 1;
        }
    }
    // Even at one of our sizes its header is recognised.
    p[0] = 2; p[1] = 5; p[4] = 116; p[5] = 0;
    CHECK(!stream_frame_ok(p, 122, 40), "bystander header at frame size");

    printf("fails=%d\n", fails);
    return fails != 0;
}
