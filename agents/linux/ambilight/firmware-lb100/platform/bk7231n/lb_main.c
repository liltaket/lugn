// LB100 firmware: BK7231N platform layer (OpenBK7231N SDK, Beken FreeRTOS + lwIP).
//
// Everything that decides something lives in core/ and is host-tested; this file only
// wires it to the chip: rescue boot, flash (guarded), Wi-Fi, PWM, UDP, HTTP, supervisor.
// See README.md for the safety design and PROTOCOL.md for the interfaces.

#include "include.h"
#include "rtos_pub.h"
#include "wlan_ui_pub.h"
#include "rw_pub.h"
#include "mem_pub.h"
#include "str_pub.h"
#include "start_type_pub.h"
#include "flash_pub.h"
#include "BkDriverPwm.h"
#include "BkDriverWdg.h"
#include "BkDriverFlash.h"
#include "gpio_pub.h"
#include "saradc_pub.h"
#include "drv_model_pub.h"
#include "lwip/sockets.h"
#include "lwip/inet.h"
#include "lwip/stats.h"
#include "lwip/etharp.h"
#include "lwip/tcpip.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "evlog.h"
#include "linkwatch.h"
#include "flash_map.h"
#include "lamp.h"
#include "proto.h"
#include "rbl.h"
#include "rescue.h"
#include "stream_arb.h"
#include "local_config.h"
#include "thermal.h"
#include "lb_build.h"            // written by build.sh: LB_FW_VERSION, optional LB_TEST_HANG_S

#ifdef LB_FW_VERSION
#define FW_VERSION LB_FW_VERSION
#else
#define FW_VERSION "0.1.0"
#endif

// The rescue access point is the way back when Wi-Fi fails: refuse to build without it.
typedef char lb_ap_key_needs_8_chars[sizeof(LB_AP_KEY) >= 9 ? 1 : -1];
#define BEACON_PORT 18090
#define PERIOD_CNT_DEFAULT 13000u      // 26 MHz / 13000 = 2 kHz (README: Strip response)
#define TICK_ACTIVE_MS 4
#define TICK_IDLE_MS 50
#define WDT_MS 8000
#define LAMP_STALL_MS 4000
#define TRIAL_NO_IP_S 180
#define LB_AP_AFTER_S 180
#define LB_AP_HOLD_S 600
#define STA_RESTART_S 60               // restart the station this often while it has no IP
#define NET_REBOOT_S 900               // no IP for this long (any state): reboot
#define HEAP_LOW 6144                  // free heap below this for HEAP_LOW_S: reboot
#define HEAP_LOW_S 30
#define BC_DEAF_S 60                   // no broadcast/multicast frame this long, unicast fine: rejoin
#define BC_ARM_FRAMES 20               // ... once this LAN has shown that much group traffic this boot
#define BC_HEAL_GAP_S 120              // spacing of such rejoins: doubles each time it comes back ...
#define BC_HEAL_GAP_MAX_S 3600         // ... up to this, and starts over after this long without one
#define FL_YIELD_MS 20                 // pause after each sector erase in bulk flash work
#define FL_IO_CHUNK 256u               // cap single interrupt-masked flash read/write burst
#define OTA_RECV_TIMEOUT_S 30          // TCP backs off past 5 s while flash erases stall the CPU
#define RX_PROBE_AFTER_S 20            // nothing received this long: ping the gateway
#define RX_PROBE_EVERY_S 10
#define RX_DEAD_S 120                  // nothing received at all this long, with an IP: reboot
#define GARP_EVERY_S 30                // gratuitous ARP interval while associated
#define GW_PING_EVERY_S 5              // two-way check: ICMP echo to the gateway
#define GW_KICK_S 30                   // no echo reply this long: restart the station (light stays on)
#define GW_DEAD_S 90                   // no echo reply this long (gateway has answered before): reboot
#define GW_BACK_LOG_S 20               // a silence at least this long that heals by itself is logged
#define RSSI_EVERY_S 5                 // RSSI cache refresh (an SDK round trip: never on the render path)
#define START_DELAY_MS 1000            // after the SDK's launch: lwIP's tcpip thread settles

extern UINT32 flash_read(char *user_buf, UINT32 count, UINT32 address);
extern UINT32 flash_write(char *user_buf, UINT32 count, UINT32 address);
extern UINT32 flash_ctrl(UINT32 cmd, void *parm);
extern void bk_reboot(void);
extern void extended_app_waiting_for_launch(void);
extern size_t xPortGetFreeHeapSize(void);
extern size_t xPortGetMinimumEverFreeHeapSize(void);
extern int bk_rand(void);
extern void bk_wlan_status_register_cb(FUNC_1PARAM_PTR cb);   // wlan_ui.c (no public prototype)

// PWM channel per colour channel. BK7231N: P6 = PWM0, P7 = PWM1, P8 = PWM2, P9 = PWM3,
// P24 = PWM4, P26 = PWM5. LB100 (live-tested): R P8, G P24, B P26, CW P6, WW P7.
static const uint8_t s_pwm_ch[CH_N] = {2, 4, 5, 0, 1};

static lamp_t s_lamp;
static color_cal_t s_cal;
static beken_mutex_t s_lamp_mtx;
static uint32_t s_duty_hw[CH_N];
static rescue_state_t s_rs;
static uint32_t s_log_addr = FL_LOG_A, s_log_idx = 0;
static bool s_safe = false;
static uint32_t s_boot_id;
static uint8_t s_reset_reason;
static volatile uint32_t s_lamp_alive_ms = 0;
static volatile bool s_http_ok = false;
static volatile bool s_has_ip = false;
static volatile uint32_t s_ip_lost_ms = 0;
static volatile uint8_t s_fps = 0;
static int s_gw_sock = -1;                   // gateway echo (probe_gateway, gw_poll)
static uint32_t s_gw_addr;
static volatile uint32_t s_gw_replies, s_gw_reply_ms, s_gw_sent;
static volatile int8_t s_rssi;               // cached by the supervisor (wifi_rssi)
static volatile uint32_t s_rx_ok_ms;         // last time lwIP counted a received packet
// Wi-Fi status events from the SDK (wifi_evt), and station restarts by the supervisor.
static volatile uint32_t s_wl_disc, s_wl_bcn, s_wl_conn, s_wl_ip, s_wl_fail, s_wl_last, s_kicks;
static uint32_t s_boot_seq;                  // this boot's boot-record seq: names it in the event log
static uint32_t s_ev_idx = 0;                // next free record in FL_EVLOG
static beken_mutex_t s_ev_mtx;
// Render loop timing while something moves (fade, dither, effect, stream), in rtos ms (2 ms
// resolution): a late tick makes a time-based fade catch up in one visible step.
static volatile uint32_t s_tk_n, s_tk_ms, s_tk_max, s_tk_gt[4], s_pwm_max;
static volatile bool s_ota_busy = false;
static uint32_t s_beacon_ip = 0;
static volatile bool s_promoting = false;
static beken_mutex_t s_fl_mtx;          // flash protection depth
static beken_mutex_t s_fl_io_mtx;       // serializes flash controller register access
static beken_mutex_t s_rs_mtx;          // boot record log
static int s_fl_depth = 0;
// Link diagnostics below lwIP (see __wrap_rwxl_reset_patch and lb_netif_input).
static volatile uint32_t s_mac_resets;          // every LMAC soft reset (ours included)
static volatile uint32_t s_mac_resets_own;      // those inside one of our station (re)start windows
static volatile uint32_t s_mac_reset_ms;        // when the supervisor last saw the count move
static volatile uint32_t s_sta_start_ms;        // last wifi_start_sta / wifi_start_ap (0: none)
static volatile uint32_t s_pn_fix, s_pn_fix_ms;      // group replay counters put back (pn_guard), last one
static uint64_t s_pn_bad;                           // the last implausible value put back
static volatile uint32_t s_bc_rx, s_bc_ms, s_echo_rx;   // group-addressed frames in, last one, own broadcasts relayed back
extern uint8_t rx_fifo_over_flow_count, phy_error_count, phy_interface_underrun_count;   // librwnx (hal_machw.o)

// ---------------------------------------------------------------------------------------
// Time: milliseconds since boot (rtos tick, 2 ms) extended to 64-bit microseconds.
// ---------------------------------------------------------------------------------------
static uint32_t now_ms(void) { return rtos_get_time(); }

// Milliseconds from `then` to `now`, 0 when `then` is ahead. Stamps are kept non-zero with
// `| 1u`, which can put one 1 ms past the clock: a plain `now - then` read in the same tick
// wraps to about 49 days.
static uint32_t since_ms(uint32_t now, uint32_t then)
{
    int32_t d = (int32_t)(now - then);
    return d > 0 ? (uint32_t)d : 0u;
}

static int64_t now_us(void)
{
    static uint32_t last = 0, wraps = 0;
    uint32_t t = rtos_get_time();
    if (t < last) wraps++;
    last = t;
    return ((int64_t)wraps << 32 | t) * 1000;
}

// ---------------------------------------------------------------------------------------
// Flash: every erase and write goes through the guard (download area minus OpenBeken's
// LittleFS). The protection (a non-volatile status register) is lifted once per batch
// (fl_begin/fl_end, counted across threads) and put back to what the SDK and OpenBeken
// leave: UNPROTECT_LAST_BLOCK, which keeps the bootloader protected.
// ---------------------------------------------------------------------------------------
static void fl_begin(void)
{
    rtos_lock_mutex(&s_fl_mtx);
    if (s_fl_depth++ == 0) {
        rtos_lock_mutex(&s_fl_io_mtx);
        bk_flash_enable_security(FLASH_PROTECT_NONE);
        rtos_unlock_mutex(&s_fl_io_mtx);
    }
    rtos_unlock_mutex(&s_fl_mtx);
}

// The Wi-Fi can go deaf to broadcast frames while unicast keeps working (ARP requests and
// UDP discovery go unanswered, so hosts whose ARP entry expired lose the lamp). The cause
// found: a garbage packet number in the group key's replay counter (pn_guard puts it
// back). As a last resort the supervisor watches the group-addressed frames themselves
// (lb_netif_input) and rejoins when they stop while unicast works (README "Known issues").
static volatile bool s_rejoin_req = false;      // POST /rejoin
static volatile uint32_t s_rejoins = 0;
static volatile uint32_t s_garps = 0;          // gratuitous ARPs sent (see garp_cb)
static volatile uint32_t s_announces = 0;      // status announces sent (see announce)

static void fl_end(void)
{
    rtos_lock_mutex(&s_fl_mtx);
    if (s_fl_depth > 0 && --s_fl_depth == 0) {
        rtos_lock_mutex(&s_fl_io_mtx);
        bk_flash_enable_security(FLASH_UNPROTECT_LAST_BLOCK);
        rtos_unlock_mutex(&s_fl_io_mtx);
    }
    rtos_unlock_mutex(&s_fl_mtx);
}

static bool fl_erase(uint32_t addr)
{
    if (!fl_write_allowed(addr, FL_SECTOR) || (addr & (FL_SECTOR - 1))) return false;
    fl_begin();
    rtos_lock_mutex(&s_fl_io_mtx);
    flash_ctrl(CMD_FLASH_ERASE_SECTOR, &addr);
    rtos_unlock_mutex(&s_fl_io_mtx);
    fl_end();
    return true;
}

static bool fl_write(uint32_t addr, const void *buf, uint32_t len)
{
    if (!fl_write_allowed(addr, len)) return false;
    fl_begin();
    const uint8_t *p = (const uint8_t *)buf;
    while (len) {
        uint32_t n = len > FL_IO_CHUNK ? FL_IO_CHUNK : len;
        rtos_lock_mutex(&s_fl_io_mtx);
        flash_write((char *)p, n, addr);
        rtos_unlock_mutex(&s_fl_io_mtx);
        addr += n;
        p += n;
        len -= n;
        // Let Wi-Fi core and lwIP run between 256-byte bursts during sector writes.
        if (len) rtos_delay_milliseconds(2);
    }
    fl_end();
    return true;
}

