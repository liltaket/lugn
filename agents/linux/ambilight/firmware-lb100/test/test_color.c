// Colour pipeline: white mixing, brightness curve, floor, gating, caps, LuminBlend.
#include <math.h>
#include <string.h>
#include "check.h"
#include "color.h"

static float light(const color_t *s, const color_out_t *o)
{
    // Total light, with the white channels weighted by their luminance.
    float l = 0.0f;
    for (int i = 0; i < 3; ++i) l += o->drive[i];
    l += o->drive[CH_CW] * (float)s->cal.lum_cw_m / 1000.0f + o->drive[CH_WW] * (float)s->cal.lum_ww_m / 1000.0f;
    return l;
}

int main(void)
{
    color_cal_t cal;
    color_cal_defaults(&cal);
    for (int i = 0; i < CH_N; ++i) cal.d0_cnt[i] = 40;
    color_t s;
    color_init(&s, &cal);
    color_out_t o;
    float dir[CH_N];

    // 1. Share table: ends exact, monotone in CCT.
    CHECK(color_cold_share(&s, 2700) == 0.0f && color_cold_share(&s, 6500) == 1.0f, "share ends");
    CHECK(color_cold_share(&s, 1000) == 0.0f && color_cold_share(&s, 20000) == 1.0f, "share clamps");
    float prev = -1.0f;
    for (int k = 2700; k <= 6500; k += 50) {
        float sh = color_cold_share(&s, (float)k);
        CHECK(sh >= prev, "share not monotone at %d", k);
        prev = sh;
    }
    float mid = color_cold_share(&s, 4000);
    CHECK(mid > 0.3f && mid < 0.7f, "4000 K share %f", (double)mid);

    // 2. Same light at every CCT (lum_norm) at full brightness.
    float ref = -1.0f;
    for (int k = 2700; k <= 6500; k += 200) {
        color_dir_white(&s, 1000.0f, (float)k, dir);
        color_render(&s, dir, 1000.0f, &o);
        float l = light(&s, &o);
        if (ref < 0.0f) ref = l;
        CHECK(fabsf(l - ref) < 1e-3f, "lum_norm: %d K light %f vs %f", k, (double)l, (double)ref);
        CHECK(o.drive[CH_R] == 0.0f && o.drive[CH_G] == 0.0f && o.drive[CH_B] == 0.0f, "white uses no RGB");
    }

    // 3. Brightness: strictly increasing light from 1 to 1000 permille, several directions.
    const float rgbs[][3] = {{1, 0, 0}, {1, 0.5f, 0.1f}, {0.2f, 0.4f, 1}, {1, 1, 1}};
    for (int d = 0; d < 6; ++d) {
        color_reset_state(&s);
        if (d < 4) color_dir_rgb(&s, rgbs[d], dir);
        else color_dir_white(&s, 500.0f, d == 4 ? 2700.0f : 4000.0f, dir);
        float pl = -1.0f;
        float total_prev = -1.0f;
        for (int pm = 1; pm <= 1000; ++pm) {
            color_render(&s, dir, (float)pm, &o);
            float tot = 0.0f;
            for (int i = 0; i < CH_N; ++i) tot += o.cnt[i] > 0.0f ? o.cnt[i] - 40.0f : 0.0f;
            CHECK(tot >= total_prev - 0.05f, "dir %d: counts above threshold fell at %d", d, pm);
            total_prev = tot;
            float l = light(&s, &o);
            CHECK(l >= pl - 1e-6f, "dir %d: light fell at %d", d, pm);
            pl = l;
            for (int i = 0; i < CH_N; ++i) {
                CHECK(o.cnt[i] == 0.0f || o.cnt[i] >= 40.0f, "lit channel below threshold");
                CHECK(o.cnt[i] <= (float)s.cal.period_cnt, "over period");
            }
            if (pm == 1) {
                float mx = 0.0f;
                for (int i = 0; i < CH_N; ++i) if (o.cnt[i] > mx) mx = o.cnt[i];
                // One channel lit at threshold + floor; with a white mix the minor channel's
                // part (also below split_on) moves to the dominant one.
                int lit = 0;
                for (int i = 0; i < CH_N; ++i) lit += o.cnt[i] > 0.0f;
                float want_hi = d == 5 ? 40.0f + 2.0f * 13.0f : 40.0f + 13.0f;
                CHECK(lit == 1 && mx >= 40.0f + 13.0f - 0.01f && mx <= want_hi + 0.01f, "dir %d floor: dominant %f lit %d", d, (double)mx, lit);
            }
        }
    }
    // Gamma on light: at 50 % permille the light is 0.5^2.2 of full (plus the tiny floor).
    color_reset_state(&s);
    color_dir_rgb(&s, rgbs[0], dir);
    color_render(&s, dir, 500.5f, &o);
    CHECK(fabsf(o.drive[CH_R] - powf(0.5f, 2.2f)) < 0.002f, "gamma: %f", (double)o.drive[CH_R]);
    color_render(&s, dir, 0.0f, &o);
    CHECK(o.cnt[CH_R] == 0.0f, "pm 0 is off");

    // 4. Split gating: a minor channel joins only above split_on, leaves below split_off,
    //    and a dropped white channel's light moves to the other one (total light kept).
    color_reset_state(&s);
    float in[CH_N] = {0.5f, 0.0f, 0.0f, 0.0f, 0.0f};
    in[CH_G] = 15.0f / ((float)s.cal.period_cnt - 40.0f);   // 15 counts: below split_on 20
    color_finish(&s, in, &o);
    CHECK(o.cnt[CH_G] == 0.0f, "minor G below split_on dropped");
    in[CH_G] = 25.0f / ((float)s.cal.period_cnt - 40.0f);
    color_finish(&s, in, &o);
    CHECK(o.cnt[CH_G] > 0.0f, "minor G above split_on joins");
    in[CH_G] = 12.0f / ((float)s.cal.period_cnt - 40.0f);
    color_finish(&s, in, &o);
    CHECK(o.cnt[CH_G] > 0.0f, "hysteresis keeps G at 12 counts");
    in[CH_G] = 8.0f / ((float)s.cal.period_cnt - 40.0f);
    color_finish(&s, in, &o);
    CHECK(o.cnt[CH_G] == 0.0f, "G leaves below split_off");
    color_reset_state(&s);
    float wv[CH_N] = {0, 0, 0, 0.3f, 10.0f / 25960.0f};
    color_finish(&s, wv, &o);
    CHECK(o.drive[CH_WW] == 0.0f && fabsf(o.drive[CH_CW] - (0.3f + 10.0f / 25960.0f)) < 1e-6f, "white light moved");
    // The dominant channel is never dropped, however dim.
    color_reset_state(&s);
    float dim[CH_N] = {1.0f / 25960.0f, 0, 0, 0, 0};
    color_finish(&s, dim, &o);
    CHECK(o.cnt[CH_R] > 40.0f, "dominant kept");

    // 5. Total cap: all five at full are limited to 2 channels' worth.
    color_reset_state(&s);
    float full[CH_N] = {1, 1, 1, 1, 1};
    color_finish(&s, full, &o);
    float sum = 0.0f;
    for (int i = 0; i < CH_N; ++i) sum += o.cnt[i];
    CHECK(o.limited && sum <= 52000.5f, "total cap %f", (double)sum);

    // 6. LuminBlend: off = plain RGB; on = the common white part moves to CW/WW.
    color_reset_state(&s);
    float pastel[3] = {1.0f, 0.6f, 0.5f};
    color_dir_rgb(&s, pastel, dir);
    CHECK(dir[CH_CW] == 0.0f && dir[CH_WW] == 0.0f && dir[CH_R] == 1.0f, "blend off");
    cal.blend_pm = 1000;
    color_set_cal(&s, &cal);
    color_dir_rgb(&s, pastel, dir);
    CHECK(dir[CH_CW] > 0.0f && dir[CH_WW] > 0.0f, "blend on uses white");
    CHECK(dir[CH_B] < 1e-6f, "the smallest RGB channel is fully replaced: %f", (double)dir[CH_B]);
    float mx = 0.0f;
    for (int i = 0; i < CH_N; ++i) { CHECK(dir[i] >= 0.0f, "negative"); if (dir[i] > mx) mx = dir[i]; }
    CHECK(fabsf(mx - 1.0f) < 1e-6f, "normalised");
    float red[3] = {1, 0, 0};
    color_dir_rgb(&s, red, dir);
    CHECK(dir[CH_CW] == 0.0f && dir[CH_WW] == 0.0f, "saturated colour has no white part");

    // 7. Sanitize keeps thresholds below the caps.
    color_cal_t bad;
    color_cal_defaults(&bad);
    bad.cap_pm[0] = 1;
    bad.d0_cnt[0] = 60000;
    bad.split_off_cnt = 500;
    color_cal_sanitize(&bad);
    CHECK(bad.d0_cnt[0] < 26 && bad.split_off_cnt <= bad.split_on_cnt, "sanitize %u", bad.d0_cnt[0]);
    DONE();
}
