// The wireless dial ("puck") and the board ADC, for every build.
//
// The dial's receiver on the board sends its events as 4800 baud serial on GPIO2 (see
// dial_frame.h). This module decodes them and sends each new event as a 0x85 datagram to
// the clients that asked for the lamp's status in the last 30 s (Lugn), so the dial can
// drive the whole room rather than this lamp. The lamp itself does nothing with it.
//
// It also reads the ADC (TOUT) pin every 2 s for the operating information: something on
// the board holds it at a steady ~0.12 V; what it measures is not known yet (it does not
// follow the LED load).
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define DIAL_EVENT_REPLY 0x85   // 'L', 1, 0x85, seq, cmd, step (i8), dial id, 0

typedef struct {
    uint32_t events;          // new events since boot
    uint8_t seq;              // event counter (low byte), also in the status reply
    uint8_t last_cmd;         // 0 = none yet
    int8_t last_step;
    int64_t last_us;          // mono_us() of the last event, 0 = none
    uint32_t frames, repeats, bad_sum, bad_cmd, framing_errors, drops, sent, flood_pauses;
    // From the end of an event's last frame byte to its datagram, last and largest (us).
    uint32_t decode_us_last, decode_us_max;
    uint8_t peers;            // status clients the events go to
} dial_stats_t;

// GPIO2 interrupt, decoder task and ADC sampling. Call once at start-up, after
// tcpip_adapter_init().
void dial_start(void);
void dial_get_stats(dial_stats_t *out);
// A client asked for the status from this address and port (network order): it gets the
// dial's events for the next 30 s.
void dial_note_peer(uint32_t ip, uint16_t port);

// Last board ADC reading (0..1023), 0xFFFF when there is none.
uint16_t board_adc_raw(void);
// Mean of the board ADC since boot x100, 0 when there is none.
uint32_t board_adc_mean_x100(void);
