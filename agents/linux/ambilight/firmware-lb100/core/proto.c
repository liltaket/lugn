#include "proto.h"

#include <string.h>
#include "stream_frame.h"   // lamp15: stream_frame_is_gs (a LAN broadcaster on 21324)


static uint16_t rd16(const uint8_t *p) { return (uint16_t)(p[0] | ((uint16_t)p[1] << 8)); }
static void wr16(uint8_t *p, uint32_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void wr32(uint8_t *p, uint32_t v) { wr16(p, v); wr16(p + 2, v >> 16); }

uint8_t lb_parse_ctrl(const uint8_t *p, int n, lamp_cmd_t *c, bool *is_status)
{
    memset(c, 0, sizeof(*c));
    *is_status = false;
    if (n < 4 || p[0] != LB_MAGIC) return LB_RES_BAD_LEN;
    if (p[1] != LB_VERSION) return LB_RES_BAD_VERSION;
    c->curve = LAMP_CURVE_DEFAULT;
    c->ms = LAMP_MS_DEFAULT;
    switch (p[2]) {
    case LB_CMD_WHITE:          // flags, pm, ct, ms [, curve]
        if (n < 11) return LB_RES_BAD_LEN;
        c->type = LAMP_CMD_WHITE;
        c->flags = p[4];
        c->pm = rd16(p + 5);
        c->ct_k = rd16(p + 7);
        c->ms = rd16(p + 9);
        if (n >= 12) c->curve = p[11];
        break;
    case LB_CMD_COLOR:          // flags, R, G, B, pm, ms [, curve]
        if (n < 15) return LB_RES_BAD_LEN;
        c->type = LAMP_CMD_COLOR;
        c->flags = p[4];
        for (int i = 0; i < 3; ++i) c->rgb[i] = rd16(p + 5 + 2 * i);
        c->pm = rd16(p + 11);
        c->ms = rd16(p + 13);
        if (n >= 16) c->curve = p[15];
        break;
    case LB_CMD_OFF:            // flags, ms [, curve]
        if (n < 7) return LB_RES_BAD_LEN;
        c->type = LAMP_CMD_OFF;
        c->flags = p[4];
        c->ms = rd16(p + 5);
        if (n >= 8) c->curve = p[7];
        break;
    case LB_CMD_STATUS:
        *is_status = true;
        return LB_RES_OK;
    case LB_CMD_RAW:            // flags, 5 x drive, ms [, curve]
        if (n < 17) return LB_RES_BAD_LEN;
        c->type = LAMP_CMD_RAW;
        c->flags = p[4];
        for (int i = 0; i < CH_N; ++i) c->raw[i] = rd16(p + 5 + 2 * i);
        c->ms = rd16(p + 15);
        if (n >= 18) c->curve = p[17];
        break;
    case LB_CMD_EFFECT:         // id, period ms, depth pm, ms [, curve]
        if (n < 11) return LB_RES_BAD_LEN;
        c->type = LAMP_CMD_EFFECT;
        c->fx = p[4];
        c->fx_period_ms = rd16(p + 5);
        c->fx_depth_pm = rd16(p + 7);
        c->ms = rd16(p + 9);
        if (n >= 12) c->curve = p[11];
        break;
    case LB_CMD_FADE_CFG:       // curve, default ms
        if (n < 7) return LB_RES_BAD_LEN;
        c->type = LAMP_CMD_FADE_CFG;
        c->curve = p[4];
        c->ms = rd16(p + 5);
        break;
    default:
        return LB_RES_BAD_CMD;
    }
    return LB_RES_OK;
}

int lb_build_status(uint8_t *o, uint8_t seq, uint8_t result, const lamp_status_t *st, const lb_sys_t *sys)
{
    memset(o, 0, LB_STATUS_LEN);
    o[0] = LB_MAGIC;
    o[1] = LB_VERSION;
    o[2] = LB_CMD_STATUS_REPLY;
    o[3] = seq;
    o[4] = result;
    uint8_t f = 0;
    if (st->on) f |= 0x01;
    if (st->lit) f |= 0x02;
    if (st->stream_live) f |= 0x04;
    if (st->fading) f |= 0x08;
    if (sys->confirmed) f |= 0x10;
    if (sys->safe_mode) f |= 0x20;
    if (st->fx) f |= 0x40;
    if (sys->golden) f |= 0x80;
    o[5] = f;
    o[6] = st->base;
    o[7] = sys->default_curve;
    wr16(o + 8, st->pm_set);
    float pm = st->pm_cur < 0.0f ? 0.0f : st->pm_cur;
    wr16(o + 10, (uint32_t)(pm + 0.5f));
    wr16(o + 12, st->ct_set);
    wr16(o + 14, (uint32_t)(st->ct_cur + 0.5f));
    for (int i = 0; i < 3; ++i) wr16(o + 16 + 2 * i, st->rgb_set[i]);
    for (int i = 0; i < CH_N; ++i) wr16(o + 22 + 2 * i, st->duty[i] > 0xFFFFu ? 0xFFFFu : st->duty[i]);
    wr16(o + 32, sys->period_cnt > 0xFFFFu ? 0xFFFFu : sys->period_cnt);
    wr32(o + 34, sys->uptime_s);
    wr32(o + 38, sys->boot_id);
    wr16(o + 42, (uint16_t)st->cmd_gen);
    o[44] = (uint8_t)sys->rssi;
    o[45] = sys->fw[0];
    o[46] = sys->fw[1];
    o[47] = sys->fw[2];
    o[48] = sys->reset_reason;
    o[49] = sys->stream_fps;
    uint8_t f2 = 0;
    if (st->limited) f2 |= 0x01;
    o[50] = f2;
    o[51] = st->fx;
    memcpy(o + 52, sys->mac, 6);
    return LB_STATUS_LEN;
}

int lb_stream_frame_leds(const uint8_t *p, int n)
{
    if (n < 2) return 0;
    int per = p[0] == LB_PROTO_DRGB ? 3 : p[0] == LB_PROTO_DRGB16 ? 6 : 0;
    if (per == 0) return p[0] == LB_PROTO_RGBCW16 && n == 12 ? 1 : 0;
    if (n == 2 + per) return 1;
    if (n == 2 + per * LB_STREAM_LEDS) return LB_STREAM_LEDS;
    return 0;
}

bool lb_stream_frame_ok(const uint8_t *p, int n)
{
    if (n < 2 || lb_stream_frame_leds(p, n) == 0) return false;
    if (p[1] == 0 || p[1] > LAMP_STREAM_TIMEOUT_MAX_S) return false;
    return !stream_frame_is_gs(p, n);
}
