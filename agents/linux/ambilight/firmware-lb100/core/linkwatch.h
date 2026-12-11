#pragma once

// Weak-link watchdog (pure logic, host-tested).
//
// 2026-12-11: after a 68 s Wi-Fi outage the lamp associated again with an RSSI of -62..-75
// dBm where it had held -38..-48 for days, and stayed there for ten hours. It still heard
// broadcasts and answered echoes (so the gateway and broadcast watchdogs stayed quiet), but
// UDP control and HTTP got through only now and then. A power cycle brought -47 back.
//
// The watchdog compares a smoothed RSSI with the best smoothed value of this boot. A drop
// of LW_DROP_DB or more for LW_RESTART_S makes the supervisor restart the station (the
// light is untouched; a new association rescans); if the link is still that weak LW_REBOOT_S
// after the drop began, and the lamp has been up LW_MIN_UP_S (no reboot loop on a lamp that
// really sits in a weak spot: the reference starts over with every boot), it reboots.
// RSSI 0 means "unknown" (no IP) and is ignored.

#include <stdbool.h>
#include <stdint.h>

#define LW_SAMPLE_WARMUP 24     // samples before a reference exists (2 min at RSSI_EVERY_S 5)
#define LW_DROP_DB 15           // weak: smoothed RSSI this far under the best of the boot
#define LW_RECOVER_DB 8         // back within this of the best: the weak period ends
#define LW_RESTART_S 180        // weak this long: restart the station
#define LW_REBOOT_S 480         // weak this long (from its start): reboot
#define LW_MIN_UP_S 3600        // never reboot in the first hour of a boot

typedef enum { LW_NONE = 0, LW_RESTART, LW_REBOOT } lw_action_t;

typedef struct {
    int32_t avg16;       // smoothed RSSI, 1/16 dB
    int32_t ref16;       // best smoothed RSSI since the warm-up
    uint32_t n;          // samples taken
    uint32_t weak_s;     // when the weak period began (0: not weak); caller's seconds, forced non-zero
    uint8_t stage;       // 0 nothing done, 1 station restarted, 2 reboot requested
} lw_t;

static inline void lw_init(lw_t *w)
{
    w->avg16 = 0;
    w->ref16 = 0;
    w->n = 0;
    w->weak_s = 0;
    w->stage = 0;
}

// dB the smoothed RSSI sits under the reference (0 when not under).
static inline int lw_drop_db(const lw_t *w)
{
    return w->ref16 > w->avg16 ? (int)((w->ref16 - w->avg16) / 16) : 0;
}

// Feed one RSSI sample (dBm, 0 = unknown) taken at now_s seconds (uptime). Returns what the
// supervisor should do now; LW_RESTART and LW_REBOOT are each returned once per weak period.
static inline lw_action_t lw_feed(lw_t *w, int rssi, uint32_t now_s)
{
    if (rssi >= 0) return LW_NONE;           // unknown, or nonsense
    int32_t v16 = rssi * 16;
    if (w->n == 0) w->avg16 = v16;
    else w->avg16 += (v16 - w->avg16) / 8;   // about 40 s at one sample per 5 s
    if (w->n < 0xFFFFFFFFu) w->n++;
    if (w->n < LW_SAMPLE_WARMUP) return LW_NONE;
    if (w->avg16 > w->ref16 || w->ref16 == 0) w->ref16 = w->avg16;

    int drop = lw_drop_db(w);
    if (drop < LW_RECOVER_DB) {
        w->weak_s = 0;
        w->stage = 0;
        return LW_NONE;
    }
    if (drop < LW_DROP_DB && !w->weak_s) return LW_NONE;   // between the limits: not weak yet
    if (!w->weak_s) w->weak_s = now_s ? now_s : 1u;
    uint32_t weak_for = now_s - w->weak_s;
    if (w->stage == 0 && weak_for >= LW_RESTART_S) {
        w->stage = 1;
        return LW_RESTART;
    }
    if (w->stage == 1 && weak_for >= LW_REBOOT_S && now_s >= LW_MIN_UP_S) {
        w->stage = 2;
        return LW_REBOOT;
    }
    return LW_NONE;
}
