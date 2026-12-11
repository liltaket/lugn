#pragma once

// Event log (pure logic, host-tested): why the lamp rebooted or lost the network, kept in
// flash so it survives the reboot it explains. Diagnostics only: nothing at boot reads it,
// so a torn or garbage log can never change what the boot safety (rescue.h) decides.
//
// 32-byte records with a CRC, appended to the spare sector FL_EVLOG (flash_map.h). When the
// sector is full it is erased and the log starts over. One record per boot, one before
// every reboot this firmware decides on, and one per network recovery, so a full sector
// holds at least the last 40 or so boots.

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#include "rescue.h"   // rescue_crc32, rescue_w32, rescue_r32

#define EV_REC_LEN 32
#define EV_MAGIC   0x5645424Cu   // "LBEV"

enum {
    EV_BOOT = 1,       // a boot; arg = boot record flags (RS_*)
    EV_OTA_ARMED,      // an update was armed: reboot into it
    EV_OTA_FAIL,       // an upload broke off ("receive failed"): reboot; arg = KB received
    EV_HTTP_REBOOT,    // POST /reboot
    EV_TRIAL_NO_IP,    // a trial image without an IP for TRIAL_NO_IP_S: reboot (rescue follows)
    EV_NO_IP,          // no IP for NET_REBOOT_S: reboot
    EV_GW_DEAD,        // gateway silent for GW_DEAD_S: reboot
    EV_RX_DEAD,        // nothing received for RX_DEAD_S: reboot
    EV_HEAP_LOW,       // free heap under HEAP_LOW for HEAP_LOW_S: reboot
    EV_GW_KICK,        // gateway silent for GW_KICK_S: station restarted (no reboot)
    EV_GW_BACK,        // gateway answers again; arg = seconds it was silent
    EV_IP_BACK,        // the station has an IP again; arg = seconds without one
    EV_TH_DERATE,      // over-temperature guard capped the light; arg = chip degC * 10
    EV_TH_CUT,         // over-temperature guard turned every channel off; arg = chip degC * 10
    EV_TH_CLEAR,       // the chip cooled down, light back to normal; arg = chip degC * 10
    EV_BC_DEAF,        // no broadcast/multicast frame for BC_DEAF_S while unicast works: station
                       // restarted (no reboot); arg = seconds without one
    EV_PN_FIX,         // a group key's replay counter held an implausible value and was put back
                       // (at most one entry per 10 min, /info counts all); arg = its bits 32-47
    EV_LINK_WEAK,      // RSSI LW_DROP_DB or more under this boot's best for LW_RESTART_S: station
                       // restarted (no reboot); arg = dB under the best
    EV_LINK_DEAD,      // still that weak LW_REBOOT_S after it began: reboot; arg = dB under the best
};

typedef struct {
    uint32_t boot;      // boot sequence number (the boot record's seq at this boot)
    uint32_t up_s;      // uptime when written
    uint8_t cause;      // EV_*
    uint8_t reset;      // platform reset reason of this boot (0 power-on, 1 reboot, 2 watchdog, ...)
    int8_t rssi;        // last RSSI, dBm (0 = unknown)
    uint8_t sta;        // last Wi-Fi status event (SDK rw_evt_type)
    uint16_t heap;      // free heap, bytes / 4
    uint16_t heap_min;  // minimum free heap since boot, bytes / 4
    uint16_t gw_ago;    // seconds since the gateway last answered (0xFFFF: never this boot)
    uint16_t rx_ago;    // seconds since lwIP last counted a received packet
    uint8_t disc;       // Wi-Fi disconnects + beacon losses this boot (saturating)
    uint8_t kicks;      // station restarts this boot (saturating)
    uint16_t arg;       // cause-specific
} ev_rec_t;

static inline uint16_t ev_sat16(uint32_t v) { return v > 0xFFFFu ? 0xFFFFu : (uint16_t)v; }

static inline void ev_encode(const ev_rec_t *e, uint8_t r[EV_REC_LEN])
{
    rescue_w32(r + 0, EV_MAGIC);
    rescue_w32(r + 4, e->boot);
    rescue_w32(r + 8, e->up_s);
    r[12] = e->cause;
    r[13] = e->reset;
    r[14] = (uint8_t)e->rssi;
    r[15] = e->sta;
    r[16] = (uint8_t)e->heap; r[17] = (uint8_t)(e->heap >> 8);
    r[18] = (uint8_t)e->heap_min; r[19] = (uint8_t)(e->heap_min >> 8);
    r[20] = (uint8_t)e->gw_ago; r[21] = (uint8_t)(e->gw_ago >> 8);
    r[22] = (uint8_t)e->rx_ago; r[23] = (uint8_t)(e->rx_ago >> 8);
    r[24] = e->disc;
    r[25] = e->kicks;
    r[26] = (uint8_t)e->arg; r[27] = (uint8_t)(e->arg >> 8);
    rescue_w32(r + 28, rescue_crc32(r, 28));
}

static inline bool ev_decode(const uint8_t r[EV_REC_LEN], ev_rec_t *e)
{
    if (rescue_r32(r) != EV_MAGIC || rescue_r32(r + 28) != rescue_crc32(r, 28)) return false;
    e->boot = rescue_r32(r + 4);
    e->up_s = rescue_r32(r + 8);
    e->cause = r[12];
    e->reset = r[13];
    e->rssi = (int8_t)r[14];
    e->sta = r[15];
    e->heap = (uint16_t)(r[16] | r[17] << 8);
    e->heap_min = (uint16_t)(r[18] | r[19] << 8);
    e->gw_ago = (uint16_t)(r[20] | r[21] << 8);
    e->rx_ago = (uint16_t)(r[22] | r[23] << 8);
    e->disc = r[24];
    e->kicks = r[25];
    e->arg = (uint16_t)(r[26] | r[27] << 8);
    return true;
}

// Index of the first slot after the last non-blank record of a region of n records
// (n = full: erase and start over). Garbage counts as written, so it is never overwritten.
static inline uint32_t ev_next_free(const uint8_t *log, uint32_t n)
{
    uint32_t next = 0;
    for (uint32_t i = 0; i < n; ++i) {
        const uint8_t *r = log + i * EV_REC_LEN;
        for (uint32_t k = 0; k < EV_REC_LEN; ++k) {
            if (r[k] != 0xFF) { next = i + 1; break; }
        }
    }
    return next;
}
