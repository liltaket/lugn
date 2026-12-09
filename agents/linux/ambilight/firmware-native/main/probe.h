// Hardware probe: the debug build's search for what else is on the board.
//
// Built only with `idf.py -DLAMP15_PROBE=1 build` (see README "Debug build"). The normal
// image does not contain it. Passive by default: it reads the ADC pin, classifies the
// free GPIOs with the internal pull on and off, counts their edges and decodes a soft
// UART (the wireless dial's receiver) on one of them. Anything that drives a pin is an
// explicit request (POST /probe?do=pulse|i2c) with its own limits. See PROTOCOL.md
// "Hardware probe".
#pragma once

#include <stdbool.h>
#include "esp_http_server.h"

#ifndef LAMP15_PROBE
#define LAMP15_PROBE 0
#endif

#if LAMP15_PROBE
// Start the probe task. `front_pm` is the front's current level (permille), read for the
// ADC history so a temperature sensor can be told apart from noise by how it follows load.
void probe_start(const volatile float *front_pm);
// Register GET /hw and POST /probe.
void probe_register_http(httpd_handle_t srv);
#endif
