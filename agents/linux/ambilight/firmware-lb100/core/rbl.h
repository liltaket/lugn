#pragma once

// RBL images (RT-Thread OTA format) as the Beken/Tuya bootloader installs them (pure
// logic, host-tested). Header, 96 bytes, little-endian:
//   0  "RBL\0"   4 algo (u16: 0x0002 AES256 | 0x0100 gzip)   6 algo2   8 timestamp
//   12 name[16] ("app")   28 version[24]   52 sn[24]
//   76 crc32 of the package   80 hash of the raw image   84 raw size   88 package size
//   92 crc32 of header bytes 0..91
// Checked against OpenBeken 1.18.322 and the SDK's own output (README.md).

#include <stdbool.h>
#include <stdint.h>

#define RBL_HDR_LEN 96
#define RBL_ALGO_AES_GZIP 0x0102u

typedef struct {
    uint16_t algo;
    char name[17];
    char version[25];
    uint32_t pkg_crc;
    uint32_t raw_size;
    uint32_t pkg_size;
} rbl_hdr_t;

enum {
    RBL_OK = 0,
    RBL_BAD_MAGIC,
    RBL_BAD_HDR_CRC,
    RBL_BAD_ALGO,
    RBL_BAD_NAME,
    RBL_TOO_BIG,
    RBL_EMPTY,
};

uint32_t rbl_crc32(uint32_t crc, const uint8_t *p, uint32_t n);   // crc = 0 to start
// Validate a header for an install window of `window` bytes (header + package).
int rbl_parse(const uint8_t *h, uint32_t window, rbl_hdr_t *out);
