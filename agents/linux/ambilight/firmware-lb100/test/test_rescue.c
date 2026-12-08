// Rescue state machine + a multi-boot simulation of the download area and the bootloader.
#include <string.h>
#include "check.h"
#include "rescue.h"

// Simulated device: what the app partition runs, what slot 0 arms, what slot 1 holds.
static uint32_t app;          // crc of the installed app
static uint32_t slot0_armed;  // crc of an armed image in slot 0 (0 = header erased)
static uint32_t slot1;        // crc of the golden image in slot 1
static rescue_state_t S;      // persisted state (as if written to the log)
enum { R_POWER = 0, R_REBOOT = 1, R_WDT = 2, R_CRASH = 8 };

// The bootloader: install an armed image, erase its header.
static void bootloader(void)
{
    if (slot0_armed) {
        app = slot0_armed;
        slot0_armed = 0;
    }
}

typedef struct {
    uint32_t bad_crc;     // an image with this crc never gets healthy (crashes at 5 s)
    int has_ip;
} world_t;

// One boot: returns the action; *ran_s = how long it ran (if it got to run).
static rescue_action_t boot(const world_t *w, int cut_at_s, uint8_t reason, int *ran_s)
{
    bootloader();
    rescue_action_t a = rescue_boot(&S, reason);
    *ran_s = 0;
    if (a == RESCUE_DO_RESCUE) {
        slot0_armed = slot1;                   // copy slot 1 -> slot 0, header last
        rescue_armed_golden(&S);
        return a;
    }
    bool bad = app == w->bad_crc;
    for (int up = 0; up <= 120; ++up) {
        *ran_s = up;
        if (cut_at_s >= 0 && up >= cut_at_s) return a;
        if (bad && a == RESCUE_NORMAL && up >= 5) return a;          // crash
        bool lamp_ok = a == RESCUE_NORMAL || a == RESCUE_SAFE;
        if (rescue_healthy_due(&S, up, lamp_ok, true, w->has_ip) && S.unhealthy) {
            if (rescue_healthy(&S)) {
                slot1 = app;                   // promote: slot 0 + hdrsave -> slot 1, verified
                rescue_promoted(&S, app, 300000);
            }
        }
    }
    return a;
}

static void update(uint32_t crc)
{
    slot0_armed = crc;
    rescue_staged(&S, crc);
}

