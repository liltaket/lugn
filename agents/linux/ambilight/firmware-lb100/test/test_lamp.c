// Lamp engine over simulated time: immediacy, continuity, stream arbitration and fallback.
#include <math.h>
#include <string.h>
#include "check.h"
#include "lamp.h"

static lamp_t L;
static uint32_t duty[CH_N];

static void init(void)
{
    color_cal_t cal;
    color_cal_defaults(&cal);
    for (int i = 0; i < CH_N; ++i) cal.d0_cnt[i] = 40;
    quant_cfg_t q;
    quant_cfg_defaults(&q);
    lamp_cfg_t c;
    lamp_cfg_defaults(&c);
    lamp_init(&L, &cal, &q, &c);
}

static lamp_cmd_t white(bool on, uint16_t pm, uint16_t ct, uint16_t ms)
{
    lamp_cmd_t c;
    memset(&c, 0, sizeof(c));
    c.type = LAMP_CMD_WHITE;
    c.flags = (on ? LAMP_F_ON : 0) | LAMP_F_BRIGHT | LAMP_F_CT;
    c.pm = pm;
    c.ct_k = ct;
    c.ms = ms;
    c.curve = LAMP_CURVE_DEFAULT;
    return c;
}

static lamp_cmd_t color(uint16_t r, uint16_t g, uint16_t b, uint16_t pm, uint16_t ms)
{
    lamp_cmd_t c;
    memset(&c, 0, sizeof(c));
    c.type = LAMP_CMD_COLOR;
    c.flags = LAMP_F_ON | LAMP_F_BRIGHT;
    c.rgb[0] = r; c.rgb[1] = g; c.rgb[2] = b;
    c.pm = pm;
    c.ms = ms;
    c.curve = LAMP_CURVE_DEFAULT;
    return c;
}

// Largest per-channel change of the output drives between two ticks over [t0, t1).
static float run_max_step(int64_t t0, int64_t t1, int64_t step)
{
    float prev[CH_N], worst = 0.0f;
    lamp_tick(&L, t0, duty);
    memcpy(prev, L.out_drive, sizeof(prev));
    for (int64_t t = t0 + step; t < t1; t += step) {
        lamp_tick(&L, t, duty);
        for (int i = 0; i < CH_N; ++i) {
            float d = fabsf(L.out_drive[i] - prev[i]);
            if (d > worst) worst = d;
        }
        memcpy(prev, L.out_drive, sizeof(prev));
    }
    return worst;
}

static uint8_t frame16(uint32_t src, uint16_t r, uint16_t g, uint16_t b, int64_t t)
{
    uint8_t p[6] = {(uint8_t)r, (uint8_t)(r >> 8), (uint8_t)g, (uint8_t)(g >> 8), (uint8_t)b, (uint8_t)(b >> 8)};
    return lamp_stream_frame(&L, src, 0x20, 2, p, 1, t);
}

