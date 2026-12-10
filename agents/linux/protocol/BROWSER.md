# Browser and window context v1 (additive)

Optional, off by default. It adds two **optional** fields to the observation
object of the computer state v1 snapshot (`state.schema.json`): `browser` and
`visible_applications`. Publishers that do not collect them omit the fields;
consumers must treat a missing field as unknown, exactly like `null`. Existing
v1 consumers ignore unknown fields. No topic, QoS or liveness rule changes.

```text
Zen/Firefox ──native messaging──> lugn-browser-host ──Unix socket──> lugn-linux-agent ──MQTT state──> Lugn
 (extension)      (stdio frames)     (tiny std-only        (0600, same uid)   (browser.rs)
                                       forwarder)
KWin script ──D-Bus ObserveWindows(json)──────────────────────────> lugn-linux-agent
```

## Why native messaging and a Unix socket

- Only the extension ID named in the native host manifest's `allowed_extensions`
  can start the host. Web pages and other extensions cannot reach it.
- There is no TCP port, no WebSocket and no HTTP server, so nothing on the LAN or
  in a local web page can connect. The socket is `$XDG_RUNTIME_DIR/lugn-linux-agent/browser.sock`
  in a mode-0700 directory, mode 0600, and the agent accepts only the same uid
  (`SO_PEERCRED`).
- The host is a small `std` Rust program that copies frames. It retries the agent
  socket with backoff (250 ms doubling to 5 s) and, so that an agent restart needs
  no browser restart, remembers only the latest `hello` and `snapshot` frame to
  replay to the new connection. A frame the agent answers with an `error` is not
  replayed.
- The agent keeps **one connection per browser**, keyed by the `browser` name of
  the `hello` (or snapshot). A connection from the same browser replaces that
  browser's older one; a connection from another browser leaves it alone, so
  Zen and Firefox (or two profiles with different names) can run together. The
  published `browser` block is the one of a browser that has focus, else the most
  recently updated one, and it changes only when that choice or its content
  changes. It is unknown only when no connected browser has fresh data.

## What is and is not collected

Collected, per browser window: whether it has focus, its window state, and for
its **active tab only**: a fixed **category** and **site key** (derived inside
the browser from the host name, never sent), whether it is audible/visible, the
YouTube **page kind** (watch, results, home, ...), and for video sites the
player state (playing, paused, buffering, ended), whether the video element is
full screen, whether an advertisement is showing, and a few timestamps
(state change, video change, last interaction **time** inside the video page).
Tabs that are not active are reduced to category, site, media state and audible.

Never collected or sent: URLs, paths, query strings, page titles, tab titles,
history, bookmarks, page text, form data, key values, cookies, screenshots,
the host name of any site that is not in the extension's fixed site table.
Interaction is a single "last input happened at" timestamp on a video page; the
content script reads no key or pointer values. The agent re-validates every
field against closed sets and bounds, so a compromised extension still cannot
smuggle free text through the agent.

## Native messaging frames (extension to host to agent)

Standard WebExtension native messaging framing: a 32-bit unsigned length in
native byte order (little endian on x86-64 and arm64), then UTF-8 JSON. The
host forwards frames unchanged in both directions. Maximum frame: 64 KiB
(browser to host) / 1 MiB is the browser's own limit for host to browser.

### Browser to agent

```json
{
  "type": "hello",
  "protocol": 1,
  "extension_version": "0.1.0",
  "browser": "zen"
}
```

`browser` matches `^[a-z0-9_-]{1,24}$`. It is optional on every later frame. The
agent does not require `hello` before a snapshot (a restarted agent gets the
replayed `hello` first, but a lost one only costs the name, default `browser`).
`seq` must rise within one connection; a new connection accepts any first value.

```json
{
  "type": "snapshot",
  "protocol": 1,
  "seq": 12,
  "at_ms": 1792152000000,
  "focused": true,
  "windows": [
    {
      "focused": true,
      "focused_at_ms": 1792151990000,
      "state": "fullscreen",
      "tab": {
        "category": "video",
        "site": "youtube",
        "page": "watch",
        "page_at_ms": 1792151900000,
        "activated_at_ms": 1792151800000,
        "audible": true,
        "visible": true,
        "media": {
          "state": "playing",
          "state_at_ms": 1792151950000,
          "changed_at_ms": 1792151900000,
          "fullscreen": true,
          "ad": false,
          "live": false,
          "interaction_at_ms": 1792151999000
        }
      }
    }
  ],
  "background": [
    {
      "category": "music",
      "site": "youtube_music",
      "state": "playing",
      "audible": true
    }
  ]
}
```

- `at_ms` is the extension's wall clock (`Date.now()`) when it assembled the
  snapshot. The agent uses its **own** receipt time as the authority for freshness
  and only uses `at_ms` to convert the other timestamps to ages.
- A snapshot is **complete**: it replaces the previous one. The extension sends
  one after every change (the first after a quiet spell at once, later ones
  within 250 ms of it as one trailing snapshot) and a keepalive
  every 15 seconds. `seq` increases by one per snapshot, starting at 1 for each
  connection.
- `windows` has at most 8 entries and `background` at most 6; **more is a
  `malformed` frame, so the extension must truncate** (focused window first). `tab` is `null` when the window has no
  scriptable active tab. `media` is `null` when the tab has no recognised player.
  `page`, `page_at_ms` and the other nullable timestamps may be `null`.
