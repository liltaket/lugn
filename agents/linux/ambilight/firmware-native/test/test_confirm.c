// Confirm state machine + a multi-boot simulation of otadata (OURS / STOCK).
#include <stdio.h>
#include <string.h>
#include "confirm_sm.h"
static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { printf("FAIL: " __VA_ARGS__); printf("\n"); fails++; } } while (0)
enum { STOCK, OURS };
static int otadata;           // what the bootloader will boot next
static int fail_writes;       // number of confirm writes that fail

typedef struct {
    int crash_at;             // uptime s of a crash/stall restart/power cut (-1 = none)
    int healthy_from;         // uptime s from which lamp task + HTTP are healthy (-1 = never)
    int wifi_from;            // uptime s Wi-Fi gets an IP (-1 = never)
    int reboot_at;            // POST /reboot (-1)
    int revert_at;            // POST /revert (-1)
    int confirm_at;           // POST /confirm (-1)
    int run_s;                // simulated duration if nothing restarts
} boot_t;

// Returns what ended the boot; *conf = confirmed state at the end.
static const char *run_boot(const boot_t *b, bool *conf, int *attempts)
{
    confirm_sm_t c; memset(&c, 0, sizeof c);
    otadata = STOCK;                                    // Boot-Once, first statement
    for (int t4 = 0; t4 <= b->run_s * 4; ++t4) {        // 250 ms supervisor ticks
        int up = t4 / 4;
        bool healthy = b->healthy_from >= 0 && up >= b->healthy_from;
        bool wifi = b->wifi_from >= 0 && up >= b->wifi_from;
        if (b->confirm_at >= 0 && up == b->confirm_at && t4 % 4 == 0 && !c.confirmed && !c.reverted) {
            int err = fail_writes > 0 ? (fail_writes--, 0x101) : 0; if (!err) otadata = OURS;
            confirm_sm_result(&c, up, err, !err);
        }
        if (b->revert_at >= 0 && up == b->revert_at) { confirm_sm_revert(&c); otadata = STOCK; *conf = c.confirmed; *attempts = (int)c.attempts; return "revert"; }
        if (confirm_sm_due(&c, up, CONFIRM_AFTER_S_DEF, healthy)) {
            int err = fail_writes > 0 ? (fail_writes--, 0x101) : 0; if (!err) otadata = OURS;
            confirm_sm_result(&c, up, err, !err);
        }
        if (!wifi && confirm_sm_wifi_revert_due(&c, up - 0, 180)) { *conf = c.confirmed; *attempts = (int)c.attempts; return "wifi-revert"; }
        if (confirm_sm_deadman_due(&c, false, up, 600)) { *conf = c.confirmed; *attempts = (int)c.attempts; return "deadman"; }
        if (b->crash_at >= 0 && up >= b->crash_at) { *conf = c.confirmed; *attempts = (int)c.attempts; return "crash"; }
        if (b->reboot_at >= 0 && up >= b->reboot_at) { *conf = c.confirmed; *attempts = (int)c.attempts; return "reboot"; }
    }
    *conf = c.confirmed; *attempts = (int)c.attempts; return "running";
}

