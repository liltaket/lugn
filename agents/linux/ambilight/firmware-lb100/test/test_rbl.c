// RBL header checks. With RBL_FILE set (an .rbl or a Tuya UG .bin) also checks a real image.
#include <stdlib.h>
#include <string.h>
#include "check.h"
#include "flash_map.h"
#include "rbl.h"

static void w32(uint8_t *p, uint32_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24); }

static void make(uint8_t *h, const uint8_t *body, uint32_t n)
{
    memset(h, 0, RBL_HDR_LEN);
    memcpy(h, "RBL", 4);
    h[4] = 0x02; h[5] = 0x01;
    memcpy(h + 12, "app", 3);
    memcpy(h + 28, "0.1.0", 5);
    w32(h + 76, rbl_crc32(0, body, n));
    w32(h + 84, n * 2);
    w32(h + 88, n);
    w32(h + 92, rbl_crc32(0, h, 92));
}

int main(void)
{
    CHECK(rbl_crc32(0, (const uint8_t *)"123456789", 9) == 0xCBF43926u, "crc32 check value");
    uint8_t body[1000], h[RBL_HDR_LEN];
    for (int i = 0; i < 1000; ++i) body[i] = (uint8_t)(i * 7);
    make(h, body, sizeof(body));
    rbl_hdr_t r;
    CHECK(rbl_parse(h, FL_SLOT_SIZE, &r) == RBL_OK && r.pkg_size == 1000 && r.pkg_crc == rbl_crc32(0, body, 1000) &&
          !strcmp(r.version, "0.1.0"), "valid");
    CHECK(rbl_parse(h, 1000, &r) == RBL_TOO_BIG, "header + package must fit the window");
    h[30] ^= 1;
    CHECK(rbl_parse(h, FL_SLOT_SIZE, &r) == RBL_BAD_HDR_CRC, "tampered header");
    make(h, body, sizeof(body));
    h[4] = 0x02; h[5] = 0x02; w32(h + 92, rbl_crc32(0, h, 92));
    CHECK(rbl_parse(h, FL_SLOT_SIZE, &r) == RBL_BAD_ALGO, "other compression");
    make(h, body, sizeof(body));
    memcpy(h + 12, "bootloader", 10); w32(h + 92, rbl_crc32(0, h, 92));
    CHECK(rbl_parse(h, FL_SLOT_SIZE, &r) == RBL_BAD_NAME, "bootloader image refused");
    h[0] = 'X';
    CHECK(rbl_parse(h, FL_SLOT_SIZE, &r) == RBL_BAD_MAGIC, "magic");

    // Flash guard: only the download area minus OpenBeken's LittleFS.
    CHECK(fl_write_allowed(FL_SLOT0, FL_SLOT_SIZE) && fl_write_allowed(FL_SLOT1, FL_SLOT_SIZE), "slots");
    CHECK(fl_write_allowed(FL_HDRSAVE, FL_SECTOR) && fl_write_allowed(FL_LOG_A, 2 * FL_SECTOR), "log + hdrsave");
    CHECK(!fl_write_allowed(FL_HDRSAVE, FL_SECTOR + 1), "into LittleFS");
    CHECK(!fl_write_allowed(0x11000, 16) && !fl_write_allowed(0x0, 16) && !fl_write_allowed(0x1D0000, 16), "protected");
    CHECK(!fl_write_allowed(0x129FFF, 2) && !fl_write_allowed(FL_SLOT0, 0) && !fl_write_allowed(0xFFFFF000u, 0x2000), "edges");
    CHECK(FL_SLOT1 == FL_SLOT0 + FL_SLOT_SIZE && FL_SLOT1 + FL_SLOT_SIZE <= FL_LOG_A && FL_LOG_B + FL_SECTOR == FL_HDRSAVE &&
          FL_HDRSAVE + FL_SECTOR == FL_WRITABLE_END && FL_WRITABLE_END == 0x1C8000u, "layout");

    const char *path = getenv("RBL_FILE");
    if (path) {
        FILE *fp = fopen(path, "rb");
        CHECK(fp != NULL, "open %s", path);
        if (fp) {
            static uint8_t buf[1 << 20];
            size_t n = fread(buf, 1, sizeof(buf), fp);
            fclose(fp);
            size_t off = (n > 36 && buf[0] == 0x55 && buf[1] == 0xAA && buf[2] == 0x55 && buf[3] == 0xAA) ? 32 : 0;
            int res = rbl_parse(buf + off, FL_OBK_WINDOW, &r);
            CHECK(res == RBL_OK, "real image: %d", res);
            CHECK(res != RBL_OK || (off + RBL_HDR_LEN + r.pkg_size <= n &&
                                    rbl_crc32(0, buf + off + RBL_HDR_LEN, r.pkg_size) == r.pkg_crc), "real package crc");
            printf("real image %s: version '%s' package %u raw %u, fits slot: %s\n", path, r.version, r.pkg_size,
                   r.raw_size, RBL_HDR_LEN + r.pkg_size <= FL_SLOT_SIZE ? "yes" : "no");
        }
    }
    DONE();
}
