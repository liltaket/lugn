#pragma once
// Optional site configuration. Copy to main/local_config.h (git-ignored) and edit.
// Without it the tracked defaults apply: no beacon and no preferred stream source.

// Host that receives the UDP status beacon (port 18090) every 5 s; "0.0.0.0" = off.
#define LAMP_BEACON_HOST "0.0.0.0"

// Stream source that always takes over the realtime port 21324 (e.g. the PC running the
// screen ambilight); "0.0.0.0" = none. Changeable at runtime with POST /back?prefer=<ip>.
#define LAMP_PREFER_IP   "0.0.0.0"