static void fl_read(uint32_t addr, void *buf, uint32_t len)
{
    uint8_t *p = (uint8_t *)buf;
    while (len) {
        uint32_t n = len > FL_IO_CHUNK ? FL_IO_CHUNK : len;
        rtos_lock_mutex(&s_fl_io_mtx);
        flash_read((char *)p, n, addr);
        rtos_unlock_mutex(&s_fl_io_mtx);
        addr += n;
        p += n;
        len -= n;
    }
}

static uint32_t fl_crc(uint32_t addr, uint32_t len, uint8_t *tmp)
{
    uint32_t crc = 0;
    while (len) {
        uint32_t n = len > FL_SECTOR ? FL_SECTOR : len;
        fl_read(addr, tmp, n);
        crc = rbl_crc32(crc, tmp, n);
        addr += n;
        len -= n;
        if (len) rtos_delay_milliseconds(2);
    }
    return crc;
}

// Copy an image of `size` bytes: sectors 1.. from src, sector 0 from src0, sector 0 LAST.
// Returns the package CRC of the copy as read back (0 on a guard refusal).
static uint32_t copy_image(uint32_t dst, uint32_t src, uint32_t src0, uint32_t size, uint8_t *tmp)
{
    uint32_t n = (size + FL_SECTOR - 1) / FL_SECTOR;
    if (size < RBL_HDR_LEN || !fl_write_allowed(dst, n * FL_SECTOR)) return 0;
    bool ok = true;
    fl_begin();
    for (uint32_t k = 1; k < n && ok; ++k) {
        bk_wdg_reload();                       // ~300 KB of erase + write takes seconds
        fl_read(src + k * FL_SECTOR, tmp, FL_SECTOR);
        ok = fl_erase(dst + k * FL_SECTOR) && fl_write(dst + k * FL_SECTOR, tmp, FL_SECTOR);
        // An erase masks every interrupt for ~20 ms: back to back for 75 sectors the Wi-Fi
        // core starved for seconds, and the next upload on that boot lost its transmit path
        // (2 of 2 in the 0.1.18 upload soak, never on boots without a promotion).
        rtos_delay_milliseconds(FL_YIELD_MS);
    }
    if (ok) {
        fl_read(src0, tmp, FL_SECTOR);
        ok = fl_erase(dst) && fl_write(dst, tmp, FL_SECTOR);
    }
    fl_end();
    return ok ? fl_crc(dst + RBL_HDR_LEN, size - RBL_HDR_LEN, tmp) : 0;
}

// ---------------------------------------------------------------------------------------
// Boot record log (two sectors, newest valid record wins).
// ---------------------------------------------------------------------------------------
#define LOG_N (FL_SECTOR / RESCUE_REC_LEN)

static void rs_load(void)
{
    uint8_t *buf = os_malloc(FL_SECTOR);
    rescue_state_t a, b;
    uint32_t fa = 0, fb = 0;
    bool ha = false, hb = false;
    rescue_defaults(&s_rs);
    if (buf) {
        fl_read(FL_LOG_A, buf, FL_SECTOR);
        ha = rescue_scan(buf, LOG_N, &a, &fa);
        fl_read(FL_LOG_B, buf, FL_SECTOR);
        hb = rescue_scan(buf, LOG_N, &b, &fb);
        os_free(buf);
    }
    if (ha && (!hb || (int32_t)(a.seq - b.seq) > 0)) {
        s_rs = a; s_log_addr = FL_LOG_A; s_log_idx = fa;
    } else if (hb) {
        s_rs = b; s_log_addr = FL_LOG_B; s_log_idx = fb;
    } else {
        s_log_addr = FL_LOG_A; s_log_idx = fa;   // fresh (both blank, or garbage: next write rolls over)
        if (fa != 0) s_log_idx = LOG_N;
    }
}

static void rs_save(void)
{
    uint8_t rec[RESCUE_REC_LEN];
    rtos_lock_mutex(&s_rs_mtx);
    s_rs.seq++;
    rescue_encode(&s_rs, rec);
    fl_begin();
    if (s_log_idx >= LOG_N) {
        uint32_t other = s_log_addr == FL_LOG_A ? FL_LOG_B : FL_LOG_A;
        fl_erase(other);
        s_log_addr = other;
        s_log_idx = 0;
    }
    fl_write(s_log_addr + s_log_idx * RESCUE_REC_LEN, rec, RESCUE_REC_LEN);
    s_log_idx++;
    fl_end();
    rtos_unlock_mutex(&s_rs_mtx);
}

// ---------------------------------------------------------------------------------------
// Event log (core/evlog.h) in the spare sector FL_EVLOG: why the lamp rebooted or lost the
// network, readable after the fact over GET /log. Diagnostics only: the boot logic never
// reads it. Reboots by the SDK itself (a Wi-Fi core message timing out 4 times), crashes and
// the hardware watchdog leave no record of their own: the next boot's EV_BOOT record shows
// the platform's reset reason after the last record of the boot before.
// ---------------------------------------------------------------------------------------
#define EV_N (FL_SECTOR / EV_REC_LEN)

static void ev_init(void)
{
    uint8_t *buf = os_malloc(FL_SECTOR);
    s_ev_idx = EV_N;                         // unreadable: the first record starts a fresh sector
    if (buf) {
        fl_read(FL_EVLOG, buf, FL_SECTOR);
        s_ev_idx = ev_next_free(buf, EV_N);
        os_free(buf);
    }
}

static void ev_log(uint8_t cause, uint32_t arg)
{
    uint32_t ms = now_ms(), d = s_wl_disc + s_wl_bcn;
    ev_rec_t e;
    os_memset(&e, 0, sizeof(e));
    e.boot = s_boot_seq;
    e.up_s = ms / 1000u;
    e.cause = cause;
    e.reset = s_reset_reason;
    e.rssi = s_rssi;
    e.sta = (uint8_t)s_wl_last;
    e.heap = ev_sat16((uint32_t)xPortGetFreeHeapSize() / 4u);
    e.heap_min = ev_sat16((uint32_t)xPortGetMinimumEverFreeHeapSize() / 4u);
    e.gw_ago = s_gw_reply_ms ? ev_sat16((ms - s_gw_reply_ms) / 1000u) : 0xFFFFu;
    e.rx_ago = ev_sat16((ms - s_rx_ok_ms) / 1000u);
    e.disc = d > 255 ? 255 : (uint8_t)d;
    e.kicks = s_kicks > 255 ? 255 : (uint8_t)s_kicks;
    e.arg = ev_sat16(arg);
    uint8_t rec[EV_REC_LEN];
    ev_encode(&e, rec);
    rtos_lock_mutex(&s_ev_mtx);
    fl_begin();
    if (s_ev_idx >= EV_N) {
        fl_erase(FL_EVLOG);
        s_ev_idx = 0;
    }
    fl_write(FL_EVLOG + s_ev_idx * EV_REC_LEN, rec, EV_REC_LEN);
    s_ev_idx++;
    fl_end();
    rtos_unlock_mutex(&s_ev_mtx);
}

// Every reboot this firmware decides on goes through here, so the log names its cause.
static void reboot_for(uint8_t cause, uint32_t arg)
{
    ev_log(cause, arg);
    bk_reboot();
}

// First thing at boot: decide normal / safe / rescue.
static void rescue_at_boot(void)
{
    s_reset_reason = (uint8_t)bk_misc_get_start_type();
    rs_load();
    rescue_action_t a = rescue_boot(&s_rs, s_reset_reason);
    rs_save();
    if (a == RESCUE_DO_RESCUE) {
        uint8_t *tmp = os_malloc(FL_SECTOR);
        uint32_t crc = tmp ? copy_image(FL_SLOT0, FL_SLOT1, FL_SLOT1, s_rs.golden_size, tmp) : 0;
        if (crc != 0 && crc == s_rs.golden_crc) {
            fl_read(FL_SLOT1, tmp, FL_SECTOR);
            fl_erase(FL_HDRSAVE);
            fl_write(FL_HDRSAVE, tmp, FL_SECTOR);
            rescue_armed_golden(&s_rs);
            rs_save();
            bk_printf("lb100: RESCUE armed golden %08x, rebooting\r\n", (unsigned)crc);
            bk_reboot();
        }
        // Copy failed: keep the running image, but without lamp tasks.
        if (tmp) os_free(tmp);
        bk_printf("lb100: rescue copy failed (crc %08x), safe mode\r\n", (unsigned)crc);
        s_safe = true;
        return;
    }
    s_safe = a == RESCUE_SAFE;
}

// Healthy: confirm and, if this image is not golden yet, promote it.
static void confirm_and_promote(void)
{
    bool promote = rescue_healthy(&s_rs);
    fl_begin();
    rs_save();
    if (!promote) { fl_end(); return; }
    s_promoting = true;                       // set before looking at the upload flag (see ota)
    if (s_ota_busy) { s_promoting = false; fl_end(); return; }   // slot 0 is being rewritten: next boot
    uint8_t *tmp = os_malloc(FL_SECTOR);
    if (!tmp) { s_promoting = false; fl_end(); return; }
    rbl_hdr_t h;
    fl_read(FL_HDRSAVE, tmp, RBL_HDR_LEN);
    if (rbl_parse(tmp, FL_SLOT_SIZE, &h) == RBL_OK && h.pkg_crc == s_rs.run_crc) {
        uint32_t size = RBL_HDR_LEN + h.pkg_size;
        rescue_golden_lost(&s_rs);    // slot 1 is about to be overwritten
        rs_save();
        uint32_t crc = copy_image(FL_SLOT1, FL_SLOT0, FL_HDRSAVE, size, tmp);
        if (crc == s_rs.run_crc) {
            rescue_promoted(&s_rs, crc, size);
            rs_save();
            bk_printf("lb100: promoted %08x to golden\r\n", (unsigned)crc);
        }
    }
    os_free(tmp);
    fl_end();
    s_promoting = false;
}

// ---------------------------------------------------------------------------------------
// PWM
// ---------------------------------------------------------------------------------------
static void pwm_init(uint32_t period)
{
    for (int i = 0; i < CH_N; ++i) {
        bk_pwm_initialize(s_pwm_ch[i], period, 0, 0, 0);
        bk_pwm_start(s_pwm_ch[i]);
        s_duty_hw[i] = 0;
    }
}

static volatile uint32_t s_therm_pm = 1000;   // over-temperature output scale (core/thermal.h)

static void pwm_apply(const uint32_t duty[CH_N], uint32_t period)
{
    uint32_t k = s_therm_pm;
    for (int i = 0; i < CH_N; ++i) {
        uint32_t d = k >= 1000u ? duty[i] : (uint32_t)((uint64_t)duty[i] * k / 1000u);
        if (d == s_duty_hw[i]) continue;
        bk_pwm_update_param(s_pwm_ch[i], period, d, 0, 0);
        s_duty_hw[i] = d;
    }
}

// ---------------------------------------------------------------------------------------
// Board inputs (read only). The Tuya config left in flash names them: a button on P14
// (active low), an IR receiver on P9 (24-key remote) and a microphone on P23 (ADC). On this unit
// IR saw no edges with a remote and P23 read ~0 V with music playing (floating after boot):
// both look unpopulated, so the mic is not sampled (an extra SAR ADC user can also break the
// SDK's own temperature compensation, see README). The chip temperature comes from the SDK's on-die sensor (raw ADC code; ESPHome's BK7231N fit:
// degC = 156 - 0.38 * raw). It feeds the over-temperature guard (core/thermal.h): a fire
// guard with lenient limits, applied as an output scale in pwm_apply().
// ---------------------------------------------------------------------------------------
#define PIN_KEY 14
#define PIN_IR 9
#define HW_TEMP_EVERY_MS 30000      // chip temperature read interval
#define HW_TEMP_HOT_MS 5000         // read interval from TH_WATCH_C10 or while the guard acts
extern UINT32 temp_single_get_current_temperature(UINT32 *temp_value);
extern UINT32 temp_detect_is_opened_saradc(void);
static volatile uint32_t s_temp_raw, s_temp_reads, s_temp_fails, s_key_edges, s_ir_edges;
static volatile uint32_t s_ir_last_ms;
static th_t s_th;