int main(void)
{
    bool conf; int att; const char *why;
    boot_t healthy = {-1, 1, 5, -1, -1, -1, 3600};
    // 1. Healthy boot, Wi-Fi up: confirms at 30 s, keeps running an hour.
    why = run_boot(&healthy, &conf, &att);
    CHECK(conf && otadata == OURS && !strcmp(why, "running") && att == 1, "healthy: %s conf %d ota %d att %d", why, conf, otadata, att);
    // 2. Healthy but Wi-Fi never comes (router down after a power cut): still confirms, no revert.
    boot_t nowifi = {-1, 1, -1, -1, -1, -1, 3600};
    why = run_boot(&nowifi, &conf, &att);
    CHECK(conf && otadata == OURS && !strcmp(why, "running"), "no wifi: %s", why);
    // 3. Power cut / crash at 20 s (escape hatch): next boot is stock.
    boot_t early = {20, 1, 5, -1, -1, -1, 3600};
    why = run_boot(&early, &conf, &att);
    CHECK(!conf && otadata == STOCK && !strcmp(why, "crash"), "early crash: %s ota %d", why, otadata);
    // 4. Crash/stall restart after confirm (e.g. at 5 min): next boot is ours, which confirms again.
    boot_t late = {300, 1, 5, -1, -1, -1, 3600};
    why = run_boot(&late, &conf, &att);
    CHECK(otadata == OURS && !strcmp(why, "crash"), "late crash -> ours");
    why = run_boot(&healthy, &conf, &att);
    CHECK(conf && otadata == OURS, "after late crash reconfirms");
    // 5. Two boots each crashing within 30 s: stock (first one already does).
    run_boot(&late, &conf, &att); run_boot(&early, &conf, &att);
    CHECK(otadata == STOCK, "crash loop ends in stock");
    // 6. Never healthy (lamp task stuck, HTTP down): no confirm; Wi-Fi up -> dead-man at 600 s -> stock.
    boot_t sick = {-1, -1, 5, -1, -1, -1, 3600};
    why = run_boot(&sick, &conf, &att);
    CHECK(!conf && otadata == STOCK && !strcmp(why, "deadman") && att == 0, "sick: %s", why);
    // 7. Never healthy and no Wi-Fi: Wi-Fi revert at 180 s -> stock.
    boot_t sick2 = {-1, -1, -1, -1, -1, -1, 3600};
    why = run_boot(&sick2, &conf, &att);
    CHECK(!conf && otadata == STOCK && !strcmp(why, "wifi-revert"), "sick no wifi: %s", why);
    // 8. Health arrives late (60 s): confirms then.
    boot_t slow = {-1, 60, 5, -1, -1, -1, 3600};
    why = run_boot(&slow, &conf, &att);
    CHECK(conf && otadata == OURS, "slow health");
    // 9. Confirm write fails 3 times: retries every 10 s, then confirms (attempts 4).
    fail_writes = 3;
    why = run_boot(&healthy, &conf, &att);
    CHECK(conf && otadata == OURS && att == 4, "failing writes: conf %d att %d", conf, att);
    // 10. Write fails for ever: never confirmed, no dead-man? (it is unconfirmed -> dead-man returns to stock at 600 s)
    fail_writes = 1000;
    why = run_boot(&healthy, &conf, &att);
    CHECK(!conf && otadata == STOCK && !strcmp(why, "deadman") && att > 50, "write never works: %s att %d", why, att);
    fail_writes = 0;
    // 11. POST /reboot after confirm: ours again; before confirm (10 s): stock.
    boot_t rb = {-1, 1, 5, 120, -1, -1, 3600};
    why = run_boot(&rb, &conf, &att); CHECK(otadata == OURS && !strcmp(why, "reboot"), "reboot after confirm");
    boot_t rb0 = {-1, 1, 5, 10, -1, -1, 3600};
    why = run_boot(&rb0, &conf, &att); CHECK(otadata == STOCK, "reboot before confirm -> stock");
    // 12. POST /revert after confirm: stock, and no confirm sneaks in.
    boot_t rv = {-1, 1, 5, -1, 100, -1, 3600};
    why = run_boot(&rv, &conf, &att); CHECK(otadata == STOCK && !conf && !strcmp(why, "revert"), "revert");
    // 13. POST /confirm at 5 s: confirmed at once; the automatic one does not write again.
    boot_t pc = {-1, 1, 5, -1, -1, 5, 3600};
    why = run_boot(&pc, &conf, &att); CHECK(conf && otadata == OURS && att == 1, "manual confirm att %d", att);
    printf("fails=%d\n", fails);
    return fails != 0;
}
