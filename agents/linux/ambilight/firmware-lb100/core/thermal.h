#pragma once
// Over-temperature guard on the chip's own sensor (BK7231N die temperature, degC * 10).
//
// A last resort against a fault (a shorted driver, a controller buried in insulation), not
// LED life care: the limits sit far above anything normal use reaches (about 40 degC idle),
// so it never dims the light needlessly. The die sits next to the strip drivers on the
// controller board, so it follows their heat, with some lag.
//
//   >= TH_DERATE_C10 on TH_CONFIRM reads in a row: cap every channel at TH_DERATE_PM
//   >= TH_CUT_C10    on TH_CONFIRM reads in a row: all channels off
//   <  TH_CLEAR_C10  on TH_CONFIRM reads in a row: back to normal (from either state)
//
// A reading outside TH_VALID_* is a sensor fault and is ignored: a broken sensor must not
// turn the light off.
#include <stdbool.h>
#include <stdint.h>

#define TH_DERATE_C10 1000
#define TH_CUT_C10 1100
#define TH_CLEAR_C10 850
#define TH_DERATE_PM 300
#define TH_CONFIRM 2
#define TH_VALID_MIN_C10 (-400)
#define TH_VALID_MAX_C10 1500
#define TH_WATCH_C10 800 // from here the platform reads the sensor more often

enum { TH_OK = 0, TH_DERATE = 1, TH_CUT = 2 };

typedef struct {
    uint8_t state;    // TH_*
    uint8_t hot_n;    // reads in a row above the current state
    uint8_t cool_n;   // reads in a row below TH_CLEAR_C10 while not TH_OK
    int16_t max_c10;  // highest valid reading since init
    uint16_t trips;   // escalations since init
    uint16_t invalid; // readings outside the valid range
} th_t;

static inline void th_init(th_t *t)
{
    t->state = TH_OK;
    t->hot_n = t->cool_n = 0;
    t->max_c10 = TH_VALID_MIN_C10;
    t->trips = t->invalid = 0;
}

static inline uint8_t th_level(int c10)
{
    return c10 >= TH_CUT_C10 ? TH_CUT : c10 >= TH_DERATE_C10 ? TH_DERATE : TH_OK;
}

// Feeds one reading; returns true when the state changed.
static inline bool th_feed(th_t *t, int c10)
{
    if (c10 < TH_VALID_MIN_C10 || c10 > TH_VALID_MAX_C10) {
        if (t->invalid < 0xFFFFu) t->invalid++;
        return false;
    }
    if (c10 > t->max_c10) t->max_c10 = (int16_t)c10;
    uint8_t lv = th_level(c10);
    if (lv > t->state) {
        t->cool_n = 0;
        if (++t->hot_n < TH_CONFIRM) return false;
        t->state = lv;
        t->hot_n = 0;
        if (t->trips < 0xFFFFu) t->trips++;
        return true;
    }
    t->hot_n = 0;
    if (t->state != TH_OK && c10 < TH_CLEAR_C10) {
        if (++t->cool_n < TH_CONFIRM) return false;
        t->state = TH_OK;
        t->cool_n = 0;
        return true;
    }
    t->cool_n = 0;
    return false;
}

// Output scale for the state, permille.
static inline uint32_t th_scale_pm(uint8_t state)
{
    return state == TH_CUT ? 0u : state == TH_DERATE ? TH_DERATE_PM : 1000u;
}
