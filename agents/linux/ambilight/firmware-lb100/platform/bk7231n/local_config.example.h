// Copy to local_config.h (git-ignored) and fill in. Compiled into the image.
#pragma once

#define LB_WIFI_SSID        "your-ssid"
#define LB_WIFI_KEY         "your-key"
// Static address (recommended: fixed in the router too). Empty LB_STATIC_IP = DHCP.
#define LB_STATIC_IP        "192.0.2.137"
#define LB_STATIC_MASK      "255.255.255.0"
#define LB_STATIC_GW        "192.0.2.1"
#define LB_STATIC_DNS       "192.0.2.1"
// Rescue access point after LB_AP_AFTER_S without an IP (confirmed images only). WPA2;
// a key shorter than 8 characters disables the access point.
#define LB_AP_SSID          "lb100-rescue"
#define LB_AP_KEY           ""
// Beacon target (UDP 18090), "0.0.0.0" = none; preferred realtime stream source.
#define LB_BEACON_HOST      "0.0.0.0"
#define LB_PREFER_IP        "0.0.0.0"
