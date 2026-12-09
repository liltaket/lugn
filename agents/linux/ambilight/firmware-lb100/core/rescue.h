#pragma once

// Boot safety without an A/B bootloader (pure logic, host-tested).
//
// The Beken/Tuya bootloader has ONE app partition. At boot it installs an RBL found at the
// start of the download area (its header intact) over the app and erases the header
// sector; nothing keeps the previous app. lamp15's Boot-Once (point otadata at the other
// slot first, confirm after 30 s) is therefore rebuilt one level up:
//
//   slot 0  install window. An update is written here body first, header LAST (only a
//           complete, CRC-checked image is ever armed). Its header sector is also kept in
//           FL_HDRSAVE, because the bootloader erases it from slot 0.
//   slot 1  golden: the last image of this firmware that confirmed itself.
//
// Per boot (first thing in user_main, before Wi-Fi):
//   - A trial image (installed, not yet confirmed) that boots a SECOND time without having
//     confirmed failed: crash, hang (watchdog), or the power was cut on purpose within
//     the trial window (escape hatch, as lamp15). With a golden image different from the
//     running one: RESCUE = copy slot 1 -> slot 0 (header last), reboot, the bootloader
//     installs it. Without one: SAFE mode.
//   - A confirmed image that fails SAFE_AFTER boots in a row without reaching "healthy"
//     starts in SAFE mode (Wi-Fi, HTTP, OTA only; no lamp tasks); after RESCUE_AFTER it is
//     rescued like a trial (if the golden image differs).
// Confirmation: a trial image confirms after CONFIRM_S healthy seconds WITH an IP address
// (a build that cannot reach the network must not confirm); a confirmed image counts as
// healthy after CONFIRM_S seconds of lamp task + HTTP, Wi-Fi not required (after a power
// cut the router may come back later than the lamp). On confirming, the running image
// becomes golden: slot 0 + FL_HDRSAVE are copied to slot 1 and CRC-checked (PROMOTE).
//
// The state is a 32-byte snapshot appended to a log (two flash sectors, newest valid
// sequence number wins; CRC per record), so a torn write leaves the previous state.

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#define RESCUE_CONFIRM_S   30
#define RESCUE_SAFE_AFTER  3      // consecutive unhealthy boots of a confirmed image -> safe mode
#define RESCUE_RESCUE_AFTER 6     // ... -> rescue to golden
#define RESCUE_REC_LEN     32
#define RESCUE_MAGIC       0x5242424Cu   // "LBBR"

#define RS_CONFIRMED  0x01        // the running image confirmed itself (or is golden)
#define RS_PENDING_OK 0x02        // the pending image is already confirmed (a rescue to golden)

typedef struct {
    uint32_t seq;            // record sequence number (newest wins)
    uint32_t run_crc;        // package CRC of the running image (0 = unknown: first install)
    uint32_t golden_crc;     // package CRC of the golden image in slot 1 (0 = none)
    uint32_t golden_size;    // header + package bytes in slot 1
    uint32_t pending_crc;    // image armed in slot 0, installed at the next boot (0 = none)
    uint8_t flags;           // RS_*
    uint8_t unhealthy;       // boots in a row that did not reach healthy (incl. the current one)
    uint8_t trial_boots;     // boots of the running image while unconfirmed
    uint8_t last_reset;      // platform start type of the last boot
} rescue_state_t;

typedef enum {
    RESCUE_NORMAL = 0,
    RESCUE_SAFE,             // start without lamp tasks: Wi-Fi + HTTP + OTA only
    RESCUE_DO_RESCUE,        // arm golden in slot 0 and reboot
} rescue_action_t;

static inline void rescue_defaults(rescue_state_t *s)
{
    memset(s, 0, sizeof(*s));
}

// Is there a different, confirmed image to go back to? (else a failing trial goes to safe mode)
static inline bool rescue_can_rescue(const rescue_state_t *s)
{
    return s->golden_crc != 0 && s->golden_crc != s->run_crc;
}

// A boot. Mutates the state (to be persisted at once) and returns what to do.
static inline rescue_action_t rescue_boot(rescue_state_t *s, uint8_t reset_reason)
{
    s->last_reset = reset_reason;
    if (s->pending_crc != 0) {
        // The bootloader has installed the armed image (or still holds the old one if the
        // header was never complete; the CRC check at confirm tells, see rescue_promote_ok).
        s->run_crc = s->pending_crc;
        s->pending_crc = 0;
        s->flags = (uint8_t)((s->flags & ~RS_CONFIRMED) | ((s->flags & RS_PENDING_OK) ? RS_CONFIRMED : 0));
        s->flags &= (uint8_t)~RS_PENDING_OK;
        s->trial_boots = 0;
        s->unhealthy = 0;
    }
    bool golden_differs = rescue_can_rescue(s);
    if (!(s->flags & RS_CONFIRMED)) {
        if (s->trial_boots < 255) s->trial_boots++;
        if (s->unhealthy < 255) s->unhealthy++;
        if (s->trial_boots >= 2) {
            return golden_differs ? RESCUE_DO_RESCUE : RESCUE_SAFE;
        }
        return RESCUE_NORMAL;
    }
    if (s->unhealthy < 255) s->unhealthy++;
    if (s->unhealthy > RESCUE_RESCUE_AFTER && golden_differs) return RESCUE_DO_RESCUE;
    if (s->unhealthy > RESCUE_SAFE_AFTER) return RESCUE_SAFE;
    return RESCUE_NORMAL;
}

