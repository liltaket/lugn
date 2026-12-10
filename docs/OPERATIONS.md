# Running Lugn

## Where to look

The sections to open instead of the whole file:

- [Requirements and configuration](#requirements-and-configuration) — Node version, required environment, optional mappings
- [Interactive first-run setup](#interactive-first-run-setup) — `npm run onboard` commissioning wizard
- [Lugn Nest Hub dashboards](#lugn-nest-hub-dashboards) — display server on port 8788, Hub tokens, `display` config
- [Desktop pointer on a Hub](#desktop-pointer-on-a-hub) — `pointerBridge` and `lugn-hub-pointer`
- [Build and start](#build-and-start) — `npm ci`, build, start
- [Lighting intent persistence](#lighting-intent-persistence) — state file location and what a restart restores
- [Discover Home Assistant mappings](#discover-home-assistant-mappings) — `npm run ha:discover`
- [Read-only commissioning preflight](#read-only-commissioning-preflight) — `npm run preflight` before first start
- [Keep Lugn running with systemd](#keep-lugn-running-with-systemd) — user-service installer, lingering, stopping
- [Room control panel](#room-control-panel) — LAN access through the Caddy proxy in `deploy/`, trust and TLS
- [HTTP API](#http-api) — bearer token and route access rules
- [Control panel authentication](#control-panel-authentication) — Clerk sign-in and token-login modes
- [Home Assistant buttons](#home-assistant-buttons) — semantic button mappings
- [Optional music players](#optional-music-players) — `homeAssistant.music` player and source mapping
- [Presence and prelight](#presence-and-prelight) — STL27L MQTT adapter settings
- [Home and room presence](#home-and-room-presence) — room occupancy versus Home Assistant home presence
- [Operational boundaries](#operational-boundaries) — what Lugn will and will not touch
- [Runtime history and restarts](#runtime-history-and-restarts) — in-memory history limits and what a restart drops

Lugn runs as a local Node.js service. The runtime controls configured Home
Assistant lights over the Home Assistant WebSocket (REST while it reconnects),
observes their state over the same WebSocket, and can consume normalized STL27L events from MQTT. It does not read
the sensor's serial port or implement another LiDAR tracker.

## Requirements and configuration

- Node.js 22 or newer.
- A Home Assistant URL and long-lived access token.
- Optional semantic buttons mapped to Home Assistant `button.*` entities.
- Optional semantic switches mapped to Home Assistant `switch.*` entities.
- Optional semantic music targets mapped to Home Assistant `media_player.*` entities.
- A Home Assistant `person.*` or `device_tracker.*` entity for home/away status.
- An MQTT broker reachable from the host running Lugn when using STL27L events.
- Semantic light IDs mapped to Home Assistant `light.*` entities.

Copy `config.example.json` to `config.json` and edit its URLs, topic, light,
button, switch, media and home-presence entity IDs, scenes, and prelight values
for your installation. The example home-presence entity is
`device_tracker.lustigkurre`; replace it if another person or tracker represents
the resident on your Home Assistant instance. Keep `homeAssistant.buttons` empty if no button actions are
needed. Otherwise, map each semantic button ID to one `button.*` entity you
deliberately want Lugn to invoke; see [Home Assistant buttons](#home-assistant-buttons).
The JSON file contains environment variable names for secrets, never secret
values. Keep the installation's `config.json` out of source control.

Provide the referenced environment variables in the service manager or shell.
For example, use your secret manager or a protected service environment to set
`HOME_ASSISTANT_TOKEN`, `MQTT_USERNAME`, `MQTT_PASSWORD`, and
`LUGN_API_TOKEN`. Onboarding may instead configure names ending in `_B64`,
which must contain base64url-encoded values. The API token should be a long
random value. If MQTT uses anonymous access, remove both MQTT credential
references from the config.
For a local checkout, a repo-root `lugn.env` is git-ignored; keep it mode
`0600` and never commit it.

## Interactive first-run setup

Run the commissioning wizard in a local terminal or interactive SSH session:

```sh
npm run onboard
```

It uses `$HOME/.config/lugn/config.json` when that installed config already
exists. Otherwise it writes `config.json` and `lugn.env` in the current
repository. Pass both output paths explicitly when needed:

```sh
npm run onboard -- /path/to/config.json /path/to/lugn.env
```

The wizard asks for the Home Assistant URL and a long-lived token, then makes
one read-only `GET /api/states` request and offers currently discovered light
IDs with Home Assistant friendly names when available. Display labels have
terminal control characters removed; the stable entity ID remains visible for
each choice. It also asks for the MQTT broker URL and STL27L base
topic, optional broker credentials, and optional brief entry-light targets
with a conservative brightness default. Color temperature is only applied if
you keep the default or enter a value; choose `skip` for lights that do not
support it. The wizard creates a separate random token for Lugn's loopback
HTTP API.

Secrets are entered without terminal echo. The wizard stores their base64url
encoding in environment variables ending in `_B64`, so Node and systemd read
the same one-line values even when a broker password contains punctuation.
This is encoding, not encryption; the config and secret files are written with
mode `0600`. The runtime decodes only environment references whose names end
in `_B64`, while existing plain environment variable names continue to work.
The wizard refuses symbolic-link targets and asks before replacing existing
files. It does not call Home Assistant services, publish MQTT, enable systemd,
or start Lugn. After setup, run the read-only preflight command printed by the
wizard and review the generated mapping before enabling the service.

The HTTP listener defaults to `127.0.0.1:8787` and only accepts loopback bind
addresses. Lugn's listener is plain HTTP. For remote access, keep the Lugn
listener on loopback and use a TLS-terminating reverse proxy on a trusted
network; do not bind Lugn directly to a LAN address or forward this port to the
public internet.

## Lugn Nest Hub dashboards

Nest Hubs use Lugn's separate custom dashboard server on port `8788`; this is
not a Home Assistant dashboard. The regular bearer-protected API remains
loopback-only on port `8787`. Each configured Hub gets its own random secret
path token, stored in `lugn.env` through `tokenEnv`. Generate 32 random bytes,
encode them as base64url, and set the resulting value in the protected
environment file. Do not put the token in a query string or share it outside
the trusted LAN.

Add the following optional section to `config.json`, replacing the example
addresses with the LAN IP for the host running Lugn and the current IPs of the
Nest Hubs:

```json
"display": {
  "host": "0.0.0.0",
  "port": 8788,
  "publicUrl": "http://192.168.10.132:8788",
  "hubs": [
    {
      "id": "bed-hub",
      "role": "bed",
      "castHost": "192.168.10.102",
      "tokenEnv": "LUGN_BED_HUB_TOKEN_B64"
    },
    {
      "id": "desk-hub",
      "role": "desk",
      "castHost": "192.168.10.166",
      "tokenEnv": "LUGN_DESK_HUB_TOKEN_B64"
    }
  ]
}
```

`display.rules` (optional, empty by default) decides what each Hub shows from
the situation; see [Hub rules](HUB-RULES.md).

The `publicUrl` must be reachable from each Hub, and its port must match the
configured listener. Lugn connects directly to each configured Cast receiver
on TCP port `8009`, launches DashCast, and opens that Hub's own Bed or Desk
page. The Hub page sends scene and light actions through Lugn's capability
registry. If another Cast app is active, Lugn yields. It restores its page only
after the Hub stays idle for 90 seconds. DashCast confirms app control, not
that the browser rendered the page; the dashboard reports that distinction.

The display listener is the only Lugn service configured for LAN access. It
accepts requests only for its configured host and per-Hub secret path, and its
control POSTs require a same-origin browser request. Do not port-forward it to
the public internet. The separate operational control panel is served at
`/ui/` on the loopback HTTP listener and supports optional Clerk sign-in.

### Desktop pointer on a Hub

A Hub entry may add an optional `pointerBridge` so a desktop mouse can slide
onto that Hub's page. The desktop runs `lugn-hub-pointer`
([README](../agents/linux/hub-pointer/README.md),
[wire protocol](../agents/linux/hub-pointer/PROTOCOL.md)); the Hub page
connects to it directly and draws a virtual cursor.

```json
{
  "id": "desk-hub",
  "role": "desk",
  "castHost": "192.168.10.166",
  "tokenEnv": "LUGN_DESK_HUB_TOKEN_B64",
  "pointerBridge": {
    "url": "ws://192.168.10.20:8791/hub-pointer",
    "tokenEnv": "LUGN_HUB_POINTER_TOKEN_B64"
  }
}
```

- `url` is the agent's full WebSocket endpoint, including the `/hub-pointer`
  path, using `ws://` or `wss://`, without credentials, query or fragment. The
  page connects to `<url>?token=<token>`.
- `tokenEnv` names the environment variable holding the agent's shared token
  (16 to 512 printable characters without spaces; a `_B64` name is decoded as
  base64url, like Hub tokens). It must match the agent's token. A missing
  variable stops startup, as a missing Hub token does.
- Only that Hub's responses add the agent's origin to CSP `connect-src`, and
  only that Hub's page receives the URL and token, from
  `display-api/pointer-bridge`. Other Hubs get a 404 there and their page script
  does nothing.

The display server also answers the screen ambilight's
`GET /api/lamp15/ambilight` when `lamp15.ambilight` is configured (outside the
Hub paths, with its own bearer token): see the lamp15 section of
`docs/LIGHTING.md`.

## Build and start

From the repository root, after setting the environment variables:

```sh
npm ci
npm run build
npm start
```

To load a protected repo-root `lugn.env` for a local run, use:

```sh
chmod 600 lugn.env
node --env-file=./lugn.env dist/runtime/main.js
```

Set `LUGN_CONFIG_PATH` to use a config file elsewhere, or pass a file path to
`npm start -- /path/to/config.json`. The service handles `SIGINT` and
`SIGTERM` by closing HTTP, MQTT, and Home Assistant WebSocket connections and
saving its state; see [stopping](#stopping). Startup and operational logs omit
tokens and raw broker/HA errors.

## Lighting intent persistence

The runtime saves the selected scene, desired light values, per-property
ownership, and confirmed-empty continuity deadline to
`$HOME/.local/state/lugn/lighting-intent.json`. The optional `statePath` config
field or `LUGN_STATE_PATH` environment variable may choose another direct-child
file in that writable state directory. The file is versioned, written
atomically, and restricted to mode `0600`. A change that leaves the saved intent
as it was does not rewrite the file, unless the file has since been replaced,
removed or changed.

Physical observations, presence counts, command history, and pending commands
are not restored. After restart, saved lighting intent is reconciled only when
presence is confirmed occupied; a confirmed-empty event still turns lights off.
Expired continuity is discarded. The same file optionally stores logical music
intent: volume baselines/holds, policy enable state, temporary BILRESA restore
state, explicit Pause and absolute absence/resume deadlines. It restores before
HA seeding without replaying commands, fades or device observations. See
[music restart behavior](MUSIC.md#restart-and-durability).

Music installations write a version-2 envelope, accepting legacy version 1 on
read. Older binaries reject version 2; back up state before a version rollback.
Lighting-only installations continue writing version 1. Writes retain the existing
150 ms debounce; graceful shutdown flushes pending changes, while abrupt
termination before a completed write can lose the newest intent. Service command
acceptance does not acknowledge disk durability. Configuration remains separate.

Stopping the runtime, and rolling back a failed startup, run one cleanup list in
a fixed order: event producers and servers first, then pending writes are
flushed, and the engine is disposed last. A step that fails does not skip the
rest. After a failed startup the original error is thrown and cleanup errors are
logged; on a normal stop the cleanup errors are thrown once everything has been
attempted.

## Discover Home Assistant mappings

Use the read-only discovery command to find current `button.*`, `light.*`,
`switch.*`, and `media_player.*` IDs before editing the mappings. The
media-player list includes `source_list`; current states and media titles are
not printed. It makes one Home Assistant `GET /api/states` request and does not
call device services:

```sh
npm run build
node --env-file=/secure/path/lugn.env dist/runtime/ha-discover.js \
  --url http://homeassistant.local:8123
```

The environment file should define `HOME_ASSISTANT_TOKEN`; the URL can also
come from `HOME_ASSISTANT_URL`. Keep the token in the environment file or a
secret manager rather than a command-line argument. The example URL was
verified on this host as a Home Assistant endpoint, but change it if Lugn runs
on a different network or installation.

## Read-only commissioning preflight

Before starting Lugn, run the preflight with the same protected environment and
configuration that the service will use:

```sh
node --env-file=./lugn.env dist/runtime/preflight.js
node --env-file=/secure/path/lugn.env dist/runtime/preflight.js \
  /secure/path/config.json
```

`npm run preflight -- [config-path]` builds and runs the same command. It makes
one authenticated Home Assistant `GET /api/states` request and checks that all
configured button, light, switch, and media-player entities are present. If
MQTT is configured, it connects to the broker and uses the runtime STL27L presence
adapter to verify an online sensor with a fresh, live, non-retained snapshot of
`CERTAIN` quality. It subscribes read-only to the configured snapshot,
availability, and preview topics; it never publishes MQTT messages or invokes
Home Assistant services. MQTT is reported as not configured when absent.

Output contains only categorical results and entity counts. It omits
credentials, URLs, hostnames, entity IDs, media titles, sensor payloads, and
raw external errors. MQTT checks are bounded; the connection is closed after a
fresh result, a connection error, disconnection, or timeout. A fresh feed proves
that the configured sensor contract is reaching Lugn at preflight time; it
does not prove physical light response or ongoing service health.

## Keep Lugn running with systemd

On Linux hosts with systemd, the repository includes a user-service installer.
It does not use `sudo`, connect to any configured service, or start Lugn during
installation. Build Lugn first, then run:

```sh
npm ci
npm run build
./deploy/install-user-service.sh
```

The installer writes a user unit under `$HOME/.config/systemd/user/`, and
creates `$HOME/.config/lugn/config.json` from the example only when no config
already exists. It creates an empty `$HOME/.config/lugn/lugn.env` with mode
`0600`; put the secret values referenced by the config there, one
`NAME=value` per line. Keep both files private. The installer prints the
resolved paths when it finishes. Edit the config with the actual Home
Assistant URL/entity IDs and the sensor's MQTT URL/topic before starting the
service. It also creates `$HOME/.local/state/lugn/` for the durable lighting
intent file and grants the service write access only to that directory. The
optional `statePath` config field or `LUGN_STATE_PATH` environment variable
must name a direct child of this directory. Validate the config and secrets without
contacting any service:

```sh
node --env-file="$HOME/.config/lugn/lugn.env" \
  dist/runtime/config-check.js "$HOME/.config/lugn/config.json"
```

When the checker reports a valid configuration, enable and start Lugn:

```sh
systemctl --user enable --now lugn.service
systemctl --user status lugn.service
journalctl --user -u lugn.service -f
```

A user service starts while the account's systemd user manager is running. For
automatic startup after a reboot before that user logs in, the host
administrator must enable lingering for the account using
`loginctl enable-linger <user>`. The service runs as the installing user and
keeps the HTTP API bound to loopback. Re-run the installer after moving the
checkout or changing the Node.js executable path.

### Stopping

On `SIGTERM` Lugn stops its adapters, saves its state, logs `[lugn] stopped`
and exits, normally within a second. Waiting for the broker to acknowledge the
assistant entities' offline message is limited to 2 seconds.

A process that is still running 5 seconds after `stopped` is ended, with a
warning such as:

```text
[lugn] still running 5 s after stopping (PipeWrap, PipeWrap, TCPSocketWrap); open connections to <address>:8123; exiting
```

This is expected when Home Assistant or the presence sensor stopped answering,
because Node.js cannot terminate a WebSocket whose peer never answers the
close. If it appears while both respond, something was left running: the names
in the parentheses are what Node.js still held, and every open TCP connection
is named by its peer address. The two `PipeWrap` entries are the service's
standard output and error and are harmless. Requests the photo frame has open
to iCloud (an album read or a picture download) are aborted when Lugn stops,
so they do not hold the process. `State 'stop-sigterm' timed
out` in the journal means Lugn never reached `stopped` or the fallback did not
run, and systemd killed it.

To see how a unit ended earlier, search the system journal for its messages:

```sh
journalctl USER_UNIT=lugn.service + _SYSTEMD_USER_UNIT=lugn.service
```

Where the journal is kept in memory (`Storage=volatile`), it covers only the
time since the last boot, and less once it has rotated.

## Room control panel

Lugn's main API and control panel stay on `127.0.0.1:8787`. For LAN access,
run the separate Caddy user service from `deploy/`; it terminates TLS on
`8443`, forwards only to `127.0.0.1:8787`, and accepts connections only on the
configured LAN address and CIDR. It does not change the Hub dashboard service
on `8788` or the existing `lugn.service`.

On BrunoCAM, the example URL is `https://brunocam.local:8443/ui/`. The
installer takes the hostname, the host's LAN interface IPv4 address, and the
trusted LAN CIDR as explicit arguments. Use a DHCP reservation for the bind
address. If peer devices cannot resolve `brunocam.local` with mDNS, configure
a local router DNS record such as `lugn.home.arpa` for that reserved address
and use that hostname instead. Do not create a public DNS record or a router
port forward.

Install the official standard Caddy binary at `$HOME/.local/bin/caddy`. Select
the binary for the host architecture on the [official Caddy install page](https://caddyserver.com/docs/install).
Then install the generated Caddy configuration and separate user unit. For
BrunoCAM's current LAN, the command is:

```sh
deploy/install-lan-proxy.sh brunocam.local 192.168.10.132 192.168.10.0/24
systemctl --user enable --now lugn-lan-proxy.service
systemctl --user status lugn-lan-proxy.service
journalctl --user -u lugn-lan-proxy.service -f
```

The installer validates its DNS name and private IPv4 range, refuses wildcard
or public-network binds, validates the Caddyfile, and writes only
`lugn-lan-proxy.service` plus files under `$HOME/.config/lugn-lan-proxy` and
`$HOME/.local/share/caddy`. It does not start or enable the service. The
generated service runs as the account's systemd user, requires `lugn.service`,
and uses Caddy's internal CA. With user lingering enabled it starts after
reboot before login; check with `loginctl show-user "$USER" -p Linger`. If
lingering is disabled, the host administrator can enable it with
`sudo loginctl enable-linger "$USER"`.

The Caddyfile binds the listener to the selected LAN IPv4 address, rejects
source addresses outside the selected private CIDR, disables automatic HTTP
redirect listeners, and turns off Caddy's admin API. If a host firewall is
enabled, allow TCP `8443` only from the trusted LAN CIDR. Do not allow the
public WAN or forward this port through the router. Caddy passes the request
Host through to Lugn and sanitizes its forwarded headers; Lugn still checks
Host and Origin against the one configured trusted origin.

Add the exact external origin `https://brunocam.local:8443` to
`http.trustedOrigins` in the protected Lugn configuration, and keep
`bearerTokenEnv` configured. If the DNS name changes, update both the Caddy
hostname and this origin together, then restart both services. Do not include
`/ui/` in the origin. Lugn remains responsible for token-login or Clerk
authentication, its API bearer-token requirement, session cookies, same-origin
and CSRF checks. On HTTPS, the UI session cookie is marked `Secure`.

Clients must trust Caddy's local root CA before browsers accept the HTTPS
certificate. Start the proxy once so Caddy creates its CA, then copy only the
public root certificate over the existing authenticated SSH connection:

```sh
scp bruno@brunocam.local:~/.local/share/caddy/pki/authorities/local/root.crt \
  ./brunocam-caddy-root.crt
```

Never copy or share `root.key`; it stays in Caddy's private data directory.
Install `brunocam-caddy-root.crt` into each client's trusted root store. For
Debian or Ubuntu, for example:

```sh
sudo install -m 0644 brunocam-caddy-root.crt \
  /usr/local/share/ca-certificates/brunocam-caddy-root.crt
sudo update-ca-certificates
```

On macOS, add the certificate in Keychain Access and set it to Always Trust.
On Windows, import it into the current user's Trusted Root Certification
Authorities store. Firefox may need the root imported into its own certificate
store. Transfer the certificate over SSH rather than downloading it from the
proxy itself. Caddy documents [internal HTTPS and CA roots](https://caddyserver.com/docs/automatic-https#local-https),
[reverse proxy header behavior](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults),
and [interface binding](https://caddyserver.com/docs/caddyfile/directives/bind).

Once DNS and certificate trust are set up, open
`https://brunocam.local:8443/ui/` from another LAN device. Use the configured
Clerk sign-in or token-login mode; keep the API bearer token for machine
clients only. Presets, settings, state refresh, and live updates continue
through the same-origin UI API. To stop the proxy without affecting Lugn:

```sh
systemctl --user disable --now lugn-lan-proxy.service
```

For local-only access, visit `http://127.0.0.1:8787/ui/`. An SSH tunnel
remains available for administration when the LAN proxy is stopped:

```sh
ssh -N -L 8787:127.0.0.1:8787 <user>@<host>
```

Then visit `http://127.0.0.1:8787/ui/`.

Once the Clerk settings below are configured, the panel shows Clerk sign-in.
Without them, the panel retains its token-login mode.

Create a Clerk application and set its sign-up mode to **Open** if anyone who
can reach the panel should be able to create an account. Add the exact panel
origin used by the browser to the Clerk instance's allowed origins when
required. Use development keys only for development; Clerk's development
instances are not intended for production workloads. Production keys require
the application's configured domain and HTTPS.

Add this block to `http` in `config.json`, using the environment variable names
that hold your Clerk keys and access policy.

```json
{
  "clerk": {
    "publishableKeyEnv": "CLERK_PUBLISHABLE_KEY",
    "secretKeyEnv": "CLERK_SECRET_KEY_B64",
    "allowedUserIdsEnv": "CLERK_ALLOWED_USER_IDS"
  }
}
```

Set the referenced variables in `$HOME/.config/lugn/lugn.env`. Keep the Clerk
secret key in that mode-0600 file; it is never sent to the browser. The
`CLERK_SECRET_KEY_B64` value must be the key's base64url encoding, matching the
other `_B64` values in this file. Set `CLERK_ALLOWED_USER_IDS=*` to let any
successfully authenticated account in this Clerk instance create a panel
session. This works with Open sign-ups so anyone who can reach the panel can
register and control Lugn. To restrict access later, replace `*` with a
comma-separated list of Clerk user IDs such as `user_example123`. Lugn
continues to require `bearerTokenEnv` for its machine HTTP API.

The wildcard changes which Clerk users are authorized; it does not expose the
panel to the network. Lugn still binds to loopback, validates Clerk sessions,
and applies its origin and CSRF checks. A reverse proxy or tunnel that makes
the panel reachable also makes it available to anyone who can sign in through
the open Clerk instance.

Lugn rejects unconfigured hosts and cross-origin browser requests to prevent
DNS rebinding. The panel shows reported state and command feedback; a dispatch
alone does not prove a physical light changed.

## HTTP API

When `bearerTokenEnv` is set, send the matching bearer token to all routes,
including loopback requests. If it is omitted, unauthenticated access is
available only on the default loopback listener.

```sh
curl -sS -H "Authorization: Bearer $LUGN_API_TOKEN" \
  http://127.0.0.1:8787/health

curl -sS -H "Authorization: Bearer $LUGN_API_TOKEN" \
  http://127.0.0.1:8787/state

curl -sS -H "Authorization: Bearer $LUGN_API_TOKEN" \
  http://127.0.0.1:8787/capabilities

curl -sS -X POST \
  -H "Authorization: Bearer $LUGN_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"input":{"sceneId":"scene.cozy"},"requestId":"manual-1"}' \
  http://127.0.0.1:8787/capabilities/lighting.activateScene
```

`GET /health` reports integration connection states without credential details.
`GET /state` returns the read-only room snapshot. `GET /capabilities` lists the
registered typed operations. `POST /capabilities/<name>` validates its `input`
with the same schema used by the in-process capability registry. Invalid
requests return `400`; unknown operations return `404`. There is no arbitrary
Home Assistant service-call endpoint.

## Control panel authentication

The operational control panel at `/ui/` can use Clerk for human sign-in. Add
this optional section under `http` in `config.json`:

```json
"clerk": {
  "publishableKeyEnv": "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "secretKeyEnv": "CLERK_SECRET_KEY",
  "allowedUserIdsEnv": "CLERK_ALLOWED_USER_IDS"
}
```

Set those three variables in the protected service environment. The allowlist
value can be `*` to allow any Clerk-authenticated user, or a comma-separated
list of Clerk user IDs such as `user_...` to restrict access. Clerk project
settings separately control which accounts can sign up. Use matching test or
live Clerk key pairs. Keep the secret key and `LUGN_API_TOKEN` private; the
publishable key is exposed to the browser for Clerk sign-in.

Enabling Clerk does not remove machine authentication: set `bearerTokenEnv` to
a long random API token variable. `/ui/` uses Clerk sessions, while `/health`,
`/state` and capability routes use the bearer token. Hub dashboards use their
own per-Hub URL tokens and do not use Clerk.

### Home Assistant buttons

Button actions are opt-in. Add a semantic ID and its exact Home Assistant
`button.*` entity under `homeAssistant.buttons`; the example configuration
leaves this mapping empty by default:

```json
"buttons": {
  "button.pc_lock": "button.desktop_lock"
}
```

The read-only discovery command lists available button entity IDs, and
commissioning preflight checks that every configured button entity exists. To
invoke a mapped target, call the fixed `button.press` capability:

```sh
curl -sS -X POST \
  -H "Authorization: Bearer $LUGN_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"input":{"target":"button.pc_lock"}}' \
  http://127.0.0.1:8787/capabilities/button.press
```

The input accepts only the semantic target. The adapter sends Home Assistant's
fixed `button.press` service for the entity in the configured allowlist; callers
cannot supply an entity ID or choose an arbitrary service. A response of
`{"accepted":true}` means Home Assistant accepted the request. Button entities
have no completion feedback here, so this does not prove that a device finished
the action or changed physical state. Map only deliberate button actions.

Optional switch entities are configured under `homeAssistant.switches`, keyed
by Lugn IDs such as `switch.desk_power`. Only configured switches are
controllable, through `switch.set` and `switch.getState`:

```sh
curl -sS -X POST \
  -H "Authorization: Bearer $LUGN_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"input":{"target":"switch.desk_power","state":true}}' \
  http://127.0.0.1:8787/capabilities/switch.set
```

For example, to set a mapped light directly:

```sh
curl -sS -X POST \
  -H "Authorization: Bearer $LUGN_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"input":{"target":"lighting.ceiling","values":{"power":true,"brightness":45}}}' \
  http://127.0.0.1:8787/capabilities/lighting.set
```

## Optional music players

Leave `homeAssistant.music` as `{}` when no music integration is configured.
For each player, configure one distinct entity and the exact allowed source
names from its HA `source_list`:

```json
"music": {
  "music.room": {
    "entityId": "media_player.living_room_wiim",
    "sources": ["Optical", "Bluetooth"]
  },
  "music.desk": {
    "entityId": "media_player.desk",
    "sources": []
  }
}
```

Replace these examples with actual installation entities and source names.
The Home Assistant integration must support the requested action. Lugn does
not create a media integration. With a configured player, it applies the
automatic rules in [Music](MUSIC.md): pause on confirmed empty, short-context
resume or Spotify DJ preset 1 on a qualifying entry between 05:45 and 23:00, no
automatic start/resume from 23:00 until 05:45 (Europe/Stockholm), and away-state suppression. The dashboard's
playback and preset controls are explicit manual requests and remain enabled
while away.

```sh
curl -sS -X POST \
  -H "Authorization: Bearer $LUGN_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"input":{"target":"music.room","volume":0.35}}' \
  http://127.0.0.1:8787/capabilities/music.setVolume
```

Use `music.play` and `music.pause` with `{ "target": "music.room" }`, or
`music.selectSource` with a source from the target's configured allowlist.
`music.fadeVolume` takes a target, 0..1 volume and duration in milliseconds;
`music.cancelFade` stops future steps for that target.
`music.getState` returns observed playback, volume, source, title, availability
and requested values. Check the matching command in `/state` for
`pending`, `confirmed`, `unconfirmed`, `superseded` or `failed`. Confirmation
means HA reported a matching value after request dispatch; physical playback
still needs observation at the device. A failed or timed-out command is not retried.

## Presence and prelight

The optional MQTT adapter subscribes to `${baseTopic}/snapshot`,
`${baseTopic}/availability`, and `${baseTopic}/preview`. It forwards retained
metadata to the STL27L presence adapter, which uses live heartbeat freshness
before accepting snapshot state. Freshness is measured from local receipt on
the monotonic clock, so a wall-clock (NTP) step neither extends nor cuts short
the window. Configure `baseTopic` to the topic prefix
published by the sensor service. A stale/unavailable sensor does not become
`confirmed_empty`; preview only requests a bounded prelight and never changes
occupancy.

Room occupancy is not the same as being home. The Home Assistant tracker
configured under `homeAssistant.homePresence` supplies the separate home/away
fact used to gate automatic lighting and music. See [Home and room presence](#home-and-room-presence).

Set `prelight.targets` to the lights and values useful for a fast approach
response. The preview may arrive before the full occupancy event. Its temporary
lighting is bounded by `maxDurationMs`, held up to `maxHoldMs` while the
preview remains active, and then yields to a confirmed presence or later
explicit capability request. To disable prelight, use an empty
`targets` object.

Home Assistant's `/api/states` endpoint seeds initial observations at startup,
queried once the WebSocket subscription is live (or over REST alone when it is
not up within 2 seconds, drops, or its query fails); the subscription supplies
later `state_changed` updates and every reconnect queries again. This includes
the configured home-presence entity. If that REST query fails too, Lugn stays
available and waits for WebSocket observations. Each query is given 5 seconds,
so a Home Assistant that accepts connections but does not answer can delay
`listening` by about 10 seconds.

## Home and room presence

Lugn keeps the sensor's room occupancy separate from the configured Home
Assistant home-presence entity. The default in `config.example.json` is:

```json
"homePresence": {
  "entity": "device_tracker.lustigkurre"
}
```

The entity may be a `person.*` or `device_tracker.*`. HA state `home` maps to
home; `unknown` and `unavailable` map to unknown; other named zones or
`not_home` map to away. The dashboard shows the last observed home state.

Only an explicit `away` state gates automatic room actions: it blocks
presence-driven scene activation, temporary prelight, music start/resume and
automatic volume changes. If music is already playing, an away update pauses
it. A confirmed-empty room still turns lights off and pauses music. Unknown
home status does not act as away, so a missing or unavailable tracker does not
silently change room-presence policy. It is separately visible as “Hemstatus
okänd” on the Hub page.

Away gating does not disable explicit dashboard controls. The resident can
still select a light preset or manually request music while away. The gate
applies only to automatic actions; keep the dashboard on the trusted local
network as described above.

## Operational boundaries

- The runtime speaks to configured systems only; it does not start, configure,
  or modify a broker, sensor service, or Home Assistant instance.
- MQTT credentials, Home Assistant tokens, and API bearer tokens must come from
  the process environment.
- A reachable MQTT broker does not prove that the sensor is present or fresh;
  check `/health` and the room state.
- Successful API acceptance means Lugn accepted a typed command. Check
  `/state` for observed convergence before treating the physical device as
  confirmed.
- No live Home Assistant, MQTT broker, or STL27L device is contacted by the
  build command.

## Runtime history and restarts

The in-memory state stream retains the newest 256 timing and diagnostic
records. Lighting and switch ledgers retain every pending command plus the
newest 256 terminal commands; the music ledger retains every pending command
plus up to 128 terminal commands. A command that has just completed after
remaining pending is preserved while the oldest other terminal record is
pruned. Old terminal records are pruned as new commands finish. Pending
lighting commands without matching feedback are
terminalized after the 60-second convergence timeout; switch and music
feedback time out after 10 seconds. These limits keep the runtime bounded in
normal operation while leaving active commands attributable until feedback or
timeout.

Runtime command history, command-ID attribution, Home Assistant observations,
sensor presence, diagnostics, and timing records are not persisted. The
separate intent file retains the selected scene, logical desired light values,
manual property ownership, and absolute continuity expiry, plus configured
logical music ownership, Pause and continuity intent. Restart does
not replay old physical commands; the new process starts with unknown presence,
seeds fresh Home Assistant observations, and waits for confirmed occupancy
before reconverging saved intent. Back up the installation config and secret
file separately; the runtime state stream is diagnostic history, not durable
storage.
