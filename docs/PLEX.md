# Plex playback observation

Lugn can watch a Plex Media Server and publish what is playing as the `plex`
domain of the room state. It is **read-only context**: nothing in this document
changes lighting, music or presence. Dynamisk can read it, only when switched
on: see [A film from Plex](DYNAMIC-LIGHTING.md#a-film-from-plex). Another
controller can consume it through `PlexPlaybackSource` (`current()` and
`subscribe(listener)`), the same shape as the artwork palette sources, or from
`state.plex`. With no `plex` section in the configuration nothing here runs and the
state only gains an inert `plex` entry with `reason: "not_configured"`.

## Whose and where

A Plex server serves a household. A session that is playing is not
automatically playing _in this room_, so each session carries two separate
answers, both decided from configuration and never guessed:

| Field                | Values                         | Decided by                                                        |
| -------------------- | ------------------------------ | ----------------------------------------------------------------- |
| `attribution`        | `own`, `other`, `unknown`      | the Plex user (`users`)                                           |
| `placement.location` | `room`, `elsewhere`, `unknown` | the Plex player (`devices`); also `deviceKey`, `computerDeviceId` |

Rules:

- `users` empty: attribution is `unknown` for every session.
- `users` listed: a session whose user id or name (case-insensitive) matches an
  entry is `own` when that entry says `own: true`, otherwise `other`; any user
  not listed is `other`. A session that reports no user at all is `unknown`.
- `devices` are matched in order and the **first** whose fields all match wins.
  `match` may use `machineIdentifier` (exact), `name`, `product` and `platform`
  (case-insensitive); at least one is required. A player no entry matches has
  `location: "unknown"`, never `elsewhere`. A device with `location: "room"`
  must match a `machineIdentifier` or a `name`: a product or platform alone
  names a kind of app, not one player, and is rejected for a room.
- `computerDeviceId` links a player to a computer in `mqtt.computers`, for a
  later consumer that wants to join Plex with that computer's own report.

Both answers are independent: another household member watching on the device
that is in the room is `attribution: "other"`, `location: "room"`. Deciding what
that means is the consumer's job; Dynamisk's film look counts only `own` in the
`room`.

## Setup

1. Give Lugn its own token (below) and put it in the environment, for example in
   the service's env file: `PLEX_TOKEN=...`.
2. Add the section to the JSON configuration:

```json
"plex": {
  "baseUrl": "http://plex.local:32400",
  "tokenEnv": "PLEX_TOKEN",
  "maxAgeMs": 180000,
  "users": [
    { "id": "2", "label": "Me", "own": true },
    { "name": "Guest", "label": "Guest", "own": false }
  ],
  "devices": [
    {
      "id": "living-room-tv",
      "label": "Living room TV",
      "match": { "machineIdentifier": "…", "product": "Plex for Apple TV" },
      "location": "room"
    },
    {
      "id": "office-pc",
      "label": "Office PC",
      "match": { "name": "Office PC" },
      "location": "elsewhere",
      "computerDeviceId": "office"
    }
  ],
  "ignoreMediaTypes": ["clip"]
}
```

3. Check the mapping: `npm run plex:sessions -- --config config.json` prints
   one row per current session (player, product, platform, state, Plex user id,
   attribution, placement, machine id, media type). Titles and user names are
   hidden unless `--titles` is added. Use the machine ids and user ids it shows
   to fill in `devices` and `users`. The command reads the token from the named
   variable, or from `--env-file <path>`.
4. Restart Lugn. The log shows `plex: websocket connected` and
   `plex: observation live (N sessions)`.

| Key                   | Meaning                                                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`             | The server root (`http(s)://host:port`, no path, credentials or query).                                                 |
| `tokenEnv`            | Name of the environment variable that holds the token. The token itself is never in the config.                         |
| `clientIdentifier`    | Lugn's id as a Plex client (8–64 of `A-Za-z0-9._-`). Default: derived from the host name.                               |
| `maxAgeMs`            | 90 000–900 000, default 180 000. How long the last confirmation may be before the reading is stale.                     |
| `users`, `devices`    | As above. Ids must be unique; `computerDeviceId` must exist in `mqtt.computers`.                                        |
| `ignoreMediaTypes`    | `movie`, `episode`, `track`, `clip`, `other`; matching sessions are left out entirely.                                  |
| `publishOtherDetails` | Default `false`. When `true`, titles and Plex user and player names are also published for sessions that are not `own`. |

If the variable named by `tokenEnv` is not set, Lugn still starts: it logs one
line naming the variable, leaves the adapter off and reports
`availability: "unknown"`, `reason: "disabled"`.

## The token

Prefer a token of Lugn's own over the server owner's:

```
npm run plex:link -- --env-file /path/to/lugn.env
```

The helper uses Plex's PIN sign-in: it prints a short code, you enter it at
`https://plex.tv/link` while signed in as the account Lugn should use, and it
writes `PLEX_TOKEN=…` to the file with mode 0600 (merging into an existing file
and refusing to write through a symbolic link). The token is never printed or
logged. It is a per-app token that shows up as "Lugn" under Plex → Settings →
Authorized devices, where it can be revoked without touching anything else.
That is safer than the server owner's own token, which is tied to the whole
account and cannot be revoked per app. Whichever token is used, Lugn only ever
reads the session list.

## What is observed, and how

- **Websocket for "when", `/status/sessions` for "what".** Lugn opens the Plex
  notification websocket (token in a request header, never in a URL). A
  `playing` notification only prompts a re-read of `/status/sessions`; its
  payload is never trusted as state. Bursts are coalesced (about 200 ms) and
  repeats of a state already known (Plex repeats a paused session about every
  ten seconds) cause no read at all.
- **Reconciliation.** The list is read when the websocket connects, after
  relevant notifications, and every 5 minutes as a safety net while the socket
  is healthy. Nothing else polls.
- **Liveness.** A websocket ping goes out every 30 s; no answer within 10 s
  drops the socket (half-open detection). A live socket only vouches for a list
  that was read successfully: while reads fail, pings and frames do not count as
  confirmation and `/status/sessions` is polled as if the socket were down.
- **Websocket down.** Reconnects use exponential backoff from 1 s to 60 s. The
  backoff starts over only after a connection answered a ping or stayed up for
  30 s, so a peer that accepts the upgrade and closes at once is not retried
  every second. Until the socket returns, `/status/sessions` is polled every 15 s
  (every 60 s when no session has been seen for 10 minutes).
- **Per-session history.** Lugn keeps `startedAt` (first seen by Lugn) and
  `stateChangedAt` for each session.

### Session behaviour

| Event                                         | Result                                                                                                           |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| play, pause, resume, buffering                | `state` is `playing`, `paused` or `buffering`; `stateChangedAt` moves only when the state changes.               |
| seek / scrubbing (position jumps, state same) | `viewOffsetMs` is updated; `state` and `stateChangedAt` are not.                                                 |
| ordinary progress                             | Not published. `viewOffsetMs` is the position at `positionObservedAt`; extrapolate while `playing`.              |
| session ends                                  | One `stopped` entry (`stopReason: "ended"`) stays for 10 s, so an end differs from "unknown", then is removed.   |
| new playback on the same player               | A new `sessionKey`: the old one ends, the new one starts with a new `startedAt`.                                 |
| Plex restarts                                 | All known sessions end with `stopReason: "server_restart"` when they vanish after the server or socket was lost. |
| out-of-order or duplicate notifications       | Harmless: state is always rebuilt from a read.                                                                   |

`stopReason: "server_restart"` is a heuristic: every known session vanished at
the first read after an interruption (a failed request or a lost socket). It
can also be reported when the last session genuinely ended during a network
blip; both mean "ended".

## Honesty rules

The observation mirrors the computer observation: **unknown never means nothing
is playing.**

- `availability: "online"`, `freshness: "fresh"`, `reason: "live"`: the list was
  confirmed within `maxAgeMs` (a healthy websocket's ping answers count as
  confirmation, but only while the last read succeeded). Only then are `sessions` filled, and an empty list means
  nothing is playing.
- Otherwise `sessions` is **always empty** and the reason says why:
  `awaiting_state` (not read yet), `stale` (no confirmation for `maxAgeMs`),
  `unreachable` (`availability: "offline"`: the server could not be reached),
  `unauthorized` (token rejected; immediate), `malformed` (the answer could not
  be interpreted), `disabled` (token variable not set), `stopped` (Lugn is
  shutting down), `not_configured`.
- A list containing a session Lugn cannot interpret (for example a state it does
  not know) is rejected whole: an unreadable session must not look like an ended
  one.
- A position or duration outside a believable range (more than ten years) is
  treated as not reported. An observation is never more than 64 sessions,
  live ones first and just-ended ones filling what is left. If an observation
  still fails validation it is published as `reason: "malformed"` with no
  sessions, never silently dropped in favour of an older one.
- A field Plex does not report stays unknown (`local: null`, `durationMs: null`,
  `attribution: "unknown"`) and is never defaulted to a reassuring value.

## Privacy

- Titles, user names and player names are state, like the computer's media
  titles: they appear in the state API and the state stream, and nowhere else.
  They are published only for sessions whose attribution is `own`. For any other
  session (`other` or `unknown`) `title` and `grandparentTitle` are `null` and
  `user.name` and `player.name` are empty; the Plex user id and the player id,
  product and platform stay, because attribution and placement need them. Set
  `publishOtherDetails: true` to publish them for every session. They are never
  written to the log. Log lines carry only counts and reason
  codes (for example `read failed (ECONNREFUSED)`).
- Titles are shortened to 120 characters. Poster, summary, address and
  other fields Plex returns are not kept.
- Plex readings are ephemeral: never persisted and never restored at start.
- A plain `http` `baseUrl` to a host that is not on a private network (not
  loopback, RFC 1918, link-local, CGNAT/Tailscale, `.local`, `.lan` or a bare
  host name) logs a startup warning, because the token is sent unencrypted.
- The token is read from the environment at start, sent only as a request
  header, and removed from every log line and error. `plex:sessions` prints no
  titles or user names unless asked.

## Limits

- Read-only: no playback is started, paused or moved.
- One server per Lugn instance. Remote (relayed) sessions are listed like any
  other; they are told apart only by player and user.
- Plex reports positions in whole milliseconds as of its last timeline update; a
  paused or buffering session's position can be a few seconds old.
- Websocket and polling intervals are fixed; only `maxAgeMs` is configurable.
- Lighting uses it only through Dynamisk's optional film look (off by default); nothing else acts on it, and music is not touched.
