// Simulates drain_wled's arbitration + stream expiry/end over a timeline.
#include <stdio.h>
#include "stream_arb.h"
static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { printf("FAIL: " __VA_ARGS__); printf("\n"); fails++; } } while (0)
static bool live; static uint32_t owner; static long long expire; static int ignored, preempts, ended;
static uint32_t prefer;
static void step(long long now) { if (live && expire && now >= expire) { live = false; owner = 0; ended++; } }
static bool packet(long long now, uint32_t src, int timeout_s)
{
    bool lv = live && !(expire && now >= expire);
    arb_result_t a = stream_arb_decide(lv, lv ? owner : 0, prefer, src);
    if (a == ARB_IGNORE) { ignored++; return false; }
    if (a == ARB_PREEMPT) preempts++;
    owner = src; live = true; expire = (timeout_s == 0 || timeout_s == 255) ? 0 : now + timeout_s * 1000000LL;
    return true;
}
int main(void)
{
    uint32_t pc, srv, other;
    CHECK(stream_arb_parse_ip("10.0.0.126", &pc) && pc == 0x7E00000Au, "parse pc %08x", pc);
    CHECK(stream_arb_parse_ip("10.0.0.2", &srv), "parse srv");
    CHECK(stream_arb_parse_ip("10.0.0.189", &other), "parse other");
    uint32_t z = 1; CHECK(stream_arb_parse_ip("0.0.0.0", &z) && z == 0, "parse zero");
    const char *bad[] = {"", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.x", "1..2.3", "1.2.3.4 ", "1234.1.1.1"};
    for (unsigned i = 0; i < 8; ++i) { uint32_t t; CHECK(!stream_arb_parse_ip(bad[i], &t), "accepted '%s'", bad[i]); }
    prefer = pc;
    long long t = 0;
    // 1. Server streams alone (music, 30 fps, timeout 2 s): accepted.
    int acc = 0; for (int k = 0; k < 30; ++k, t += 33000) { step(t); acc += packet(t, srv, 2); }
    CHECK(acc == 30 && owner == srv, "server alone");
    // 2. PC starts (60 fps): preempts at once; server frames ignored while PC live.
    int pc_acc = 0, srv_acc = 0;
    for (int k = 0; k < 600; ++k, t += 16667) { step(t); pc_acc += packet(t, pc, 2); if (k % 2 == 0) srv_acc += packet(t + 100, srv, 2); }
    CHECK(pc_acc == 600 && srv_acc == 0 && preempts == 1, "pc preempt: pc %d srv %d preempts %d", pc_acc, srv_acc, preempts);
    // 3. PC still picture: keep-alive every 0.4 s, server keeps sending: still ignored.
    for (int k = 0; k < 25; ++k) { t += 400000; step(t); CHECK(packet(t, pc, 2), "pc keepalive"); for (int j = 1; j < 12; ++j) { step(t + j * 33000); CHECK(!packet(t + j * 33000, srv, 2), "srv during keepalive"); } }
    // 4. PC stops: server ignored until the PC stream times out (2 s), then resumes.
    long long pc_last = t; int first_srv = -1;
    for (int k = 1; k < 120; ++k) { long long tt = pc_last + k * 33000; step(tt); if (packet(tt, srv, 2) && first_srv < 0) first_srv = k; }
    CHECK(first_srv > 0 && (pc_last + first_srv * 33000LL) - pc_last >= 2000000 && (first_srv - 1) * 33000LL < 2000000, "server resumes after timeout (k=%d)", first_srv);
    CHECK(owner == srv && ended >= 0, "owner server");
    t = pc_last + 120 * 33000LL;
    // 5. A third sender cannot take a live non-preferred stream.
    step(t); CHECK(!packet(t, other, 2), "other ignored while server live");
    // 6. Prefer disabled: first come first served, nobody preempts.
    prefer = 0; step(t + 1000); CHECK(!packet(t + 1000, pc, 2), "pc ignored when prefer off");
    prefer = pc; step(t + 2000); CHECK(packet(t + 2000, pc, 2), "pc preempts again");
    // 7. Explicit end (rear off end=1) releases the owner immediately.
    live = false; owner = 0; CHECK(packet(t + 3000, srv, 2), "server after end");
    // 8. Never-expiring stream (timeout 0) of the server: PC still preempts; others wait.
    packet(t + 4000, srv, 0); step(t + 1000000000LL); CHECK(!packet(t + 1000000000LL, other, 2), "other vs eternal");
    CHECK(packet(t + 1000000001LL, pc, 2), "pc vs eternal");
    printf("ignored=%d preempts=%d fails=%d\n", ignored, preempts, fails);
    return fails != 0;
}
