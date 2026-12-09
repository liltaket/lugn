#include "rbl.h"

#include <string.h>

static uint32_t rd32(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

// Bitwise CRC-32 (IEEE, as zlib): no table, the firmware checks ~300 KB once per update.
uint32_t rbl_crc32(uint32_t crc, const uint8_t *p, uint32_t n)
{
    crc = ~crc;
    while (n--) {
        crc ^= *p++;
        for (int k = 0; k < 8; ++k) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
    }
    return ~crc;
}

int rbl_parse(const uint8_t *h, uint32_t window, rbl_hdr_t *out)
{
    memset(out, 0, sizeof(*out));
    if (memcmp(h, "RBL\0", 4) != 0) return RBL_BAD_MAGIC;
    if (rbl_crc32(0, h, 92) != rd32(h + 92)) return RBL_BAD_HDR_CRC;
    out->algo = (uint16_t)(h[4] | (h[5] << 8));
    memcpy(out->name, h + 12, 16);
    memcpy(out->version, h + 28, 24);
    out->pkg_crc = rd32(h + 76);
    out->raw_size = rd32(h + 84);
    out->pkg_size = rd32(h + 88);
    if (out->algo != RBL_ALGO_AES_GZIP) return RBL_BAD_ALGO;
    if (strcmp(out->name, "app") != 0) return RBL_BAD_NAME;
    if (out->pkg_size == 0 || out->raw_size == 0) return RBL_EMPTY;
    if (out->pkg_size > window || RBL_HDR_LEN + out->pkg_size > window) return RBL_TOO_BIG;
    return RBL_OK;
}