- Closed sets (anything else invalidates the frame):
  - window `state`: `normal`, `maximized`, `fullscreen`, `minimized`.
  - `category`: `video`, `music`, `assistant`, `mail`, `learning`, `docs`, `code`,
    `social`, `search`, `news`, `shopping`, `other`.
  - `page`: `watch`, `shorts`, `home`, `results`, `channel`, `playlist`, `live`,
    `other`.
  - media `state`: `loading`, `playing`, `paused`, `buffering`, `ended`.
  - `site`: `^[a-z][a-z0-9_]{0,23}$` or `null` (the extension's table decides).
- `background` lists tabs that are not the active tab of any window but are
  audible or hold a recognised player that is playing; its `state` is the player
  state or `null` for an audible tab without a recognised player.

### Agent to browser

The agent answers `hello` with `{ "type": "welcome", "protocol": 1 }` and sends
`{ "type": "error", "reason": "<fixed code>" }` before closing on a malformed
frame (`malformed`, `unsupported_protocol`, `too_large`, `rate_limited`). The
host adds `{ "type": "error", "reason": "agent_unavailable" }` while the socket
cannot be reached. Rate limit: 20 frames per second, bursts of 40.

## Published observation

When enabled and a snapshot is fresh (younger than 45 seconds), the state
snapshot's `observations.browser` is:

```json
{
  "name": "zen",
  "updated_ms": 1792152000100,
  "focused": true,
  "windows": [
    {
      "focused": true,
      "focused_ms": 1792151990000,
      "state": "fullscreen",
      "tab": {
        "category": "video",
        "site": "youtube",
        "page": "watch",
        "page_ms": 1792151900000,
        "activated_ms": 1792151800000,
        "audible": true,
        "visible": true,
        "media": {
          "state": "playing",
          "state_ms": 1792151950000,
          "changed_ms": 1792151900000,
          "fullscreen": true,
          "ad": false,
          "live": false,
          "interaction_ms": 1792151999000
        }
      }
    }
  ],
  "background": [
    {
      "category": "music",
      "site": "youtube_music",
      "state": "playing",
      "audible": true
    }
  ]
}
```

All `*_ms` fields are absolute wall-clock Unix milliseconds of **the desktop**,
re-based by the agent from the extension's clock using
`agent_receipt_time - (snapshot.at_ms - field)` so a skewed extension clock
cannot shift them. Future values are clamped to `updated_ms`. `browser` is
`null` (or omitted) while the host is not connected, the extension is silent
for 45 seconds, or the agent was configured without browser support.

`updated_ms` is the agent's receipt time of the extension's last _published_
snapshot. It does not move on the agent's own heartbeat, so a consumer can tell a
stale browser feed from a fresh agent heartbeat.

### When the agent publishes

A snapshot becomes a `change` publication (state plus `state_changed` event) only
when it differs semantically from the last published one: any field, a timestamp
moved by more than 2 s, or `interaction_ms` moved by more than 10 s (it follows
the pointer, so it is deliberately coarse). A keepalive that changes nothing is
not published, except that the observation is refreshed (new `updated_ms`, again a
`change`) when the last publication is at least 20 s old; the agent's normal
heartbeat then carries it. With the extension's 15 s keepalive that is at most one
extra publication per 30 s while the browser is idle, and never more than the
heartbeat otherwise, so a consumer `maxAge` of 90 s is comfortably met.

## Visible applications (KWin)

`observations.visible_applications` is `null`/omitted (unknown) or an array of at
most 16 windows that are on the current desktop and not minimized, top of the
stacking order first:

```json
{
  "app_id": "zen",
  "resource_class": "zen",
  "fullscreen": false,
  "active": false,
  "share_pct": 45,
  "output": 0
}
```

`share_pct` is the share of the window's output (screen) that is **visible** of
it, that is not covered by windows above it, rounded to the nearest 5 and 0-100.
Windows below 5 % are omitted. `output` is optional: a small opaque number (0-255)
for the screen the share refers to, so windows with the same number share a
screen. It is only meaningful within one list (numbers are not stable across
messages or restarts) and means nothing else. A consumer that adds shares
across windows must do it per `output`; entries without it are one group, as
before, and consumers that predate the field ignore it. No captions are reported. The KWin script sends
the list as one JSON array string to `org.lugn.LinuxAgent.ObserveWindows`; the
agent accepts it only from KWin's unique bus name, rejects unknown fields, a
share above 100, an `output` above 255 or more than 16 KiB, truncates to 16 entries (strings 512
bytes) and coalesces bursts to one update per 250 ms (leading edge immediate).
The script only reports when the agent prepended `var LUGN_VISIBLE_WINDOWS = true;`
(configuration `visible_windows_enabled`); otherwise it connects nothing. The
script sends a call only when the rounded list changed. The list becomes unknown
(omitted) whenever KWin or the script is lost. This is a plain
observation: nothing is moved, focused or captured.

## Configuration (agent)

```toml
browser_enabled = false            # opt in; also needs the extension and host
# browser_socket = "/run/user/1000/lugn-linux-agent/browser.sock"   # tests only
visible_windows_enabled = false    # opt in to the KWin visible application list
```

## Install

`scripts/install.sh --browser` installs `lugn-browser-host` to `~/.local/bin`
and the native messaging manifest to `~/.mozilla/native-messaging-hosts/`
(Firefox and Zen). The manifest allows only the extension ID
`lugn-browser@lugn.local`. See `agents/browser-extension/README.md` for loading
the extension.
