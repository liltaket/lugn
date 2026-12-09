#pragma once

// Flash map of this LB100 (2 MB, read from the device over OpenBeken's /api/flash on
// 2026-12-08; see README.md "Flash layout"). Absolute addresses.
//
//   0x000000-0x011000  Beken/Tuya bootloader (+ partition table at 0xF800)   NEVER written
//   0x011000-0x12A000  app (encrypted, CRC every 32 bytes)                    bootloader only
//   0x12A000-0x1D0000  "download": the bootloader installs an RBL found at 0x12A000 and
//                      erases its first sector afterwards
//     0x12A000-0x177000  slot 0: install window (what the bootloader reads)
//     0x177000-0x1C4000  slot 1: golden (last confirmed image of this firmware, full RBL)
//     0x1C4000-0x1C5000  event log (diagnostics only, evlog.h; never read by the boot logic)
//     0x1C5000-0x1C7000  boot record log, two sectors (A/B)
//     0x1C7000-0x1C8000  copy of slot 0's first sector (header) of the installed image
//     0x1C8000-0x1D0000  OpenBeken LittleFS                                   NEVER written
//   0x1D0000-0x200000  RF calibration / MAC TLV, Tuya KV, OpenBeken config     NEVER written
//
// Keeping OpenBeken's LittleFS and config untouched means a revert to OpenBeken (its RBL
// written into the download area) comes back configured, on the same Wi-Fi.

#include <stdbool.h>
#include <stdint.h>

#define FL_SECTOR        0x1000u
#define FL_DL_START      0x12A000u
#define FL_SLOT0         0x12A000u
#define FL_SLOT1         0x177000u
#define FL_SLOT_SIZE     0x4D000u    // 308 KB per image
#define FL_EVLOG         0x1C4000u
#define FL_LOG_A         0x1C5000u
#define FL_LOG_B         0x1C6000u
#define FL_HDRSAVE       0x1C7000u
#define FL_WRITABLE_END  0x1C8000u   // first byte this firmware may never write
#define FL_OBK_WINDOW    (FL_SLOT1 + FL_SLOT_SIZE - FL_SLOT0)   // 616 KB: a revert image may span both slots

// The only region this firmware ever erases or writes.
static inline bool fl_write_allowed(uint32_t addr, uint32_t len)
{
    return len > 0 && addr >= FL_DL_START && addr < FL_WRITABLE_END &&
           len <= FL_WRITABLE_END - addr;
}