static void key_isr(unsigned char pin) { (void)pin; s_key_edges++; }
static void ir_isr(unsigned char pin) { (void)pin; s_ir_edges++; s_ir_last_ms = rtos_get_time(); }

static int temp_c10(void);

static void hw_task(beken_thread_arg_t arg)
{
    (void)arg;
    th_init(&s_th);
    for (;;) {
        UINT32 raw = 0;
        uint32_t wait = HW_TEMP_EVERY_MS;
        if (temp_single_get_current_temperature(&raw) == 0 && raw > 0) {
            s_temp_raw = raw;
            s_temp_reads++;
            int c10 = temp_c10();
            if (th_feed(&s_th, c10)) {
                s_therm_pm = th_scale_pm(s_th.state);
                bk_printf("lb100: chip %d.%d degC, thermal state %u\r\n", c10 / 10, c10 % 10, s_th.state);
                ev_log(s_th.state == TH_CUT ? EV_TH_CUT : s_th.state == TH_DERATE ? EV_TH_DERATE : EV_TH_CLEAR,
                       (uint32_t)(c10 < 0 ? 0 : c10));
            }
            if (c10 >= TH_WATCH_C10 || s_th.state != TH_OK) wait = HW_TEMP_HOT_MS;
        } else {
            s_temp_fails++;
        }
        rtos_delay_milliseconds(wait);
    }
}

static void hw_init(void)
{
    gpio_config(PIN_KEY, GMODE_INPUT_PULLUP);
    gpio_config(PIN_IR, GMODE_INPUT_PULLUP);
    gpio_int_enable(PIN_KEY, GPIO_INT_LEVEL_FALLING, key_isr);
    gpio_int_enable(PIN_IR, GPIO_INT_LEVEL_FALLING, ir_isr);
}

static int temp_c10(void)
{
    return s_temp_raw ? 1560 - (int)(s_temp_raw * 38u) / 10 : 0;
}

// ---------------------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------------------
// bk_wlan_get_link_status is a message round trip to the Wi-Fi core thread (malloc, up to
// 5 s wait, and 4 timeouts in a row reboot the chip). It used to run for every status reply
// inside the render loop; now only the supervisor calls it, every RSSI_EVERY_S.
static void rssi_refresh(void)
{
    LinkStatusTypeDef ls;
    os_memset(&ls, 0, sizeof(ls));
    s_rssi = (s_has_ip && bk_wlan_get_link_status(&ls) == 0) ? (int8_t)ls.wifi_strength : 0;
}

static int8_t wifi_rssi(void) { return s_has_ip ? s_rssi : 0; }

static void fill_sys(lb_sys_t *sys)
{
    os_memset(sys, 0, sizeof(*sys));
    sys->uptime_s = now_ms() / 1000u;
    sys->boot_id = s_boot_id;
    sys->rssi = wifi_rssi();
    sys->reset_reason = s_reset_reason;
    sys->confirmed = (s_rs.flags & RS_CONFIRMED) ? 1 : 0;
    sys->safe_mode = s_safe ? 1 : 0;
    sys->golden = s_rs.golden_crc != 0;
    sys->stream_fps = s_fps;
    sys->default_curve = s_lamp.cfg.default_curve;
    sys->period_cnt = s_cal.period_cnt;
    const char *v = FW_VERSION;
    for (int i = 0; i < 3 && *v; ++i) {
        unsigned n = 0;
        while (*v >= '0' && *v <= '9') n = n * 10u + (unsigned)(*v++ - '0');
        sys->fw[i] = n > 255 ? 255 : (uint8_t)n;
        if (*v == '.') v++;
    }
    wifi_get_mac_address((char *)sys->mac, 2);   // CONFIG_ROLE_STA (param_config.h)
}

// ---------------------------------------------------------------------------------------
// Lamp task: UDP control + realtime, render tick, PWM. Never blocks on anything but select.
// ---------------------------------------------------------------------------------------
static int udp_bind(uint16_t port)
{
    int s = socket(AF_INET, SOCK_DGRAM, 0);
    if (s < 0) return -1;
    struct sockaddr_in a;
    os_memset(&a, 0, sizeof(a));
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(s, (struct sockaddr *)&a, sizeof(a)) < 0) {
        close(s);
        return -1;
    }
    int nb = 1;
    ioctlsocket(s, FIONBIO, &nb);
    return s;
}

static void drain_stream(int s, uint32_t *frames)
{
    static uint8_t p[LB_STREAM_MAX_LEN + 1];   // +1: a longer datagram shows as too long
    for (int i = 0; i < 16; ++i) {
        struct sockaddr_in from;
        socklen_t fl = sizeof(from);
        int n = recvfrom(s, p, sizeof(p), 0, (struct sockaddr *)&from, &fl);
        if (n < 0) break;
        if (!lb_stream_frame_ok(p, n)) continue;
        rtos_lock_mutex(&s_lamp_mtx);
        if (lamp_stream_frame(&s_lamp, from.sin_addr.s_addr, p[0], p[1], p + 2, lb_stream_frame_leds(p, n),
                              now_us()))
            (*frames)++;
        rtos_unlock_mutex(&s_lamp_mtx);
    }
}

static void drain_ctrl(int s)
{
    uint8_t p[64], o[LB_STATUS_LEN];
    for (int i = 0; i < 8; ++i) {
        struct sockaddr_in from;
        socklen_t fl = sizeof(from);
        int n = recvfrom(s, p, sizeof(p), 0, (struct sockaddr *)&from, &fl);
        if (n < 0) break;
        if (n < 4 || p[0] != LB_MAGIC) continue;   // not ours (e.g. a lamp15 broadcast)
        lamp_cmd_t c;
        bool is_status;
        uint8_t res = lb_parse_ctrl(p, n, &c, &is_status);
        rtos_lock_mutex(&s_lamp_mtx);
        int64_t t = now_us();
        if (res == LB_RES_OK && !is_status) res = lamp_cmd(&s_lamp, &c, t);
        lamp_status_t st;
        lamp_status(&s_lamp, t, &st);
        rtos_unlock_mutex(&s_lamp_mtx);
        if (is_status || p[3] != 0) {
            lb_sys_t sys;
            fill_sys(&sys);
            int len = lb_build_status(o, p[3], res, &st, &sys);
            sendto(s, o, len, 0, (struct sockaddr *)&from, fl);
        }
    }
}

static void lamp_task(beken_thread_arg_t arg)
{
    (void)arg;
    int ss, sc;
    while ((ss = udp_bind(LB_STREAM_PORT)) < 0) rtos_delay_milliseconds(500);
    while ((sc = udp_bind(LB_CTRL_PORT)) < 0) rtos_delay_milliseconds(500);
    uint32_t frames = 0, fps_t0 = now_ms(), t_prev = 0;
    bool more = true, was_more = false;
    for (;;) {
        fd_set rf;
        FD_ZERO(&rf);
        int mx = -1;
        if (ss >= 0) { FD_SET(ss, &rf); mx = ss; }
        if (sc >= 0) { FD_SET(sc, &rf); if (sc > mx) mx = sc; }
        struct timeval tv = {0, (more ? TICK_ACTIVE_MS : TICK_IDLE_MS) * 1000};
        int n = mx >= 0 ? select(mx + 1, &rf, NULL, NULL, &tv) : (rtos_delay_milliseconds(TICK_ACTIVE_MS), 0);
        if (n > 0) {
            if (ss >= 0 && FD_ISSET(ss, &rf)) drain_stream(ss, &frames);
            if (sc >= 0 && FD_ISSET(sc, &rf)) drain_ctrl(sc);
        }
        uint32_t duty[CH_N];
        uint32_t t_tick = now_ms();
        if (was_more) {
            static const uint8_t lim[4] = {6, 10, 20, 50};
            uint32_t g = t_tick - t_prev;
            s_tk_n++;
            s_tk_ms += g;
            if (g > s_tk_max) s_tk_max = g;
            for (int i = 0; i < 4; ++i) if (g > lim[i]) s_tk_gt[i]++;
        }
        t_prev = t_tick;
        rtos_lock_mutex(&s_lamp_mtx);
        more = lamp_tick(&s_lamp, now_us(), duty);
        rtos_unlock_mutex(&s_lamp_mtx);
        pwm_apply(duty, s_cal.period_cnt);
        uint32_t ms = now_ms();
        if (ms - t_tick > s_pwm_max) s_pwm_max = ms - t_tick;
        was_more = more;
        s_lamp_alive_ms = ms;
        if (ms - fps_t0 >= 1000) {
            s_fps = frames > 255 ? 255 : (uint8_t)frames;
            frames = 0;
            fps_t0 = ms;
        }
    }
}

// ---------------------------------------------------------------------------------------
// HTTP (port 80): /info, /calib, /ota, /reboot. One connection at a time, no keep-alive.
// ---------------------------------------------------------------------------------------
static void http_send(int fd, const char *status, const char *type, const char *body)
{
    char h[160];
    int bl = (int)strlen(body);
    int n = snprintf(h, sizeof(h), "HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %d\r\nConnection: close\r\n\r\n",
                     status, type, bl);
    send(fd, h, n, 0);
    if (bl) send(fd, body, bl, 0);
}

static bool q_int(const char *q, const char *key, int *out)
{
    size_t kl = strlen(key);
    for (const char *p = q; p && *p;) {
        if (!strncmp(p, key, kl) && p[kl] == '=') {
            *out = atoi(p + kl + 1);
            return true;
        }
        p = strchr(p, '&');
        if (p) p++;
    }
    return false;
}