int main(void)
{
    init();
    lamp_status_t st;
    int64_t t = 1000;

    // 1. Boot state: off, dark.
    lamp_tick(&L, t, duty);
    for (int i = 0; i < CH_N; ++i) CHECK(duty[i] == 0, "dark at boot");

    // 2. Immediate command: the very next tick shows the target, nothing still fading.
    lamp_cmd_t c = white(true, 1000, 4000, 0);
    CHECK(lamp_cmd(&L, &c, t) == 0, "cmd ok");
    lamp_tick(&L, t, duty);
    lamp_status(&L, t, &st);
    CHECK(duty[CH_CW] > 5000 && duty[CH_WW] > 5000 && !st.fading && st.pm_set == 1000, "immediate on: %u %u", duty[CH_CW], duty[CH_WW]);
    CHECK(st.cmd_gen == 1 && st.on && st.lit, "status after cmd");

    // 3. Fade down to 10 % over 1 s: smooth (no step > 1.5 % of full per 4 ms tick), ends on target.
    t += 10000;
    c = white(true, 100, 4000, 1000);
    lamp_cmd(&L, &c, t);
    float worst = run_max_step(t, t + 1100000, 4000);
    CHECK(worst < 0.015f, "fade step %f", (double)worst);
    lamp_status(&L, t + 1100000, &st);
    CHECK(!st.fading && fabsf(st.pm_cur - 100.0f) < 0.01f, "fade end %f", (double)st.pm_cur);

    // 4. Retarget mid-fade (up, then down at 40 %): no jump at the switch.
    t += 1200000;
    c = white(true, 900, 2700, 2000);
    lamp_cmd(&L, &c, t);
    lamp_tick(&L, t + 800000, duty);
    float before[CH_N];
    memcpy(before, L.out_drive, sizeof(before));
    c = white(true, 50, 6500, 1500);
    lamp_cmd(&L, &c, t + 800000);
    lamp_tick(&L, t + 800000, duty);
    for (int i = 0; i < CH_N; ++i) CHECK(fabsf(L.out_drive[i] - before[i]) < 1e-4f, "retarget jump ch %d", i);
    worst = run_max_step(t + 800000, t + 2400000, 4000);
    CHECK(worst < 0.02f, "retarget path step %f", (double)worst);

    // 5. White -> colour cross-fade: continuous; then colour -> colour fade continuous.
    t += 3000000;
    c = color(65535, 20000, 0, 600, 800);
    lamp_cmd(&L, &c, t);
    worst = run_max_step(t, t + 900000, 4000);
    CHECK(worst < 0.02f, "white->colour step %f", (double)worst);
    lamp_status(&L, t + 900000, &st);
    CHECK(st.base == LAMP_BASE_COLOR && duty[CH_R] > duty[CH_G] && duty[CH_B] == 0 && duty[CH_CW] == 0, "colour shown: %u %u %u %u",
          duty[CH_R], duty[CH_G], duty[CH_B], duty[CH_CW]);
    t += 1000000;
    c = color(0, 10000, 65535, 600, 800);
    lamp_cmd(&L, &c, t);
    worst = run_max_step(t, t + 900000, 4000);
    CHECK(worst < 0.03f, "colour->colour step %f", (double)worst);

    // 6. Stream: takes over at once; another sender is ignored; preferred source preempts.
    t += 1000000;
    uint32_t pc = 0x7E00000Au, srv = 0x0200000Au, other = 0xBD00000Au;
    lamp_set_prefer(&L, pc);
    CHECK(frame16(srv, 65535, 0, 0, t), "server starts");
    lamp_tick(&L, t, duty);
    CHECK(duty[CH_R] > L.color.cal.period_cnt * 3 / 4 && duty[CH_B] == 0, "stream shown at once: %u", duty[CH_R]);
    CHECK(!frame16(other, 0, 65535, 0, t + 33000), "other ignored");
    CHECK(frame16(pc, 0, 0, 65535, t + 66000), "pc preempts");
    lamp_status(&L, t + 66000, &st);
    CHECK(st.stream_live && st.stream_src == pc && st.preempts == 1 && st.ignored_src == 1, "arb status");
    CHECK(!frame16(srv, 65535, 0, 0, t + 70000), "server ignored while pc live");
    // 30 fps for 3 s from the pc: every frame accepted, shown on the next tick.
    int acc = 0;
    for (int k = 0; k < 90; ++k) {
        int64_t tt = t + 100000 + k * 33333;
        acc += frame16(pc, (uint16_t)(k * 700), 0, 65535, tt);
        lamp_tick(&L, tt, duty);
    }
    CHECK(acc == 90, "30 fps accepted %d", acc);
    // 7. Stream timeout (2 s): fallback cross-fades 300 ms to the base (colour), continuously.
    int64_t last = t + 100000 + 89 * 33333;
    worst = run_max_step(last, last + 2000000 + 400000, 2000);
    CHECK(worst < 0.03f, "fallback step %f", (double)worst);
    lamp_status(&L, last + 2400000, &st);
    CHECK(!st.stream_live && st.stream_src == 0, "stream ended");
    // The server can start a new stream now.
    CHECK(frame16(srv, 1000, 0, 0, last + 2500000), "server after timeout");

    // 8. OFF with end-stream: fades out and ends the stream; status reads off.
    lamp_cmd_t off;
    memset(&off, 0, sizeof(off));
    off.type = LAMP_CMD_OFF;
    off.flags = LAMP_F_END;
    off.ms = 300;
    off.curve = LAMP_CURVE_DEFAULT;
    t = last + 2600000;
    lamp_cmd(&L, &off, t);
    worst = run_max_step(t, t + 400000, 2000);
    CHECK(worst < 0.03f, "off step %f", (double)worst);
    lamp_status(&L, t + 400000, &st);
    CHECK(!st.on && !st.lit && !st.stream_live && st.pm_set == 0, "off status");
    for (int i = 0; i < CH_N; ++i) CHECK(duty[i] == 0, "dark after off");

    // 9. On again without brightness: back to the last brightness.
    t += 500000;
    lamp_cmd_t on;
    memset(&on, 0, sizeof(on));
    on.type = LAMP_CMD_WHITE;
    on.flags = LAMP_F_ON;
    on.ms = 0;
    on.curve = LAMP_CURVE_DEFAULT;
    lamp_cmd(&L, &on, t);
    lamp_status(&L, t, &st);
    CHECK(st.pm_set == 600 && st.base == LAMP_BASE_WHITE, "on restores %u", st.pm_set);

    // 10. Effects: breathe moves the light and stays within depth; stopping it is smooth.
    lamp_cmd_t fx;
    memset(&fx, 0, sizeof(fx));
    fx.type = LAMP_CMD_EFFECT;
    fx.fx = LAMP_FX_BREATHE;
    fx.fx_period_ms = 2000;
    fx.fx_depth_pm = 500;
    fx.ms = 0;
    fx.curve = LAMP_CURVE_DEFAULT;
    t += 100000;
    CHECK(lamp_cmd(&L, &fx, t) == 0, "fx ok");
    float lo = 1e9f, hi = -1.0f;
    for (int64_t k = 0; k < 2000000; k += 4000) {
        CHECK(lamp_tick(&L, t + k, duty), "effect keeps ticking");
        float v = L.out_drive[CH_CW] + L.out_drive[CH_WW];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
    }
    CHECK(hi > lo * 2.0f, "breathe range %f..%f", (double)lo, (double)hi);
    fx.fx = LAMP_FX_NONE;
    fx.ms = 400;
    lamp_cmd(&L, &fx, t + 2100000);
    worst = run_max_step(t + 2100000, t + 2600000, 2000);
    CHECK(worst < 0.02f, "effect stop step %f", (double)worst);
    fx.fx = 9;
    CHECK(lamp_cmd(&L, &fx, t) == 4, "bad effect id");

    // 11. Raw drives and a bad colour.
    lamp_cmd_t raw;
    memset(&raw, 0, sizeof(raw));
    raw.type = LAMP_CMD_RAW;
    raw.raw[CH_WW] = 65535;
    raw.ms = 0;
    raw.curve = LAMP_CURVE_DEFAULT;
    t += 3000000;
    lamp_cmd(&L, &raw, t);
    lamp_tick(&L, t, duty);
    CHECK(duty[CH_WW] == L.color.cal.period_cnt && duty[CH_CW] == 0, "raw full ww %u", duty[CH_WW]);
    lamp_cmd_t black = color(0, 0, 0, 500, 0);
    CHECK(lamp_cmd(&L, &black, t) == 4, "black colour rejected");

    // 12. A strip client's 40-LED frame: the lamp shows the mean in linear light.
    init();
    uint8_t strip[6 * 40];
    memset(strip, 0, sizeof(strip));
    for (int k = 0; k < 40; ++k) {
        int ch = k < 20 ? 0 : 2;                      // 20 red LEDs, 20 blue LEDs, full
        strip[6 * k + 2 * ch] = 0xFF;
        strip[6 * k + 2 * ch + 1] = 0xFF;
    }
    CHECK(lamp_stream_frame(&L, 0x0A0A0A0Au, 0x20, 2, strip, 40, t), "strip frame taken");
    CHECK(fabsf(L.stream_tgt[0] - 0.5f) < 1e-4f && fabsf(L.stream_tgt[2] - 0.5f) < 1e-4f && L.stream_tgt[1] == 0.0f,
          "mean %f %f %f", (double)L.stream_tgt[0], (double)L.stream_tgt[1], (double)L.stream_tgt[2]);
    uint8_t strip8[3 * 40];
    for (int k = 0; k < 40; ++k) { strip8[3 * k] = k < 20 ? 255 : 0; strip8[3 * k + 1] = 0; strip8[3 * k + 2] = 0; }
    lamp_stream_frame(&L, 0x0A0A0A0Au, 2, 2, strip8, 40, t + 1000);
    CHECK(fabsf(L.stream_tgt[0] - 0.5f) < 1e-3f, "8-bit mean in linear light, not gamma: %f", (double)L.stream_tgt[0]);
    DONE();
}
