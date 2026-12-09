// Host end-to-end check of the realtime path: receives on UDP 21324 like the lamp, runs the
// firmware's own frame filter and lamp engine (core/), and prints what the PWM would get.
// Run the real ambilight client against 127.0.0.1 with a test pattern, e.g.
//   cc -std=c99 -O1 -Icore -I../firmware-native/main test/host_stream_sink.c core/*.c -lm -o /tmp/sink
//   /tmp/sink 5 &  lugn-ambilight --ip 127.0.0.1 --target wled --proto drgb16 --source pattern:red --secs 3
#define _POSIX_C_SOURCE 200809L
#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include "lamp.h"
#include "proto.h"

static int64_t now_us(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000000 + t.tv_nsec / 1000;
}

int main(int argc, char **argv)
{
    int secs = argc > 1 ? atoi(argv[1]) : 5;
    color_cal_t cal;
    color_cal_defaults(&cal);
    cal.period_cnt = 13000;
    quant_cfg_t q;
    quant_cfg_defaults(&q);
    lamp_cfg_t c;
    lamp_cfg_defaults(&c);
    static lamp_t L;
    lamp_init(&L, &cal, &q, &c);

    int s = socket(AF_INET, SOCK_DGRAM, 0);
    struct sockaddr_in a;
    memset(&a, 0, sizeof(a));
    a.sin_family = AF_INET;
    a.sin_port = htons(21324);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(s, (struct sockaddr *)&a, sizeof(a)) != 0) { perror("bind"); return 1; }
    struct timeval tv = {0, 4000};
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));

    static uint8_t p[LB_STREAM_MAX_LEN + 1];
    int64_t t0 = now_us(), last_print = 0;
    unsigned frames = 0, refused = 0, sizes[2] = {0, 0};
    uint32_t duty[CH_N];
    while (now_us() - t0 < (int64_t)secs * 1000000) {
        struct sockaddr_in from;
        socklen_t fl = sizeof(from);
        ssize_t n = recvfrom(s, p, sizeof(p), 0, (struct sockaddr *)&from, &fl);
        if (n > 0) {
            if (!lb_stream_frame_ok(p, (int)n)) {
                refused++;
            } else {
                int leds = lb_stream_frame_leds(p, (int)n);
                sizes[leds > 1]++;
                if (lamp_stream_frame(&L, from.sin_addr.s_addr, p[0], p[1], p + 2, leds, now_us())) frames++;
            }
        }
        lamp_tick(&L, now_us(), duty);
        if (now_us() - last_print > 500000) {
            last_print = now_us();
            printf("t=%.1fs frames=%u (1-LED %u, strip %u) refused=%u target RGB %.3f %.3f %.3f duty R%u G%u B%u CW%u WW%u\n",
                   (double)(last_print - t0) / 1e6, frames, sizes[0], sizes[1], refused, (double)L.stream_tgt[0],
                   (double)L.stream_tgt[1], (double)L.stream_tgt[2], duty[0], duty[1], duty[2], duty[3], duty[4]);
            fflush(stdout);
        }
    }
    printf("done: frames=%u refused=%u\n", frames, refused);
    return frames > 0 ? 0 : 1;
}