static int json_info(char *b, int cap)
{
    lamp_status_t st;
    rtos_lock_mutex(&s_lamp_mtx);
    lamp_status(&s_lamp, now_us(), &st);
    rtos_unlock_mutex(&s_lamp_mtx);
    lb_sys_t sys;
    fill_sys(&sys);
    // Read-only MAC / GTK state for diagnosing broadcast loss without UART.
    // dbg_phy (0xC000055C, bit 1) and tx_bw (0xC0000310, bit 7) are set by hal_machw_init()
    // and dropped to 0 if rwnxl_violence_reset_patch() runs after a flash interrupt blackout.
    uint32_t mac_rx = 0, mac_c1 = 0, mac_dbg = 0, mac_bw = 0;
    uint32_t gtk_v = 0, gtk_mask = 0, gtk_ki = 0, gtk_hw = 0, gtk_ci = 0;
    uint32_t gtk_pn_lo = 0, gtk_pn_hi = 0;
    VIF_INF_PTR v = rwm_mgmt_vif_type2ptr(VIF_STA);
    if (v && v->active) {
        mac_rx = *(const volatile uint32_t *)0xC0000060u;
        mac_c1 = *(const volatile uint32_t *)0xC000004Cu;
        mac_dbg = *(const volatile uint32_t *)0xC000055Cu;
        mac_bw = *(const volatile uint32_t *)0xC0000310u;
        for (uint32_t i = 0; i < 4; ++i)
            if (v->key_info[i].valid) gtk_mask |= (1u << i);
        struct key_info_tag *k = v->default_key;
        if (k) {
            gtk_v = k->valid ? 1u : 0u;
            gtk_ki = k->key_idx;
            gtk_hw = k->hw_key_idx;
            gtk_ci = k->cipher;
            uint64_t pn = k->rx_pn[0];
            gtk_pn_lo = (uint32_t)pn;
            gtk_pn_hi = (uint32_t)(pn >> 32);
        }
    }
    return snprintf(b, cap,
        "{\"fw\":\"" FW_VERSION "\",\"uptime_s\":%u,\"boot_id\":%u,\"reset\":%u,\"rssi\":%d,"
        "\"rescue\":{\"confirmed\":%d,\"safe\":%d,\"run_crc\":%u,\"golden_crc\":%u,\"unhealthy\":%u,\"trial_boots\":%u},"
        "\"lamp\":{\"on\":%d,\"base\":%u,\"pm_set\":%u,\"pm_cur\":%d,\"ct_set\":%u,\"ct_cur\":%d,"
        "\"rgb\":[%u,%u,%u],\"fx\":%u,\"fading\":%d,\"cmd_gen\":%u},"
        "\"stream\":{\"live\":%d,\"src\":%u,\"kind\":%u,\"fps\":%u,\"frames\":%u,\"ignored_src\":%u,\"preempts\":%u},"
        "\"pwm\":{\"period\":%u,\"duty\":[%u,%u,%u,%u,%u],\"limited\":%d},"
        "\"heap\":{\"free\":%u,\"min\":%u},"
        "\"hw\":{\"temp_raw\":%u,\"temp_c10\":%d,\"temp_reads\":%u,\"temp_fails\":%u,\"key\":%u,\"key_edges\":%u,"
        "\"ir\":%u,\"ir_edges\":%u,\"ir_ago_ms\":%u,\"therm\":%u,\"therm_pm\":%u,\"temp_max_c10\":%d,"
        "\"therm_trips\":%u,\"temp_invalid\":%u},"
        "\"link\":{\"gw_sent\":%u,\"gw_replies\":%u,\"gw_ago_ms\":%u,\"rx_ago_ms\":%u,\"disc\":%u,\"bcn_lost\":%u,"
        "\"conn\":%u,\"got_ip\":%u,\"fail\":%u,\"last_evt\":%u,\"kicks\":%u,\"rejoins\":%u,\"garps\":%u,\"announces\":%u,\"arp_rx\":%u,\"tdet_open\":%u,\"boot_seq\":%u,\"ev_idx\":%u,"
        "\"lwip_mem\":[%u,%u,%u],"
        "\"mac\":[%u,%u,%u,%u],\"gtk\":[%u,%u,%u,%u,%u,%u,%u],"
        "\"mac_resets\":%u,\"mac_resets_own\":%u,\"mac_reset_ago_ms\":%u,\"rx_fifo_ovf\":%u,\"phy_err\":%u,\"phy_underrun\":%u,"
        "\"bc_rx\":%u,\"bc_ago_ms\":%u,\"echo_rx\":%u,\"pn_fix\":%u,\"pn_fix_ago_ms\":%u,\"pn_bad\":[%u,%u]},"
        "\"tick\":{\"n\":%u,\"ms\":%u,\"max\":%u,\"gt6\":%u,\"gt10\":%u,\"gt20\":%u,\"gt50\":%u,\"work_max\":%u}}",
        (unsigned)sys.uptime_s, (unsigned)s_boot_id, s_reset_reason, sys.rssi,
        sys.confirmed, sys.safe_mode, (unsigned)s_rs.run_crc, (unsigned)s_rs.golden_crc, s_rs.unhealthy, s_rs.trial_boots,
        st.on, st.base, st.pm_set, (int)(st.pm_cur + 0.5f), st.ct_set, (int)(st.ct_cur + 0.5f),
        st.rgb_set[0], st.rgb_set[1], st.rgb_set[2], st.fx, st.fading, (unsigned)st.cmd_gen,
        st.stream_live, (unsigned)st.stream_src, st.stream_kind, s_fps, (unsigned)st.frames, (unsigned)st.ignored_src,
        (unsigned)st.preempts, (unsigned)s_cal.period_cnt,
        (unsigned)st.duty[0], (unsigned)st.duty[1], (unsigned)st.duty[2], (unsigned)st.duty[3], (unsigned)st.duty[4],
        st.limited, (unsigned)xPortGetFreeHeapSize(), (unsigned)xPortGetMinimumEverFreeHeapSize(),
        (unsigned)s_temp_raw, temp_c10(), (unsigned)s_temp_reads, (unsigned)s_temp_fails,
        (unsigned)(gpio_input(PIN_KEY) ? 1 : 0), (unsigned)s_key_edges, (unsigned)(gpio_input(PIN_IR) ? 1 : 0),
        (unsigned)s_ir_edges, (unsigned)(s_ir_last_ms ? now_ms() - s_ir_last_ms : 0),
        (unsigned)s_th.state, (unsigned)s_therm_pm, (int)s_th.max_c10, (unsigned)s_th.trips, (unsigned)s_th.invalid,
        (unsigned)s_gw_sent, (unsigned)s_gw_replies, (unsigned)(s_gw_reply_ms ? now_ms() - s_gw_reply_ms : 0),
        (unsigned)(now_ms() - s_rx_ok_ms), (unsigned)s_wl_disc, (unsigned)s_wl_bcn, (unsigned)s_wl_conn,
        (unsigned)s_wl_ip, (unsigned)s_wl_fail, (unsigned)s_wl_last, (unsigned)s_kicks, (unsigned)s_rejoins, (unsigned)s_garps, (unsigned)s_announces, (unsigned)lwip_stats.etharp.recv,
        (unsigned)temp_detect_is_opened_saradc(), (unsigned)s_boot_seq, (unsigned)s_ev_idx,
        // lwIP's own 16 KB heap (MEM_SIZE): every received frame is allocated here, so an
        // exhausted one is deaf to everything. Used, peak, failed allocations.
        (unsigned)lwip_stats.mem.used, (unsigned)lwip_stats.mem.max, (unsigned)lwip_stats.mem.err,
        (unsigned)mac_rx, (unsigned)mac_c1, (unsigned)mac_dbg, (unsigned)mac_bw,
        (unsigned)gtk_v, (unsigned)gtk_mask, (unsigned)gtk_ki, (unsigned)gtk_hw, (unsigned)gtk_ci,
        (unsigned)gtk_pn_lo, (unsigned)gtk_pn_hi,
        // LMAC soft resets (all, and those caused by our own station starts), and the LMAC's
        // own error counters (u8, the SDK resets the modem and the count at 20).
        (unsigned)s_mac_resets, (unsigned)s_mac_resets_own, (unsigned)(s_mac_reset_ms ? since_ms(now_ms(), s_mac_reset_ms) : 0),
        (unsigned)rx_fifo_over_flow_count, (unsigned)phy_error_count, (unsigned)phy_interface_underrun_count,
        // Group-addressed frames reaching lwIP: count, ms since the last one (0: none yet), and
        // our own broadcasts relayed back by the access point.
        (unsigned)s_bc_rx, (unsigned)(s_bc_ms ? since_ms(now_ms(), s_bc_ms) : 0), (unsigned)s_echo_rx,
        (unsigned)s_pn_fix, (unsigned)(s_pn_fix_ms ? since_ms(now_ms(), s_pn_fix_ms) : 0),
        (unsigned)(uint32_t)s_pn_bad, (unsigned)(uint32_t)(s_pn_bad >> 32),
        (unsigned)s_tk_n, (unsigned)s_tk_ms, (unsigned)s_tk_max, (unsigned)s_tk_gt[0], (unsigned)s_tk_gt[1],
        (unsigned)s_tk_gt[2], (unsigned)s_tk_gt[3], (unsigned)s_pwm_max);
}

static int json_calib(char *b, int cap)
{
    const color_cal_t *c = &s_cal;
    return snprintf(b, cap,
        "{\"period\":%u,\"d0\":[%u,%u,%u,%u,%u],\"cap\":[%u,%u,%u,%u,%u],\"total_cap\":%u,\"floor\":%u,"
        "\"split_on\":%u,\"split_off\":%u,\"gamma\":%u,\"wb\":[%u,%u,%u],\"lum_cw\":%u,\"lum_ww\":%u,"
        "\"cold_k\":%u,\"warm_k\":%u,\"lum_norm\":%u,\"knee_lo\":%u,\"knee_hi\":%u,\"blend\":%u,\"blend_k\":%u,"
        "\"blend_gain\":%u,\"dither\":%u,\"dither_floor\":%u,\"dither_max\":%u,\"stream_max\":%u,\"stream_tau\":%u}",
        (unsigned)c->period_cnt, c->d0_cnt[0], c->d0_cnt[1], c->d0_cnt[2], c->d0_cnt[3], c->d0_cnt[4],
        c->cap_pm[0], c->cap_pm[1], c->cap_pm[2], c->cap_pm[3], c->cap_pm[4], c->total_cap_pm, c->floor_cnt,
        c->split_on_cnt, c->split_off_cnt, c->gamma_c, c->wb_m[0], c->wb_m[1], c->wb_m[2], c->lum_cw_m, c->lum_ww_m,
        c->cold_k, c->warm_k, c->lum_norm, c->knee_lo_pm, c->knee_hi_pm, c->blend_pm, c->blend_k, c->blend_gain_m,
        s_lamp.quant.cfg.dither, s_lamp.quant.cfg.floor_q8, s_lamp.quant.cfg.dither_max,
        s_lamp.cfg.stream_max_pm, s_lamp.cfg.stream_tau_ms);
}

// POST /calib?d0_r=40&wb_b=900&... (RAM only, like lamp15: the client pushes after a reboot).
static void calib_apply(const char *q)
{
    static const char *const ch[CH_N] = {"r", "g", "b", "cw", "ww"};
    color_cal_t c = s_cal;
    int v;
    char k[16];
    for (int i = 0; i < CH_N; ++i) {
        snprintf(k, sizeof(k), "d0_%s", ch[i]);
        if (q_int(q, k, &v)) c.d0_cnt[i] = (uint16_t)v;
        snprintf(k, sizeof(k), "cap_%s", ch[i]);
        if (q_int(q, k, &v)) c.cap_pm[i] = (uint16_t)v;
    }
    for (int i = 0; i < 3; ++i) {
        snprintf(k, sizeof(k), "wb_%s", ch[i]);
        if (q_int(q, k, &v)) c.wb_m[i] = (uint16_t)v;
    }
    if (q_int(q, "total_cap", &v)) c.total_cap_pm = (uint16_t)v;
    if (q_int(q, "floor", &v)) c.floor_cnt = (uint16_t)v;
    if (q_int(q, "split_on", &v)) c.split_on_cnt = (uint16_t)v;
    if (q_int(q, "split_off", &v)) c.split_off_cnt = (uint16_t)v;
    if (q_int(q, "gamma", &v)) c.gamma_c = (uint16_t)v;
    if (q_int(q, "lum_cw", &v)) c.lum_cw_m = (uint16_t)v;
    if (q_int(q, "lum_ww", &v)) c.lum_ww_m = (uint16_t)v;
    if (q_int(q, "cold_k", &v)) c.cold_k = (uint16_t)v;
    if (q_int(q, "warm_k", &v)) c.warm_k = (uint16_t)v;
    if (q_int(q, "lum_norm", &v)) c.lum_norm = (uint8_t)(v != 0);
    if (q_int(q, "knee_lo", &v)) c.knee_lo_pm = (uint16_t)v;
    if (q_int(q, "knee_hi", &v)) c.knee_hi_pm = (uint16_t)v;
    if (q_int(q, "blend", &v)) c.blend_pm = (uint16_t)v;
    if (q_int(q, "blend_k", &v)) c.blend_k = (uint16_t)v;
    if (q_int(q, "blend_gain", &v)) c.blend_gain_m = (uint16_t)v;
    bool period_changed = q_int(q, "period", &v) && (uint32_t)v != s_cal.period_cnt;
    if (period_changed) c.period_cnt = (uint32_t)v;
    color_cal_sanitize(&c);
    rtos_lock_mutex(&s_lamp_mtx);
    s_cal = c;
    lamp_set_cal(&s_lamp, &s_cal);
    if (q_int(q, "dither", &v)) s_lamp.quant.cfg.dither = (uint8_t)(v != 0);
    if (q_int(q, "dither_floor", &v)) s_lamp.quant.cfg.floor_q8 = (uint8_t)(v < 0 ? 0 : (v > 128 ? 128 : v));
    if (q_int(q, "dither_max", &v)) s_lamp.quant.cfg.dither_max = (uint16_t)(v < 0 ? 0 : (v > 20000 ? 20000 : v));
    if (q_int(q, "stream_max", &v)) s_lamp.cfg.stream_max_pm = (uint16_t)(v < 0 ? 0 : (v > 1000 ? 1000 : v));
    if (q_int(q, "stream_tau", &v)) s_lamp.cfg.stream_tau_ms = (uint16_t)(v < 0 ? 0 : (v > 2000 ? 2000 : v));
    if (q_int(q, "prefer", &v)) {
        // prefer is given as a dotted quad in the query: prefer=a.b.c.d
        const char *p = strstr(q, "prefer=");
        char ip[16];
        uint32_t a;
        int i = 0;
        for (p += 7; *p && *p != '&' && i < 15; ++p) ip[i++] = *p;
        ip[i] = 0;
        if (stream_arb_parse_ip(ip, &a)) lamp_set_prefer(&s_lamp, a);
    }
    if (period_changed) {
        // The end value of every channel changes with the period.
        for (int i = 0; i < CH_N; ++i) s_duty_hw[i] = 0xFFFFFFFFu;
    }
    rtos_unlock_mutex(&s_lamp_mtx);
}

