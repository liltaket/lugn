#pragma once

// Boot slot confirmation (pure logic, host-tested).
//
// Every boot, Boot-Once first points otadata at the stock slot. Once this boot has been
// healthy for `after_s` seconds (lamp task and HTTP server alive; Wi-Fi is deliberately
// not required, the router may come back later than the lamp after a power cut), the
// firmware points otadata back at itself ("confirmed"). A failed write is retried every
// CONFIRM_RETRY_S. Before the confirmation the old safety nets apply (dead-man, Wi-Fi-down
// revert); after it there are none: Wi-Fi retries forever.
//
// Consequences: a crash or power cut in the first `after_s` seconds boots stock next time
// (deliberate escape hatch); a reset after the confirmation boots this firmware again,
// which re-runs Boot-Once and confirms again after `after_s`.

#include <stdbool.h>
#include <stdint.h>

#define CONFIRM_AFTER_S_DEF  30
#define CONFIRM_RETRY_S      10

typedef struct {
    bool confirmed;          // otadata verified to point at the running slot
    bool reverted;           // /revert: go to stock, never confirm again this boot
    uint32_t attempts;       // confirm writes tried
    int32_t last_err;        // 0 = last attempt OK; esp_err_t, or -1 = write OK but not verified
    int32_t next_try_s;      // earliest uptime for the next attempt
} confirm_sm_t;

// Time for a confirm attempt? `healthy`: lamp task and HTTP server alive right now.
static inline bool confirm_sm_due(const confirm_sm_t *c, int32_t up_s, int32_t after_s, bool healthy)
{
    return !c->confirmed && !c->reverted && healthy && up_s >= after_s && up_s >= c->next_try_s;
}

// Record the result of esp_ota_set_boot_partition(running) and the read-back check.
static inline void confirm_sm_result(confirm_sm_t *c, int32_t up_s, int32_t err, bool verified)
{
    c->attempts++;
    if (err == 0 && verified) {
        c->confirmed = true;
        c->last_err = 0;
    } else {
        c->last_err = err != 0 ? err : -1;
        c->next_try_s = up_s + CONFIRM_RETRY_S;
    }
}

static inline void confirm_sm_revert(confirm_sm_t *c)
{
    c->reverted = true;
    c->confirmed = false;
}

// Unconfirmed safety nets (both restart = boot stock, because Boot-Once already pointed
// otadata there). Never once confirmed.
static inline bool confirm_sm_deadman_due(const confirm_sm_t *c, bool keepalive, int32_t up_s, int32_t deadman_s)
{
    return !c->confirmed && !keepalive && up_s >= deadman_s;
}

static inline bool confirm_sm_wifi_revert_due(const confirm_sm_t *c, int32_t down_s, int32_t revert_s)
{
    return !c->confirmed && down_s >= revert_s;
}
