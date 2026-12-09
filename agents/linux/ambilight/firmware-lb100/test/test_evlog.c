// Event log records (core/evlog.h): round trip, CRC, the append position, and that the
// event sector stays inside the writable area and clear of both slots and the boot log.
#include <string.h>

#include "check.h"
#include "evlog.h"
#include "flash_map.h"

int main(void)
{
    ev_rec_t e = {0}, got;
    e.boot = 0xA1B2C3D4u;
    e.up_s = 86400u * 3 + 7;
    e.cause = EV_GW_DEAD;
    e.reset = 1;
    e.rssi = -67;
    e.sta = 8;
    e.heap = ev_sat16(98744u / 4);
    e.heap_min = ev_sat16(94032u / 4);
    e.gw_ago = 0xFFFF;
    e.rx_ago = 121;
    e.disc = 255;
    e.kicks = 3;
    e.arg = 300;
    uint8_t r[EV_REC_LEN];
    ev_encode(&e, r);
    CHECK(ev_decode(r, &got) && memcmp(&e, &got, sizeof(e)) == 0, "round trip");
    CHECK(got.rssi == -67, "negative rssi survives: %d", got.rssi);
    CHECK(ev_sat16(70000u) == 0xFFFF && ev_sat16(5u) == 5, "saturation");

    r[17] ^= 0x01;
    CHECK(!ev_decode(r, &got), "a flipped bit fails the CRC");
    uint8_t blank[EV_REC_LEN];
    memset(blank, 0xFF, sizeof(blank));
    CHECK(!ev_decode(blank, &got), "blank is not a record");

    // A boot record (rescue.h) is never taken for an event and vice versa.
    rescue_state_t s;
    rescue_defaults(&s);
    uint8_t rr[RESCUE_REC_LEN];
    rescue_encode(&s, rr);
    CHECK(!ev_decode(rr, &got) && !rescue_decode(r, &s), "distinct magics");

    // Append position: after the last written record, garbage included; full = n.
    uint8_t log[6 * EV_REC_LEN];
    memset(log, 0xFF, sizeof(log));
    CHECK(ev_next_free(log, 6) == 0, "empty");
    ev_encode(&e, log);
    ev_encode(&e, log + EV_REC_LEN);
    CHECK(ev_next_free(log, 6) == 2, "two records");
    log[3 * EV_REC_LEN + 31] = 0x00;    // a torn write further on
    CHECK(ev_next_free(log, 6) == 4, "garbage is never overwritten");
    memset(log, 0, sizeof(log));
    CHECK(ev_next_free(log, 6) == 6, "full");

    // The sector: writable, outside both image slots (and so outside a revert image's
    // window), the boot log and the saved header.
    CHECK(fl_write_allowed(FL_EVLOG, FL_SECTOR), "writable");
    CHECK(FL_EVLOG >= FL_SLOT0 + FL_OBK_WINDOW && FL_EVLOG >= FL_SLOT1 + FL_SLOT_SIZE, "after slot 1");
    CHECK(FL_EVLOG + FL_SECTOR <= FL_LOG_A, "before the boot log");
    DONE();
}
