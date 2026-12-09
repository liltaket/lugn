#pragma once

// LB100 wire protocol (pure logic, host-tested). See PROTOCOL.md.
//
// Control: UDP 21326, little-endian, header ['C', 1, cmd, seq]; seq != 0 (or STATUS) gets a
// status reply that doubles as the ack. A different magic and port than lamp15 ('L' on
// 21325), so neither Lugn's lamp15 discovery nor this lamp's can mistake one for the other.
// Realtime: UDP 21324 (WLED's port), whole single-zone frames only, timeout 1..10 s.

#include <stdbool.h>
#include <stdint.h>
#include "lamp.h"

#define LB_CTRL_PORT    21326
#define LB_STREAM_PORT  21324
#define LB_MAGIC        0x43     // 'C'
#define LB_VERSION      1

enum {
    LB_CMD_WHITE = 0x01,
    LB_CMD_COLOR = 0x02,
    LB_CMD_OFF = 0x03,
    LB_CMD_STATUS = 0x04,
    LB_CMD_RAW = 0x05,
    LB_CMD_EFFECT = 0x06,
    LB_CMD_FADE_CFG = 0x07,
    LB_CMD_STATUS_REPLY = 0x84,
};

enum { LB_RES_OK = 0, LB_RES_BAD_LEN = 1, LB_RES_BAD_CMD = 2, LB_RES_BAD_VERSION = 3, LB_RES_BAD_VALUE = 4 };

#define LB_STATUS_LEN 58      // 52 + the station MAC (bytes 52..57, since 0.1.25)
#define LB_ANNOUNCE_PORT 21327 // unsolicited status broadcasts (seq 0): Lugn finds the lamp by MAC

// Stream protocols: [proto, timeout_s, payload]
#define LB_PROTO_DRGB    2       // R, G, B 8-bit (gamma 2.2)           5 bytes
#define LB_PROTO_DRGB16  0x20    // R, G, B 16-bit linear                8 bytes
#define LB_PROTO_RGBCW16 0x21    // R, G, B, CW, WW 16-bit linear       12 bytes
// DRGB and DRGB16 also come with exactly LB_STREAM_LEDS LEDs (an LED-strip client such as
// lugn-ambilight --target wled): the lamp shows their mean in linear light. Any other
// size is refused, so stray datagrams on the port still cannot light it.
#ifndef LB_STREAM_LEDS
#define LB_STREAM_LEDS 40
#endif
#define LB_STREAM_MAX_LEN (2 + 6 * LB_STREAM_LEDS > 12 ? 2 + 6 * LB_STREAM_LEDS : 12)

// Parse a control datagram. Returns LB_RES_*; *is_status set for STATUS (no lamp command).
uint8_t lb_parse_ctrl(const uint8_t *p, int n, lamp_cmd_t *c, bool *is_status);

// Everything the status reply carries besides the lamp itself.
typedef struct {
    uint32_t uptime_s;
    uint32_t boot_id;        // random per boot: a change means the lamp restarted
    int8_t rssi;
    uint8_t reset_reason;    // platform start type (power-on, watchdog, crash ...)
    uint8_t confirmed;
    uint8_t safe_mode;
    uint8_t golden;          // a rescue image is staged
    uint8_t stream_fps;
    uint8_t default_curve;
    uint32_t period_cnt;
    uint8_t fw[3];           // major, minor, patch
    uint8_t mac[6];          // station MAC: the lamp's identity (its address may change)
} lb_sys_t;

int lb_build_status(uint8_t *o, uint8_t seq, uint8_t result, const lamp_status_t *st, const lb_sys_t *sys);

// A realtime datagram is a frame only if everything about it is right.
bool lb_stream_frame_ok(const uint8_t *p, int n);
// LEDs in a validated DRGB/DRGB16 frame of n bytes (1 or LB_STREAM_LEDS; RGBCW16: 1).
int lb_stream_frame_leds(const uint8_t *p, int n);