// POST /ota (body: RBL or Tuya UG). ?window=all lets the image span both slots (revert to
// OpenBeken; the golden image is lost). Returns NULL on success, else an error text.
static uint32_t s_ota_got;                    // bytes of the last upload received (event log)

static const char *ota_receive(int fd, int len, bool window_all, const char *pre, int pre_n)
{
    uint32_t window = window_all ? FL_OBK_WINDOW : FL_SLOT_SIZE;
    uint8_t *sec0 = os_malloc(FL_SECTOR), *sec = os_malloc(FL_SECTOR), *chunk = os_malloc(1024);
    const char *err = NULL;
    uint32_t got = 0, idx = 0, crc = 0, want = 0, skip = 0;
    rbl_hdr_t h;
    bool hdr_ok = false;
    if (!sec0 || !sec || !chunk) { err = "no memory"; goto out; }
    s_ota_busy = true;                        // set before looking at the promote flag
    if (s_promoting) { err = "busy (promoting the golden image), retry in a minute"; goto out; }
    fl_begin();
    while (got + skip < (uint32_t)len && !err) {
        int n;
        if (pre_n > 0) {
            n = pre_n > 1024 ? 1024 : pre_n;
            os_memcpy(chunk, pre, n);
            pre += n;
            pre_n -= n;
        } else {
            n = recv(fd, chunk, 1024, 0);
            if (n <= 0) { err = "receive failed"; break; }
        }
        uint8_t *p = chunk;
        if (got == 0 && skip == 0 && n >= 4 && p[0] == 0x55 && p[1] == 0xAA && p[2] == 0x55 && p[3] == 0xAA) {
            if (n < 32) { err = "short UG header"; break; }
            p += 32; n -= 32; skip = 32;        // Tuya UG wrapper
        }
        for (int i = 0; i < n && !err; ++i) {
            uint8_t b = p[i];
            uint32_t pos = got++;
            uint8_t *dst = idx == 0 ? sec0 : sec;
            dst[pos % FL_SECTOR] = b;
            if (pos >= RBL_HDR_LEN && hdr_ok && pos < want) crc = rbl_crc32(crc, &b, 1);
            if (pos == RBL_HDR_LEN - 1) {
                int r = rbl_parse(sec0, window, &h);
                if (r != RBL_OK) { err = "bad RBL header"; break; }
                want = RBL_HDR_LEN + h.pkg_size;
                if ((uint32_t)len - skip != want) { err = "length does not match the RBL header"; break; }
                hdr_ok = true;
                if (window_all || want > FL_SLOT_SIZE) {
                    rescue_golden_lost(&s_rs);
                    rs_save();
                }
                // Erase the body sectors now, before the bulk of the stream: a sector erase
                // runs with every interrupt masked (~20 ms, the SDK's flash_erase_sector), and
                // done per sector mid-stream that blacked the Wi-Fi out ~7 times a second at
                // 30 KB/s. Here TCP just waits on a full window. Sector 0 (the header) stays
                // last, as before: nothing is armed until the image is complete and verified.
                for (uint32_t k = 1; k * FL_SECTOR < want && !err; ++k) {
                    if (!fl_erase(FL_SLOT0 + k * FL_SECTOR)) err = "flash guard";
                    rtos_delay_milliseconds(FL_YIELD_MS);   // let the Wi-Fi core and lwIP run
                }
            }
            bool sector_full = (got % FL_SECTOR) == 0;
            bool last = hdr_ok && got == want;
            if ((sector_full || last) && idx > 0) {
                // Body sectors (idx > 0) start at byte 4096, long after the header (byte 96)
                // was checked and the body erased above.
                uint32_t a = FL_SLOT0 + idx * FL_SECTOR;
                if (!hdr_ok || !fl_write(a, sec, sector_full ? FL_SECTOR : got % FL_SECTOR)) err = "flash guard";
            }
            if (sector_full) idx++;
        }
        // As OpenBeken: yield after every recv chunk, including right after a sector write.
        if (!err) rtos_delay_milliseconds(10);
    }
    if (!err && (!hdr_ok || got != want)) err = "incomplete image";
    if (!err && crc != h.pkg_crc) err = "package CRC mismatch";
    if (!err) {
        // Read the body back from flash: only what is really there may be armed.
        uint32_t first = want < FL_SECTOR ? want : FL_SECTOR;
        uint32_t back = rbl_crc32(0, sec0 + RBL_HDR_LEN, first - RBL_HDR_LEN);
        uint32_t a = FL_SLOT0 + FL_SECTOR, left = want - first;
        while (left) {
            uint32_t k = left > FL_SECTOR ? FL_SECTOR : left;
            fl_read(a, sec, k);
            back = rbl_crc32(back, sec, k);
            a += k;
            left -= k;
            if (left) rtos_delay_milliseconds(2);
        }
        if (back != h.pkg_crc) err = "flash read-back CRC mismatch";
    }
    if (!err) {
        // Complete and verified: keep a copy of the header sector, then arm (header LAST).
        if (want < FL_SECTOR) os_memset(sec0 + want, 0xFF, FL_SECTOR - want);
        if (!fl_erase(FL_HDRSAVE) || !fl_write(FL_HDRSAVE, sec0, FL_SECTOR) || !fl_erase(FL_SLOT0) ||
            !fl_write(FL_SLOT0, sec0, FL_SECTOR)) {
            err = "flash guard";
        } else {
            fl_read(FL_SLOT0, sec, FL_SECTOR);
            rbl_hdr_t back;
            if (memcmp(sec, sec0, FL_SECTOR) != 0 || rbl_parse(sec, window, &back) != RBL_OK ||
                back.pkg_crc != h.pkg_crc) {
                err = "header read-back failed";
                fl_erase(FL_SLOT0);           // disarm: nothing half-checked may be installed
            } else {
                rescue_staged(&s_rs, h.pkg_crc);
                rs_save();
            }
        }
    }
    fl_end();
out:
    s_ota_got = got;
    if (sec0) os_free(sec0);
    if (sec) os_free(sec);
    if (chunk) os_free(chunk);
    return err;
}

// GET /log: the event log, oldest first, one record per line (README "Event log").
static void http_log(int fd)
{
    static const char hd[] = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n"
                              "# boot up_s cause reset rssi sta heap heap_min gw_ago rx_ago disc kicks arg\n";
    send(fd, hd, sizeof(hd) - 1, 0);
    uint8_t r[EV_REC_LEN];
    char line[96];
    ev_rec_t e;
    for (uint32_t i = 0; i < EV_N; ++i) {
        fl_read(FL_EVLOG + i * EV_REC_LEN, r, EV_REC_LEN);
        if (!ev_decode(r, &e)) continue;
        int n = snprintf(line, sizeof(line), "%u %u %u %u %d %u %u %u %u %u %u %u %u\n", (unsigned)e.boot,
                         (unsigned)e.up_s, e.cause, e.reset, e.rssi, e.sta, e.heap * 4u, e.heap_min * 4u, e.gw_ago,
                         e.rx_ago, e.disc, e.kicks, e.arg);
        send(fd, line, n, 0);
    }
}

static void wifi_start_sta(void);

static void http_handle(int fd)
{
    char req[1024];
    int n = 0;
    char *body = NULL;
    while (n < (int)sizeof(req) - 1) {
        int r = recv(fd, req + n, sizeof(req) - 1 - n, 0);
        if (r <= 0) return;
        n += r;
        req[n] = 0;
        body = strstr(req, "\r\n\r\n");
        if (body) { body += 4; break; }
    }
    if (!body) return;
    char method[8] = {0}, path[160] = {0};
    sscanf(req, "%7s %159s", method, path);
    char *q = strchr(path, '?');
    if (q) *q++ = 0;
    int clen = 0;
    char *cl = strstr(req, "Content-Length:");
    if (!cl) cl = strstr(req, "content-length:");
    if (cl) clen = atoi(cl + 15);
    static char out[2400];
    bool post = !strcmp(method, "POST");
    if (!strcmp(path, "/info")) {
        json_info(out, sizeof(out));
        http_send(fd, "200 OK", "application/json", out);
    } else if (!strcmp(path, "/calib")) {
        if (post && q) calib_apply(q);
        json_calib(out, sizeof(out));
        http_send(fd, "200 OK", "application/json", out);
    } else if (post && !strcmp(path, "/ota")) {
        int all = 0;
        if (q) q_int(q, "window_all", &all);
        if (clen <= RBL_HDR_LEN) { http_send(fd, "400 Bad Request", "text/plain", "Content-Length required\n"); return; }
        struct timeval tv = {OTA_RECV_TIMEOUT_S, 0};
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        const char *err = ota_receive(fd, clen, all != 0, body, n - (int)(body - req));
        if (err) {
            http_send(fd, "400 Bad Request", "text/plain", err);
            // A receive that stalls usually means the Wi-Fi transmit path died mid-upload
            // (the lamp still hears broadcasts, so the RX watchdog stays quiet). Nothing is
            // armed after a failed receive, so a reboot is safe and ends the deaf period.
            // Keep s_ota_busy set across the drain so the supervisor cannot race with a
            // station restart (EV_GW_KICK) right before reboot_for(EV_OTA_FAIL).
            if (!strcmp(err, "receive failed")) {
                bk_printf("lb100: OTA receive failed, rebooting\r\n");
                rtos_delay_milliseconds(300);
                reboot_for(EV_OTA_FAIL, s_ota_got / 1024u);
            }
            s_ota_busy = false;
            return;
        }
        http_send(fd, "200 OK", "text/plain", "armed; rebooting\n");
        rtos_delay_milliseconds(500);
        reboot_for(EV_OTA_ARMED, s_ota_got / 1024u);
    } else if (post && !strcmp(path, "/rejoin")) {
        s_rejoin_req = true;                  // the supervisor restarts the station
        http_send(fd, "200 OK", "text/plain", "rejoining\n");
    } else if (post && !strcmp(path, "/reboot")) {
        http_send(fd, "200 OK", "text/plain", "rebooting\n");
        rtos_delay_milliseconds(300);
        reboot_for(EV_HTTP_REBOOT, 0);
    } else if (!strcmp(path, "/log")) {
        http_log(fd);
    } else {
        http_send(fd, "404 Not Found", "text/plain", "/info /log /calib /ota /reboot\n");
    }
}