int main(void)
{
    world_t w = {0, 1};
    int ran;
    rescue_defaults(&S);
    // 1. First install from OpenBeken: no record, unknown crc. Confirms after 30 s with IP;
    //    nothing to promote (crc unknown).
    app = 0xAAAA0001u;
    CHECK(boot(&w, -1, R_POWER, &ran) == RESCUE_NORMAL, "first boot normal");
    CHECK((S.flags & RS_CONFIRMED) && S.golden_crc == 0, "first install confirmed, no golden");
    CHECK(!rescue_can_rescue(&S), "first install: nothing to rescue to (no-IP trial keeps running, AP opens)");
    //    Sending the same image again through our /ota gives it a known crc: it becomes golden.
    update(0xAAAA0001u);
    CHECK(boot(&w, -1, R_REBOOT, &ran) == RESCUE_NORMAL && app == 0xAAAA0001u, "same image re-staged");
    CHECK((S.flags & RS_CONFIRMED) && S.golden_crc == 0xAAAA0001u && slot1 == 0xAAAA0001u, "first image golden");

    // 2. Update to v2 (healthy): trial, confirms, becomes golden.
    update(0xBBBB0002u);
    CHECK(boot(&w, -1, R_REBOOT, &ran) == RESCUE_NORMAL && app == 0xBBBB0002u, "v2 installed");
    CHECK((S.flags & RS_CONFIRMED) && S.golden_crc == 0xBBBB0002u && slot1 == 0xBBBB0002u, "v2 golden");

    // 3. Update to v3 which crashes at 5 s: second boot rescues to v2, which comes back confirmed.
    w.bad_crc = 0xCCCC0003u;
    update(0xCCCC0003u);
    CHECK(boot(&w, -1, R_REBOOT, &ran) == RESCUE_NORMAL && app == 0xCCCC0003u && ran == 5, "v3 trial crashes");
    CHECK(rescue_can_rescue(&S), "v3 trial: golden v2 to rescue to");
    CHECK(boot(&w, -1, R_CRASH, &ran) == RESCUE_DO_RESCUE, "second trial boot rescues");
    CHECK(boot(&w, -1, R_REBOOT, &ran) == RESCUE_NORMAL && app == 0xBBBB0002u, "golden v2 back");
    CHECK((S.flags & RS_CONFIRMED) && S.unhealthy == 0 && S.golden_crc == 0xBBBB0002u, "v2 confirmed again");

    // 4. Escape hatch: update to v4 (fine), power cut at 10 s, twice -> back to v2.
    update(0xDDDD0004u);
    boot(&w, 10, R_REBOOT, &ran);
    CHECK(app == 0xDDDD0004u && !(S.flags & RS_CONFIRMED), "v4 trial cut");
    CHECK(boot(&w, -1, R_POWER, &ran) == RESCUE_DO_RESCUE, "cut trial -> rescue");
    boot(&w, -1, R_REBOOT, &ran);
    CHECK(app == 0xBBBB0002u && (S.flags & RS_CONFIRMED), "escape hatch to golden");

    // 5. A trial without Wi-Fi never confirms (would lose the rescue) -> next boot rescues.
    w.has_ip = 0;
    update(0xEEEE0005u);
    boot(&w, -1, R_REBOOT, &ran);
    CHECK(!(S.flags & RS_CONFIRMED) && ran == 120, "no ip: no confirm");
    CHECK(boot(&w, -1, R_POWER, &ran) == RESCUE_DO_RESCUE, "no-ip trial rescued");
    boot(&w, -1, R_REBOOT, &ran);
    // A confirmed image does not need Wi-Fi to count as healthy (router down after a power cut).
    CHECK(app == 0xBBBB0002u && S.unhealthy == 0, "confirmed healthy without ip");
    w.has_ip = 1;

    // 6. A confirmed image that later crash-loops: safe mode after 3, rescue only if golden differs.
    w.bad_crc = 0xBBBB0002u;          // the golden one itself now fails (e.g. hardware fault)
    rescue_action_t a[8];
    for (int i = 0; i < 8; ++i) a[i] = boot(&w, -1, R_WDT, &ran);
    CHECK(a[0] == RESCUE_NORMAL && a[2] == RESCUE_NORMAL && a[3] == RESCUE_SAFE && a[7] == RESCUE_SAFE, "safe mode: %d %d %d %d",
          a[0], a[2], a[3], a[7]);
    CHECK(app == 0xBBBB0002u, "no rescue to the same image");
    // Safe mode stays reachable and healthy -> back to normal on the next boot.
    CHECK(S.unhealthy == 0, "safe mode boot counts as healthy (HTTP + OTA up)");

    // 7. Trial with no golden (first install never promoted): safe mode instead of rescue.
    rescue_defaults(&S);
    slot1 = 0;
    w.bad_crc = 0xF0F0F0F0u;
    app = 0xF0F0F0F0u;
    rescue_staged(&S, 0xF0F0F0F0u);
    boot(&w, -1, R_REBOOT, &ran);
    CHECK(boot(&w, -1, R_CRASH, &ran) == RESCUE_SAFE, "no golden -> safe");

    // 8. Record log: encode/decode, CRC, newest seq wins (also across wrap), torn record ignored.
    uint8_t log[8 * RESCUE_REC_LEN];
    memset(log, 0xFF, sizeof(log));
    rescue_state_t r, got;
    rescue_defaults(&r);
    r.run_crc = 0x11111111u;
    for (uint32_t i = 0; i < 5; ++i) {
        r.seq = 0xFFFFFFFEu + i;   // wraps after 2 records
        r.unhealthy = (uint8_t)i;
        rescue_encode(&r, log + i * RESCUE_REC_LEN);
    }
    uint32_t free_idx;
    CHECK(rescue_scan(log, 8, &got, &free_idx) && got.unhealthy == 4 && free_idx == 5, "newest across wrap: %u free %u",
          got.unhealthy, free_idx);
    log[4 * RESCUE_REC_LEN + 10] ^= 0x40;    // torn last record
    CHECK(rescue_scan(log, 8, &got, &free_idx) && got.unhealthy == 3 && free_idx == 5, "torn record skipped");
    memset(log, 0xFF, sizeof(log));
    CHECK(!rescue_scan(log, 8, &got, &free_idx) && free_idx == 0, "empty log");
    DONE();
}
