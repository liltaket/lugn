// Wire protocol: control parsing, status layout, realtime frame acceptance.
#include <string.h>
#include "check.h"
#include "proto.h"

static uint16_t rd16(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }

int main(void)
{
    lamp_cmd_t c;
    bool st;
    // SET_WHITE: on, 500 permille, 4000 K, 300 ms, no curve byte -> defaults.
    const uint8_t w[] = {0x43, 1, 0x01, 5, 0x07, 0xF4, 0x01, 0xA0, 0x0F, 0x2C, 0x01};
    CHECK(lb_parse_ctrl(w, sizeof(w), &c, &st) == LB_RES_OK && !st, "white ok");
    CHECK(c.type == LAMP_CMD_WHITE && c.flags == 7 && c.pm == 500 && c.ct_k == 4000 && c.ms == 300 &&
          c.curve == LAMP_CURVE_DEFAULT, "white fields");
    const uint8_t w2[] = {0x43, 1, 0x01, 0, 0x01, 0, 0, 0, 0, 0xFF, 0xFF, 0};
    lb_parse_ctrl(w2, sizeof(w2), &c, &st);
    CHECK(c.ms == LAMP_MS_DEFAULT && c.curve == FADE_LINEAR, "default ms + linear curve");
    CHECK(lb_parse_ctrl(w, 10, &c, &st) == LB_RES_BAD_LEN, "short white");
    // SET_COLOR
    const uint8_t col[] = {0x43, 1, 0x02, 0, 0x03, 0xFF, 0xFF, 0x00, 0x40, 0, 0, 0xE8, 0x03, 0xC8, 0, 2};
    CHECK(lb_parse_ctrl(col, sizeof(col), &c, &st) == LB_RES_OK, "colour ok");
    CHECK(c.type == LAMP_CMD_COLOR && c.rgb[0] == 65535 && c.rgb[1] == 0x4000 && c.rgb[2] == 0 && c.pm == 1000 &&
          c.ms == 200 && c.curve == 2, "colour fields");
    // OFF, RAW, EFFECT, FADE_CFG, STATUS
    const uint8_t off[] = {0x43, 1, 0x03, 9, 0x01, 0xF4, 0x01};
    CHECK(lb_parse_ctrl(off, sizeof(off), &c, &st) == LB_RES_OK && c.type == LAMP_CMD_OFF && c.flags == 1 && c.ms == 500, "off");
    uint8_t raw[17] = {0x43, 1, 0x05, 0, 0};
    raw[13] = 0xFF; raw[14] = 0xFF; raw[15] = 0; raw[16] = 0;
    CHECK(lb_parse_ctrl(raw, sizeof(raw), &c, &st) == LB_RES_OK && c.type == LAMP_CMD_RAW && c.raw[4] == 65535 && c.ms == 0, "raw");
    const uint8_t fx[] = {0x43, 1, 0x06, 0, 2, 0xD0, 0x07, 0x2C, 0x01, 0x64, 0};
    CHECK(lb_parse_ctrl(fx, sizeof(fx), &c, &st) == LB_RES_OK && c.fx == 2 && c.fx_period_ms == 2000 && c.fx_depth_pm == 300, "fx");
    const uint8_t fc[] = {0x43, 1, 0x07, 0, 1, 0xE8, 0x03};
    CHECK(lb_parse_ctrl(fc, sizeof(fc), &c, &st) == LB_RES_OK && c.type == LAMP_CMD_FADE_CFG && c.curve == 1 && c.ms == 1000, "fade cfg");
    const uint8_t s4[] = {0x43, 1, 0x04, 1};
    CHECK(lb_parse_ctrl(s4, sizeof(s4), &c, &st) == LB_RES_OK && st, "status");
    // Errors: lamp15 magic, version, unknown command.
    const uint8_t l15[] = {0x4C, 1, 0x04, 1};
    CHECK(lb_parse_ctrl(l15, 4, &c, &st) == LB_RES_BAD_LEN, "lamp15 packet is not ours");
    const uint8_t v2[] = {0x43, 2, 0x04, 1};
    CHECK(lb_parse_ctrl(v2, 4, &c, &st) == LB_RES_BAD_VERSION, "version");
    const uint8_t uc[] = {0x43, 1, 0x7F, 1};
    CHECK(lb_parse_ctrl(uc, 4, &c, &st) == LB_RES_BAD_CMD, "unknown");

    // Status reply layout.
    lamp_status_t ls;
    memset(&ls, 0, sizeof(ls));
    ls.on = true; ls.lit = true; ls.fading = true; ls.base = LAMP_BASE_WHITE;
    ls.pm_set = 500; ls.pm_cur = 250.4f; ls.ct_set = 4000; ls.ct_cur = 3999.6f;
    ls.duty[0] = 1; ls.duty[4] = 70000; ls.cmd_gen = 0x10005; ls.fx = 2;
    lb_sys_t sys;
    memset(&sys, 0, sizeof(sys));
    sys.uptime_s = 123456; sys.boot_id = 0xDEADBEEF; sys.rssi = -60; sys.reset_reason = 2;
    sys.confirmed = 1; sys.golden = 1; sys.stream_fps = 30; sys.default_curve = 2; sys.period_cnt = 26000;
    sys.fw[0] = 0; sys.fw[1] = 1; sys.fw[2] = 7;
    const uint8_t mac[6] = {0xd8, 0x1f, 0x12, 0x30, 0x45, 0x9e};
    memcpy(sys.mac, mac, 6);
    uint8_t o[LB_STATUS_LEN];
    CHECK(lb_build_status(o, 7, 0, &ls, &sys) == LB_STATUS_LEN, "len");
    CHECK(o[0] == 0x43 && o[1] == 1 && o[2] == 0x84 && o[3] == 7 && o[4] == 0, "hdr");
    CHECK(o[5] == (0x01 | 0x02 | 0x08 | 0x10 | 0x40 | 0x80), "flags %02x", o[5]);
    CHECK(o[6] == 1 && o[7] == 2 && rd16(o + 8) == 500 && rd16(o + 10) == 250 && rd16(o + 12) == 4000 &&
          rd16(o + 14) == 4000, "values");
    CHECK(rd16(o + 22) == 1 && rd16(o + 30) == 0xFFFF && rd16(o + 32) == 26000, "duties");
    CHECK(o[34] == 0x40 && o[35] == 0xE2 && o[36] == 0x01 && o[38] == 0xEF && o[41] == 0xDE, "uptime, boot id");
    CHECK(rd16(o + 42) == 5 && (int8_t)o[44] == -60 && o[48] == 2 && o[49] == 30 && o[51] == 2, "tail");
    CHECK(o[45] == 0 && o[46] == 1 && o[47] == 7, "fw version");
    CHECK(LB_STATUS_LEN == 58 && memcmp(o + 52, mac, 6) == 0, "station MAC appended");

    // Realtime frames: exactly one zone, timeout 1..10.
    uint8_t f[2 + 6 * LB_STREAM_LEDS + 8];
    memset(f, 0x40, sizeof(f));
    f[0] = 2; f[1] = 1;
    CHECK(lb_stream_frame_ok(f, 5), "drgb");
    CHECK(lb_stream_frame_ok(f, 2 + 3 * LB_STREAM_LEDS) && lb_stream_frame_leds(f, 2 + 3 * LB_STREAM_LEDS) == LB_STREAM_LEDS,
          "drgb with the strip client's LED count");
    CHECK(!lb_stream_frame_ok(f, 2 + 3 * 2) && !lb_stream_frame_ok(f, 2 + 3 * (LB_STREAM_LEDS - 1)), "other LED counts refused");
    f[0] = 0x20; f[1] = 2;
    CHECK(lb_stream_frame_ok(f, 8), "drgb16");
    CHECK(!lb_stream_frame_ok(f, 9) && !lb_stream_frame_ok(f, 7), "drgb16 length");
    CHECK(lb_stream_frame_ok(f, 2 + 6 * LB_STREAM_LEDS) && !lb_stream_frame_ok(f, 2 + 6 * 3), "drgb16 strip size only");
    CHECK(!lb_stream_frame_ok(f, 2 + 6 * LB_STREAM_LEDS + 1), "one byte too long");
    f[0] = 0x21;
    CHECK(lb_stream_frame_ok(f, 12), "rgbcw16");
    f[1] = 0; CHECK(!lb_stream_frame_ok(f, 12), "timeout 0");
    f[1] = 11; CHECK(!lb_stream_frame_ok(f, 12), "timeout 11");
    f[1] = 2; f[0] = 4; CHECK(!lb_stream_frame_ok(f, 12), "dnrgb");
    // The "GS" broadcaster at our 8-byte size.
    uint8_t gs[8] = {0x20, 2, 'G', 'S', 2, 0, 0, 0};
    CHECK(!lb_stream_frame_ok(gs, 8), "GS bystander");
    DONE();
}