static void http_task(beken_thread_arg_t arg)
{
    (void)arg;
    int ls;
    for (;;) {
        ls = socket(AF_INET, SOCK_STREAM, 0);
        struct sockaddr_in a;
        os_memset(&a, 0, sizeof(a));
        a.sin_family = AF_INET;
        a.sin_port = htons(80);
        a.sin_addr.s_addr = htonl(INADDR_ANY);
        if (ls >= 0 && bind(ls, (struct sockaddr *)&a, sizeof(a)) == 0 && listen(ls, 2) == 0) break;
        if (ls >= 0) close(ls);
        rtos_delay_milliseconds(1000);
    }
    s_http_ok = true;
    for (;;) {
        int fd = accept(ls, NULL, NULL);
        if (fd < 0) { rtos_delay_milliseconds(10); continue; }
        struct timeval tv = {5, 0};
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        http_handle(fd);
        close(fd);
    }
}

// ---------------------------------------------------------------------------------------
// Wi-Fi: station with modem sleep OFF (no DTIM power save on the latency path).
// The station state is polled (supervisor): the SDK's status callback reports GOT_IP only
// for a DHCP lease, never for a static address, and a missed event must not keep a trial
// image from confirming.
// ---------------------------------------------------------------------------------------
static bool wifi_poll_ip(void)
{
    rw_evt_type st = mhdr_get_station_status();
    return st == RW_EVT_STA_GOT_IP || (LB_STATIC_IP[0] && st == RW_EVT_STA_CONNECTED);
}

// The SDK's Wi-Fi status callback (core, supplicant and tcpip threads): count only. The
// event code is a u32 or an enum behind the pointer; its low byte (little-endian) is it.
static void wifi_evt(void *ctxt)
{
    uint8_t e = ctxt ? *(const uint8_t *)ctxt : 0xFF;
    s_wl_last = e;
    if (e == RW_EVT_STA_DISCONNECTED) s_wl_disc++;
    else if (e == RW_EVT_STA_BEACON_LOSE) s_wl_bcn++;
    else if (e == RW_EVT_STA_CONNECTED) s_wl_conn++;
    else if (e == RW_EVT_STA_GOT_IP) s_wl_ip++;
    else if (e == RW_EVT_STA_PASSWORD_WRONG || e == RW_EVT_STA_NO_AP_FOUND || e == RW_EVT_STA_ASSOC_FULL ||
             e == RW_EVT_STA_CONNECT_FAILED) s_wl_fail++;
}

static void wifi_start_sta(void)
{
    network_InitTypeDef_st w;
    os_memset(&w, 0, sizeof(w));
    w.wifi_mode = STATION;
    os_strncpy(w.wifi_ssid, LB_WIFI_SSID, sizeof(w.wifi_ssid) - 1);
    os_strncpy(w.wifi_key, LB_WIFI_KEY, sizeof(w.wifi_key) - 1);
    if (LB_STATIC_IP[0]) {
        w.dhcp_mode = DHCP_DISABLE;
        os_strncpy(w.local_ip_addr, LB_STATIC_IP, sizeof(w.local_ip_addr) - 1);
        os_strncpy(w.net_mask, LB_STATIC_MASK, sizeof(w.net_mask) - 1);
        os_strncpy(w.gateway_ip_addr, LB_STATIC_GW, sizeof(w.gateway_ip_addr) - 1);
        os_strncpy(w.dns_server_ip_addr, LB_STATIC_DNS, sizeof(w.dns_server_ip_addr) - 1);
    } else {
        w.dhcp_mode = DHCP_CLIENT;
    }
    w.wifi_retry_interval = 100;
    s_sta_start_ms = rtos_get_time() | 1u;   // bk_wlan_start_sta resets the MAC: count it as ours
    bk_wlan_start(&w);
    bk_wlan_dtim_rf_ps_mode_disable();
}

static void wifi_start_ap(void)
{
    bk_wlan_stop(STATION);                  // else role launch queues the AP behind it
    network_InitTypeDef_st w;
    os_memset(&w, 0, sizeof(w));
    w.wifi_mode = SOFT_AP;
    w.dhcp_mode = DHCP_SERVER;
    os_strncpy(w.wifi_ssid, LB_AP_SSID, sizeof(w.wifi_ssid) - 1);
    os_strncpy(w.wifi_key, LB_AP_KEY, sizeof(w.wifi_key) - 1);
    os_strcpy(w.local_ip_addr, "192.168.4.1");
    os_strcpy(w.net_mask, "255.255.255.0");
    os_strcpy(w.gateway_ip_addr, "192.168.4.1");
    os_strcpy(w.dns_server_ip_addr, "192.168.4.1");
    w.wifi_retry_interval = 100;
    s_sta_start_ms = rtos_get_time() | 1u;
    bk_wlan_start(&w);
}

// ---------------------------------------------------------------------------------------
// Supervisor: confirm/promote, trial Wi-Fi check, rescue AP, watchdog, beacon.
// ---------------------------------------------------------------------------------------
// Receive liveness: the station can report GOT_IP while its receive path is dead (seen
// after a fast upload: no ARP answers, no events). Every received IPv4 or ARP packet counts.
static uint32_t rx_count(void)
{
    return (uint32_t)lwip_stats.ip.recv + (uint32_t)lwip_stats.etharp.recv;
}

// Gratuitous ARP: the lamp announces its own address every GARP_EVERY_S. Its broadcast
// reception could stop (2026-12-08, a poisoned group replay counter: pn_guard) while
// unicast keeps working; hosts whose ARP entry then expired asked by broadcast and lost
// the lamp. A host that talks to the lamp keeps
// its entry fresh from these announcements and never needs to ask.
extern void *net_get_sta_handle(void);

// ---------------------------------------------------------------------------------------
// Link diagnostics below lwIP (read only, RAM counters, no flash).
//
// MAC resets: the closed LMAC (librwnx.a, hal_machw_gen_handler) answers an RX FIFO
// overflow, a dead TX DMA on any AC, a dead beacon TX DMA or a dead RX header DMA with
// hal_assert_rec() -> rwnxl_reset_handle(): a full soft reset of the MAC (registers backed
// up and restored, RX/TX descriptor rings rebuilt, pending TX confirmations flushed) while
// the association stays up. Nothing tells the application. Every such reset calls the open
// rwxl_reset_patch() (driver/rw_pub/rw_platf_pub.c), linked by --wrap (build.sh writes
// components.mk), so it can be counted here. bk_wlan_start_sta() also resets the MAC, so
// the resets inside the window of our own station (re)starts are counted apart.
//
// Group-addressed frames: every IPv4/ARP frame lwIP gets passes netif->input; the hook
// counts frames whose destination MAC is broadcast or multicast before handing them on,
// so a lamp that stopped receiving broadcasts shows it in seconds (bc_ago_ms).
// ---------------------------------------------------------------------------------------
void __real_rwxl_reset_patch(void);
#define MAC_RESET_OWN_MS 8000                   // a station start resets the MAC within this

// Runs inside rwnxl_reset_handle with FIQ and IRQ masked: counters only.
void __wrap_rwxl_reset_patch(void)
{
    s_mac_resets++;
    if (s_sta_start_ms && since_ms(rtos_get_time(), s_sta_start_ms) < MAC_RESET_OWN_MS) s_mac_resets_own++;
    __real_rwxl_reset_patch();
}

static netif_input_fn s_netif_input_orig;

static err_t lb_netif_input(struct pbuf *p, struct netif *inp)
{
    if (p && p->len >= 14) {
        const uint8_t *e = (const uint8_t *)p->payload;
        if (e[0] & 1) {                            // group bit of the destination MAC
            if (inp && os_memcmp(e + 6, inp->hwaddr, 6) == 0) {
                s_echo_rx++;                       // our own GARP/announce relayed back by the AP
            } else {
                s_bc_rx++;
                s_bc_ms = rtos_get_time() | 1u;
            }
        }
    }
    return s_netif_input_orig(p, inp);
}

// (Re)install the hook on the station netif (the SDK may set netif->input again on a
// restart). Called from the supervisor.
static void netif_hook_check(void)
{
    struct netif *n = (struct netif *)net_get_sta_handle();
    if (!n || !n->input || n->input == lb_netif_input) return;
    s_netif_input_orig = n->input;
    n->input = lb_netif_input;                      // one aligned word store: atomic on ARM9
}

// Announce: the lamp's status frame, unsolicited (seq 0), broadcast to LB_ANNOUNCE_PORT
// with the GARP. The lamp's broadcast transmit works when its broadcast reception does not,
// so Lugn finds it by MAC wherever DHCP put it without having to ask.
extern void *net_get_sta_handle(void);
static int s_ann_sock = -1;

static void announce(void)
{
    if (s_ann_sock < 0) {
        s_ann_sock = socket(AF_INET, SOCK_DGRAM, 0);
        if (s_ann_sock < 0) return;
        int on = 1;
        setsockopt(s_ann_sock, SOL_SOCKET, SO_BROADCAST, &on, sizeof(on));
    }
    lamp_status_t st;
    rtos_lock_mutex(&s_lamp_mtx);
    lamp_status(&s_lamp, now_us(), &st);
    rtos_unlock_mutex(&s_lamp_mtx);
    lb_sys_t sys;
    fill_sys(&sys);
    uint8_t o[LB_STATUS_LEN];
    int len = lb_build_status(o, 0, 0, &st, &sys);
    struct sockaddr_in d;
    os_memset(&d, 0, sizeof(d));
    d.sin_family = AF_INET;
    d.sin_port = htons(LB_ANNOUNCE_PORT);
    d.sin_addr.s_addr = 0xFFFFFFFFu;
    if (sendto(s_ann_sock, o, len, 0, (struct sockaddr *)&d, sizeof(d)) == len) s_announces++;
    struct netif *n = (struct netif *)net_get_sta_handle();
    if (n) {
        uint32_t ip = ip4_addr_get_u32(netif_ip4_addr(n)), mask = ip4_addr_get_u32(netif_ip4_netmask(n));
        if (ip && mask && mask != 0xFFFFFFFFu) {
            d.sin_addr.s_addr = (ip & mask) | ~mask;
            sendto(s_ann_sock, o, len, 0, (struct sockaddr *)&d, sizeof(d));
        }
    }
}

static void garp_cb(void *arg)
{
    (void)arg;
    struct netif *n = (struct netif *)net_get_sta_handle();
    if (n && netif_is_up(n) && !ip4_addr_isany_val(*netif_ip4_addr(n))) {
        etharp_gratuitous(n);
        s_garps++;
    }
}

// ICMP echo to the gateway. Its reply proves both directions: after a failed upload the
// lamp has kept receiving broadcasts (ARP, mDNS) while nothing it sent arrived, which the
// receive counters alone cannot see. One raw socket, kept open; replies are drained by
// gw_poll() from the supervisor.

static void probe_gateway(void)
{
    static uint16_t seq = 0;
    IPStatusTypedef st;
    os_memset(&st, 0, sizeof(st));
    if (bk_wlan_get_ip_status(&st, STATION) != kNoErr) return;
    uint32_t gw = inet_addr(st.gate);
    if (gw == 0 || gw == IPADDR_NONE) return;
    if (s_gw_sock < 0) {
        s_gw_sock = socket(AF_INET, SOCK_RAW, IPPROTO_ICMP);
        if (s_gw_sock < 0) return;
        int nb = 1;
        ioctlsocket(s_gw_sock, FIONBIO, &nb);
    }
    int s = s_gw_sock;
    s_gw_addr = gw;
    s_gw_sent++;
    seq++;
    uint8_t p[8] = {8, 0, 0, 0, 'L', 'B', (uint8_t)(seq >> 8), (uint8_t)seq};
    uint32_t sum = 0;
    for (int i = 0; i < 8; i += 2) sum += (uint32_t)(p[i] << 8 | p[i + 1]);
    while (sum >> 16) sum = (sum & 0xFFFF) + (sum >> 16);
    sum = ~sum & 0xFFFF;
    p[2] = (uint8_t)(sum >> 8);
    p[3] = (uint8_t)sum;
    struct sockaddr_in d;
    os_memset(&d, 0, sizeof(d));
    d.sin_family = AF_INET;
    d.sin_addr.s_addr = gw;
    sendto(s, p, sizeof(p), 0, (struct sockaddr *)&d, sizeof(d));
}