// May this boot be called healthy now? (trial images also need an IP address)
static inline bool rescue_healthy_due(const rescue_state_t *s, int32_t up_s, bool lamp_ok, bool http_ok,
                                      bool has_ip)
{
    if (up_s < RESCUE_CONFIRM_S || !lamp_ok || !http_ok) return false;
    return (s->flags & RS_CONFIRMED) ? true : has_ip;
}

// Healthy: confirm. Returns true if the running image should now be promoted to golden.
static inline bool rescue_healthy(rescue_state_t *s)
{
    s->unhealthy = 0;
    s->trial_boots = 0;
    s->flags |= RS_CONFIRMED;
    return s->run_crc != 0 && s->run_crc != s->golden_crc;
}

// Promotion copied and verified slot 1 (crc of the copy == run_crc).
static inline void rescue_promoted(rescue_state_t *s, uint32_t crc, uint32_t size)
{
    s->golden_crc = crc;
    s->golden_size = size;
}

// slot 1 was overwritten (e.g. by a revert image that spans both slots).
static inline void rescue_golden_lost(rescue_state_t *s)
{
    s->golden_crc = 0;
    s->golden_size = 0;
}

// An update was armed in slot 0 (complete and CRC-checked); reboot follows.
static inline void rescue_staged(rescue_state_t *s, uint32_t crc)
{
    s->pending_crc = crc;
    s->flags &= (uint8_t)~RS_PENDING_OK;
}

// The golden image was armed in slot 0 (rescue); it was confirmed before.
static inline void rescue_armed_golden(rescue_state_t *s)
{
    s->pending_crc = s->golden_crc;
    s->flags |= RS_PENDING_OK;
}

// ---- record encoding --------------------------------------------------------------------

static inline uint32_t rescue_crc32(const uint8_t *p, uint32_t n)
{
    uint32_t crc = 0xFFFFFFFFu;
    while (n--) {
        crc ^= *p++;
        for (int k = 0; k < 8; ++k) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
    }
    return ~crc;
}

static inline void rescue_w32(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24);
}

static inline uint32_t rescue_r32(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static inline void rescue_encode(const rescue_state_t *s, uint8_t r[RESCUE_REC_LEN])
{
    rescue_w32(r + 0, RESCUE_MAGIC);
    rescue_w32(r + 4, s->seq);
    rescue_w32(r + 8, s->run_crc);
    rescue_w32(r + 12, s->golden_crc);
    rescue_w32(r + 16, s->golden_size);
    rescue_w32(r + 20, s->pending_crc);
    r[24] = s->flags;
    r[25] = s->unhealthy;
    r[26] = s->trial_boots;
    r[27] = s->last_reset;
    rescue_w32(r + 28, rescue_crc32(r, 28));
}

static inline bool rescue_decode(const uint8_t r[RESCUE_REC_LEN], rescue_state_t *s)
{
    if (rescue_r32(r) != RESCUE_MAGIC || rescue_r32(r + 28) != rescue_crc32(r, 28)) return false;
    s->seq = rescue_r32(r + 4);
    s->run_crc = rescue_r32(r + 8);
    s->golden_crc = rescue_r32(r + 12);
    s->golden_size = rescue_r32(r + 16);
    s->pending_crc = rescue_r32(r + 20);
    s->flags = r[24];
    s->unhealthy = r[25];
    s->trial_boots = r[26];
    s->last_reset = r[27];
    return true;
}

// Newest valid record of a log region (n records of RESCUE_REC_LEN). *free_idx = the slot
// after the last written one (n = region full).
static inline bool rescue_scan(const uint8_t *log, uint32_t n, rescue_state_t *best, uint32_t *free_idx)
{
    bool found = false;
    uint32_t next = 0;
    for (uint32_t i = 0; i < n; ++i) {
        const uint8_t *r = log + i * RESCUE_REC_LEN;
        bool blank = true;
        for (uint32_t k = 0; k < RESCUE_REC_LEN; ++k) {
            if (r[k] != 0xFF) { blank = false; break; }
        }
        if (blank) continue;
        next = i + 1;
        rescue_state_t s;
        if (rescue_decode(r, &s) && (!found || (int32_t)(s.seq - best->seq) > 0)) {
            *best = s;
            found = true;
        }
    }
    *free_idx = next;
    return found;
}