static void gw_poll(uint32_t ms)
{
    if (s_gw_sock < 0) return;
    uint8_t b[64];
    for (int i = 0; i < 8; ++i) {
        struct sockaddr_in from;
        socklen_t fl = sizeof(from);
        int n = recvfrom(s_gw_sock, b, sizeof(b), 0, (struct sockaddr *)&from, &fl);
        if (n <= 0) break;
        int ihl = (b[0] & 0x0F) * 4;
        if (n >= ihl + 8 && b[ihl] == 0 && b[ihl + 4] == 'L' && b[ihl + 5] == 'B' && from.sin_addr.s_addr == s_gw_addr) {
            s_gw_replies++;
            s_gw_reply_ms = ms;
        }
    }
}

static void send_beacon(void)
{
    if (!s_has_ip || s_beacon_ip == 0) return;
    int s = socket(AF_INET, SOCK_DGRAM, 0);
    if (s < 0) return;
    struct sockaddr_in d;
    os_memset(&d, 0, sizeof(d));
    d.sin_family = AF_INET;
    d.sin_port = htons(BEACON_PORT);
    d.sin_addr.s_addr = s_beacon_ip;
    char m[128];
    int n = snprintf(m, sizeof(m), "LB100 fw=%s up=%u boot=%u reset=%u confirmed=%d safe=%d golden=%d heap=%u/%u\n",
                     FW_VERSION, (unsigned)(now_ms() / 1000u), (unsigned)s_boot_id, s_reset_reason,
                     (s_rs.flags & RS_CONFIRMED) ? 1 : 0, s_safe ? 1 : 0, s_rs.golden_crc != 0,
                     (unsigned)xPortGetFreeHeapSize(), (unsigned)xPortGetMinimumEverFreeHeapSize());
    sendto(s, m, n, 0, (struct sockaddr *)&d, sizeof(d));
    close(s);
}

// ---------------------------------------------------------------------------------------
// Group replay-counter guard.
//
// The closed RX path (rxu_cntrl_frame_handle in librwnx) accepts a protected frame only
// when its packet number is above key->rx_pn[tid], and then stores it. Now and then it
// reads that number from the wrong place in a frame (one garbage value held the bytes of
// the mDNS multicast address), and a value above the access point's real counter, stored
// in the group key, makes every later broadcast look like a replay: the lamp stays deaf to
// ARP requests and discovery until the access point's counter passes it (never, for most
// values) or the key is installed again (a rejoin). Seen 2026-12-08: 0xfb0000001610 and
// 0xffffffffd8b4, and once only 46306 above a real counter near 0x1c40000.
//
// So, per key and TID, every 250 ms: a value at or above 2^40 (60 frames/s for 580 years)
// is put back at once to the last plausible one. A step of more than PN_STEP_MAX becomes
// a candidate: when the counter moves past it, a later frame got through and it was
// real; when it stands still for PN_DEAF_MS, it is put back. A real step that large
// followed by a quiet second (a quiet LAN after frames were missed) is put back too, which
// costs nothing: a lower counter accepts the next frame. Counter values that go down (the
// key installed again) are accepted as they are.
// ---------------------------------------------------------------------------------------
#define PN_IMPLAUSIBLE (1ull << 40)
#define PN_STEP_MAX 4096u                       // frames a real counter may move between looks
#define PN_DEAF_MS 1000u                        // a candidate that blocks frames this long goes
#define PN_LOG_GAP_MS 600000u                   // event log entries at most this often
#define PN_KEYS ((int)(sizeof(((struct vif_info_tag *)0)->key_info) / sizeof(struct key_info_tag)))

typedef struct {
    uint64_t good;      // last plausible value (0: none yet)
    uint64_t cand;      // a large step under watch (0: none)
    uint32_t cand_ms;
} pn_track_t;

static void pn_put_back(struct key_info_tag *k, int i, int t, uint64_t bad, uint64_t good, uint32_t ms)
{
    static uint32_t logged_ms;
    GLOBAL_INT_DECLARATION();
    GLOBAL_INT_DISABLE();
    bool same = k->rx_pn[t] == bad;             // the RX task did not move it meanwhile
    if (same) k->rx_pn[t] = good;
    GLOBAL_INT_RESTORE();
    if (!same) return;
    s_pn_fix++;
    s_pn_fix_ms = ms | 1u;
    s_pn_bad = bad;
    bk_printf("lb100: key %d tid %d replay counter %08x%08x put back\r\n", i, t,
              (unsigned)(bad >> 32), (unsigned)bad);
    if (!logged_ms || since_ms(ms, logged_ms) >= PN_LOG_GAP_MS) {
        logged_ms = ms | 1u;
        ev_log(EV_PN_FIX, (uint32_t)(bad >> 32));
    }
}

static void pn_guard(uint32_t ms)
{
    static pn_track_t tr[PN_KEYS][TID_MAX];
    VIF_INF_PTR v = rwm_mgmt_vif_type2ptr(VIF_STA);
    if (!v || !v->active) return;
    for (int i = 0; i < PN_KEYS; ++i) {
        struct key_info_tag *k = &v->key_info[i];
        if (!k->valid) {
            os_memset(tr[i], 0, sizeof(tr[i]));
            continue;
        }
        for (int t = 0; t < TID_MAX; ++t) {
            pn_track_t *s = &tr[i][t];
            uint64_t pn = k->rx_pn[t];          // may tear against the RX task: a torn value
                                                // only delays the decision to the next look
            if (pn >= PN_IMPLAUSIBLE) {
                pn_put_back(k, i, t, pn, s->good, ms);
                s->cand = 0;
            } else if (pn <= s->good || !s->good || pn - s->good <= PN_STEP_MAX) {
                s->good = pn;                   // normal step, first value, or key installed again
                s->cand = 0;
            } else if (!s->cand) {
                s->cand = pn;
                s->cand_ms = ms;
            } else if (pn > s->cand) {
                s->good = pn;                   // frames got through above it: it was real
                s->cand = 0;
            } else if (since_ms(ms, s->cand_ms) >= PN_DEAF_MS) {
                pn_put_back(k, i, t, pn, s->good, ms);
                s->cand = 0;
            }
        }
    }
}

static void supervisor_task(beken_thread_arg_t arg)
{
    (void)arg;
    bool healthy_done = false, ap_on = false, had_ip = false;
    uint32_t ap_since = 0, last_beacon = 0, sta_kick = 0, heap_ok_ms = 0, last_ip_ms = 0, last_rssi = 0;
    uint32_t rx_last = rx_count(), last_probe = 0, last_gw_ping = 0, ip_back_logged = 0;
    uint32_t gw_n = 0, gw_seen = 0, gw_kick = 0;   // gateway: replies counted, last reply, station kick (ms)
    uint32_t last_garp = 0;                         // last gratuitous ARP (0: announce now)
    uint32_t sta_planned_ms = 0;                    // a rejoin we started: its outage is not logged
    uint32_t mac_resets_seen = 0;                   // s_mac_resets as last seen (timestamps the change)
    lw_t lw;                                        // weak-link watchdog (core/linkwatch.h)
    lw_init(&lw);
    uint32_t bc_seen = 0, bc_last_n = 0;            // last group-addressed frame (supervisor clock), count then
    uint32_t bc_heal_ms = 0, bc_heal_gap_s = BC_HEAL_GAP_S;   // last broadcast heal, current spacing
    for (;;) {
        rtos_delay_milliseconds(250);
        uint32_t ms = now_ms();
        pn_guard(ms);
        int32_t up_s = (int32_t)(ms / 1000u);
        bool lamp_ok = s_safe || (s_lamp_alive_ms != 0 && ms - s_lamp_alive_ms < 2000);
        // Watchdog: fed only while the lamp loop runs (or in safe mode); flash work for
        // an update pauses the lamp loop, so it is fed then too.
        bool feed = lamp_ok || s_ota_busy || ms - s_lamp_alive_ms < LAMP_STALL_MS;
        bool busy = s_ota_busy || s_promoting;       // no reboot or station restart then
        bool ip = !ap_on && wifi_poll_ip();
        if (ip != s_has_ip) {
            if (ip) {
                s_has_ip = true;             // first: a log write below counts as flash work
                bk_wlan_dtim_rf_ps_mode_disable();
                uint32_t down_s = (ms - s_ip_lost_ms) / 1000u;
                // Log an outage (at most one record per 5 min, so a flapping link cannot
                // cycle the reboot history out of the log).
                if (had_ip && (!sta_planned_ms || since_ms(ms, sta_planned_ms) >= 30000u) && down_s >= 5 && (!ip_back_logged || ms - ip_back_logged >= 300000u)) {
                    ip_back_logged = ms;
                    ev_log(EV_IP_BACK, down_s);
                }
                had_ip = true;
            } else {
                s_ip_lost_ms = ms;
            }
            s_has_ip = ip;
        }
#ifdef LB_TEST_HANG_S
        // Test image only: hang before confirming (the watchdog resets), to prove the rescue.
        if (!s_safe && up_s >= LB_TEST_HANG_S) {
            bk_printf("lb100: TEST hang\r\n");
            for (;;) {}
        }
#endif

        if (!healthy_done && rescue_healthy_due(&s_rs, up_s, lamp_ok, s_http_ok, s_has_ip)) {
            healthy_done = true;
            confirm_and_promote();
        }
        // A trial image that cannot reach the network must not confirm: reboot, and the
        // next (second) trial boot rescues to golden. Without a golden image to go back to
        // it keeps running instead, and the rescue access point below opens.
        if (!(s_rs.flags & RS_CONFIRMED) && !s_has_ip && up_s >= TRIAL_NO_IP_S && rescue_can_rescue(&s_rs)) {
            bk_printf("lb100: trial without IP for %d s, rebooting\r\n", (int)up_s);
            reboot_for(EV_TRIAL_NO_IP, (uint32_t)up_s);
        }
        // No Wi-Fi for long (any state: trial, confirmed, safe mode): a WPA2 rescue access
        // point for a while, with HTTP and /ota on 192.168.4.1.
        if (!s_has_ip && !ap_on && (ms - s_ip_lost_ms) / 1000u >= LB_AP_AFTER_S) {
            wifi_start_ap();
            ap_on = true;
            ap_since = ms;
        } else if (ap_on && (ms - ap_since) / 1000u >= LB_AP_HOLD_S) {
            bk_wlan_stop(SOFT_AP);
            wifi_start_sta();
            ap_on = false;
            s_ip_lost_ms = ms;
            sta_kick = ms;
        } else if (!ap_on && !s_has_ip && (ms - s_ip_lost_ms) / 1000u >= STA_RESTART_S &&
                   (ms - sta_kick) / 1000u >= STA_RESTART_S) {
            // The SDK gives the station up after 16 scans: start it again.
            wifi_start_sta();
            sta_kick = ms;
        }
        // Last resorts against a live but deaf lamp: no network for long, or heap exhausted
        // (the Wi-Fi driver cannot recover without memory). Not while an update is written.
        if (s_has_ip) last_ip_ms = ms;
        if (!busy && (ms - last_ip_ms) / 1000u >= NET_REBOOT_S) {
            bk_printf("lb100: no IP for %u s, rebooting\r\n", (unsigned)((ms - last_ip_ms) / 1000u));
            reboot_for(EV_NO_IP, (ms - last_ip_ms) / 1000u);
        }
        uint32_t rx = rx_count();
        if (rx != rx_last || !s_has_ip) {
            rx_last = rx;
            s_rx_ok_ms = ms;                 // (without an IP the rules above apply)
        } else if ((ms - s_rx_ok_ms) / 1000u >= RX_PROBE_AFTER_S && (ms - last_probe) / 1000u >= RX_PROBE_EVERY_S) {
            last_probe = ms;
            probe_gateway();
        }
        gw_poll(ms);
        netif_hook_check();
        if (s_mac_resets != mac_resets_seen) {
            mac_resets_seen = s_mac_resets;
            s_mac_reset_ms = ms | 1u;
        }
        if (s_has_ip && (!last_garp || since_ms(ms, last_garp) / 1000u >= GARP_EVERY_S)) {
            last_garp = ms | 1u;
            tcpip_callback(garp_cb, NULL);
            announce();
        } else if (!s_has_ip) {
            last_garp = 0;                   // announce as soon as an address is back
        }
        if (s_has_ip && (ms - last_gw_ping) / 1000u >= GW_PING_EVERY_S) {
            last_gw_ping = ms;
            probe_gateway();
        }
        // Two-way check, in two stages. The lamp can keep hearing broadcasts while nothing
        // it sends arrives (seen after uploads; the access point then drops it after its
        // inactivity timeout, minutes later). Armed once the gateway has answered.
        if (s_gw_replies != gw_n) {
            gw_n = s_gw_replies;
            if (gw_seen && (ms - gw_seen) / 1000u >= GW_BACK_LOG_S) ev_log(EV_GW_BACK, (ms - gw_seen) / 1000u);
            gw_seen = ms;
            gw_kick = 0;
        }
        uint32_t gw_silent_s = gw_seen ? (ms - gw_seen) / 1000u : 0;
        if (gw_kick) {
            // After a station restart an IP address again proves both directions (DHCP, or
            // the association for a static address): the check rearms with the gateway's
            // next reply. No IP before GW_DEAD_S: reboot.
            if (s_has_ip) {
                gw_kick = 0;
                gw_seen = 0;
            } else if (!busy && gw_silent_s >= GW_DEAD_S) {
                bk_printf("lb100: gateway silent for %u s after a station restart, rebooting\r\n", (unsigned)gw_silent_s);
                reboot_for(EV_GW_DEAD, gw_silent_s);
            }
        } else if (!s_has_ip) {
            gw_seen = 0;                     // starts over with the next address and reply
        } else if (!busy && gw_seen && gw_silent_s >= GW_KICK_S) {
            // First stage: restart the station (new association, keys, DHCP, and a reset of
            // the MAC's state) instead of a reboot, which would turn the light off.
            bk_printf("lb100: gateway silent for %u s, restarting the station\r\n", (unsigned)gw_silent_s);
            ev_log(EV_GW_KICK, gw_silent_s);
            s_kicks++;
            gw_kick = ms;
            s_has_ip = false;
            s_ip_lost_ms = ms;
            sta_kick = ms;
            if (feed) bk_wdg_reload();       // the restart is a few SDK round trips
            wifi_start_sta();
        }
        // Broadcast watchdog. Group-addressed frames reach lwIP through lb_netif_input; on a
        // LAN that has shown group traffic this boot (BC_ARM_FRAMES), none for BC_DEAF_S
        // while the gateway answers echoes (unicast both ways) means the lamp went deaf to
        // broadcasts: restart the station (new association and keys; the light is untouched).
        // Rate-limited, with the spacing doubling while it keeps coming back.
        uint32_t bcn = s_bc_rx;
        if (bcn != bc_last_n || !s_has_ip || !bc_seen) {
            bc_last_n = bcn;
            bc_seen = ms | 1u;               // (re)starts the wait with every frame and every new IP
        }
        bool bc_deaf_now = s_has_ip && bcn >= BC_ARM_FRAMES && since_ms(ms, bc_seen) / 1000u >= BC_DEAF_S &&
                           gw_seen && gw_silent_s < GW_PING_EVERY_S * 3;
        bool bc_heal = false;
        if (bc_heal_ms && since_ms(ms, bc_heal_ms) / 1000u >= BC_HEAL_GAP_MAX_S) {
            bc_heal_ms = 0;                  // an hour without one: the next is a first again
            bc_heal_gap_s = BC_HEAL_GAP_S;
        }
        if (bc_deaf_now && !busy && (!bc_heal_ms || since_ms(ms, bc_heal_ms) / 1000u >= bc_heal_gap_s)) {
            if (bc_heal_ms) bc_heal_gap_s = bc_heal_gap_s * 2u > BC_HEAL_GAP_MAX_S ? BC_HEAL_GAP_MAX_S : bc_heal_gap_s * 2u;
            bc_heal_ms = ms | 1u;
            ev_log(EV_BC_DEAF, since_ms(ms, bc_seen) / 1000u);   // before the rejoin: it reassociates anyway
            bc_heal = true;
        }
        // Rejoin on request or for the broadcast watchdog: the light is untouched, the link
        // drops for a few seconds. Never during an upload or a promotion.
        if (!busy && s_has_ip && (s_rejoin_req || bc_heal)) {
            bk_printf("lb100: rejoining (%s)\r\n", s_rejoin_req ? "requested" : "broadcast deaf");
            s_rejoin_req = false;
            bc_seen = 0;
            s_rejoins++;
            sta_planned_ms = ms | 1u;
            s_has_ip = false;
            s_ip_lost_ms = ms;
            sta_kick = ms;
            if (feed) bk_wdg_reload();
            wifi_start_sta();
        }
        if (!busy && s_has_ip && (ms - s_rx_ok_ms) / 1000u >= RX_DEAD_S) {
            bk_printf("lb100: nothing received for %u s, rebooting\r\n", (unsigned)((ms - s_rx_ok_ms) / 1000u));
            reboot_for(EV_RX_DEAD, (ms - s_rx_ok_ms) / 1000u);
        }
        if (xPortGetFreeHeapSize() >= HEAP_LOW) heap_ok_ms = ms;
        else if (!busy && (ms - heap_ok_ms) / 1000u >= HEAP_LOW_S) {
            bk_printf("lb100: heap low (%u) for %u s, rebooting\r\n", (unsigned)xPortGetFreeHeapSize(), HEAP_LOW_S);
            reboot_for(EV_HEAP_LOW, (uint32_t)xPortGetFreeHeapSize());
        }
        if (feed) bk_wdg_reload();
        if (s_has_ip && (ms - last_rssi) / 1000u >= RSSI_EVERY_S) {
            last_rssi = ms;
            rssi_refresh();                  // up to 5 s if the Wi-Fi core is stuck (watchdog 8 s)
            // A link that came back far weaker than it was (seen: -40 -> -65 dBm for ten hours,
            // control and HTTP nearly dead, echoes and broadcasts fine): rejoin, then reboot.
            lw_action_t lwa = busy ? LW_NONE : lw_feed(&lw, s_rssi, ms / 1000u);
            if (lwa == LW_RESTART) {
                bk_printf("lb100: link %d dB under its best, rejoining\r\n", lw_drop_db(&lw));
                ev_log(EV_LINK_WEAK, (uint32_t)lw_drop_db(&lw));
                s_rejoin_req = true;         // handled at the top of the next round
            } else if (lwa == LW_REBOOT) {
                bk_printf("lb100: link still %d dB under its best, rebooting\r\n", lw_drop_db(&lw));
                reboot_for(EV_LINK_DEAD, (uint32_t)lw_drop_db(&lw));
            }
        }
        if (ms - last_beacon >= 5000) {
            last_beacon = ms;
            send_beacon();
        }
    }
}

// ---------------------------------------------------------------------------------------
// printf wrappers the SDK links against (-Wl,-wrap,...).
// ---------------------------------------------------------------------------------------
int __real_vsnprintf(char *s, size_t n, const char *f, va_list a);
int __wrap_vsnprintf(char *s, size_t n, const char *f, va_list a) { return __real_vsnprintf(s, n, f, a); }
int __wrap_snprintf(char *s, size_t n, const char *f, ...)
{
    va_list a;
    va_start(a, f);
    int r = __real_vsnprintf(s, n, f, a);
    va_end(a);
    return r;
}
int __wrap_sprintf(char *s, const char *f, ...)
{
    va_list a;
    va_start(a, f);
    int r = __real_vsnprintf(s, 0x7FFFFFFF, f, a);
    va_end(a);
    return r;
}
int __wrap_vsprintf(char *s, const char *f, va_list a) { return __real_vsnprintf(s, 0x7FFFFFFF, f, a); }
const char *CFG_GetOpenBekenHostName(void) { return "lb100"; }

// ---------------------------------------------------------------------------------------
void user_main(void)
{
    rtos_init_mutex(&s_fl_mtx);
    rtos_init_mutex(&s_fl_io_mtx);
    rtos_init_mutex(&s_rs_mtx);
    rtos_init_mutex(&s_ev_mtx);
    // FIRST: decide normal / safe / rescue (may reboot into the golden image). Flash is
    // ready here (func_init_basic); Wi-Fi and lwIP are not yet.
    rescue_at_boot();
    s_boot_seq = s_rs.seq;                  // this boot's record: names it in the event log
    // Wait for the SDK's extended init (role launch, Wi-Fi, lwIP's tcpip thread) as
    // OpenBeken does; using Wi-Fi or sockets before it crashes.
    extended_app_waiting_for_launch();
    rtos_delay_milliseconds(START_DELAY_MS);
    bk_wdg_initialize(WDT_MS);
    bk_wdg_reload();
    ev_init();
    ev_log(EV_BOOT, s_rs.flags);

    // bk_rand is barely seeded this early: mix in the boot log's sequence number, which is
    // persistent and different on every boot, so a client always sees a restart.
    uint32_t seed[3] = {s_rs.seq, ((uint32_t)bk_rand() << 16) ^ (uint32_t)bk_rand(), rtos_get_time()};
    s_boot_id = rbl_crc32(0, (const uint8_t *)seed, sizeof(seed));
    if (!stream_arb_parse_ip(LB_BEACON_HOST, &s_beacon_ip)) s_beacon_ip = 0;
    rtos_init_mutex(&s_lamp_mtx);

    color_cal_defaults(&s_cal);
    s_cal.period_cnt = PERIOD_CNT_DEFAULT;
    quant_cfg_t qc;
    quant_cfg_defaults(&qc);
    lamp_cfg_t lc;
    lamp_cfg_defaults(&lc);
    lamp_init(&s_lamp, &s_cal, &qc, &lc);
    uint32_t prefer = 0;
    if (stream_arb_parse_ip(LB_PREFER_IP, &prefer)) lamp_set_prefer(&s_lamp, prefer);
    pwm_init(s_cal.period_cnt);            // all channels at 0: dark until told otherwise

    bk_wlan_status_register_cb(wifi_evt);
    wifi_start_sta();

    beken_thread_t t;
    rtos_create_thread(&t, BEKEN_DEFAULT_WORKER_PRIORITY, "sup", supervisor_task, 2048, 0);
    hw_init();
    rtos_create_thread(&t, BEKEN_APPLICATION_PRIORITY, "hw", hw_task, 1536, 0);
    rtos_create_thread(&t, BEKEN_APPLICATION_PRIORITY, "http", http_task, 4096, 0);
    if (!s_safe) {
        // Keep lamp below wpas_thread (THD_WPAS_PRIORITY=5; Beken inverts priority numbers)
        // so rendering cannot preempt EAPOL / GTK rekey handling.
        rtos_create_thread(&t, BEKEN_DEFAULT_WORKER_PRIORITY, "lamp", lamp_task, 3072, 0);
    }
    bk_printf("lb100 " FW_VERSION " up: reset %u, %s, run %08x golden %08x\r\n", s_reset_reason,
              s_safe ? "SAFE MODE" : ((s_rs.flags & RS_CONFIRMED) ? "confirmed" : "trial"), (unsigned)s_rs.run_crc,
              (unsigned)s_rs.golden_crc);
}
