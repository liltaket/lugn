# Lugn Browser Context (Firefox, Zen)

A small WebExtension that tells the local Lugn desktop agent which kind of page
is in front of you and what the video player on it is doing. Lugn's Dynamisk
lighting uses that to stay dark when you pause a video or look for the next
one, and to follow quickly when you start something else.

It talks to nothing but the local agent: no server, no account, no network
request. The path is

```text
extension ── native messaging ──> lugn-browser-host ── Unix socket ──> lugn-linux-agent ── MQTT ──> Lugn
```

The wire contract, the privacy rules and the agent side are in
[`agents/linux/protocol/BROWSER.md`](../linux/protocol/BROWSER.md).

## What it sends

For each normal (non-private) window: whether it has focus, its state, and for
its **active tab**: a fixed category (`video`, `mail`, `assistant`, `learning`,
...), a site key from a built-in table (`youtube`, `chatgpt`, `gmail`, `canvas`,
...), the YouTube page kind (`watch`, `results`, `home`, ...), whether the tab
makes sound, and for video sites the player state (`playing`, `paused`,
`buffering`, `loading`, `ended`), full screen, whether an advertisement is
showing and a few timestamps. Tabs that are not in front are reduced to
category, site and player state.

It never sends addresses, paths, queries, page or tab titles, history, page
text, form data, key values or pointer positions. A site that is not in
[`src/sites.ts`](src/sites.ts) is just `other` with no name. Interaction is one
coarse "the page was last used at" time, updated at most every 30 seconds; the
content script reads no key or pointer values. Private windows are never
reported (`incognito: not_allowed`).

## Resource use

- No polling: everything is driven by browser events. The first change after a
  quiet spell (play, pause, full screen, another tab or window in front) is sent
  at once; further changes within 250 ms of it go out together as one snapshot
  of the final state at the end of that window, so a burst of tab events or of
  YouTube's player events gives at most two snapshots. A snapshot identical to
  the last is not sent again. The page script does the same with a 100 ms
  window before it tells the background script.
- Every snapshot asks the browser for all windows and tabs. Most tab events (a
  background tab finishing loading) change nothing, so those ask at most once
  per 250 ms, also during a session restore; player changes, tab activation and
  window focus may ask again 100 ms after the last query.
- A 15 second keepalive tells the agent the browser is alive.
- The content script runs only on the listed video sites; it adds capture-phase
  listeners and, per player event, one small message.
- The native host blocks on I/O; it uses no CPU while idle.

## Build

```sh
npm ci                                       # once, from the repository root
node agents/browser-extension/scripts/build.mjs   # writes agents/browser-extension/dist/lugn-browser-context-<version>.xpi
```

## Install

1. Install the native host and agent with browser support (this needs the
   agent configured with `browser_enabled = true`):

   ```sh
   cd agents/linux
   cargo build --release --locked
   ./scripts/install.sh --browser
   systemctl --user restart lugn-linux-agent
   ```

   `--browser` copies `lugn-browser-host` to `~/.local/bin` and writes the native
   messaging manifest `~/.mozilla/native-messaging-hosts/lugn_browser_host.json`.
   The manifest allows only the extension ID `lugn-browser@lugn.local`.

2. Load the extension. It is not signed by Mozilla, so choose one:
   - **Temporary** (gone at browser restart): `about:debugging#/runtime/this-firefox`
     → _Load Temporary Add-on_ → select `manifest.json` in
     `agents/browser-extension/dist/unpacked/`.
   - **Permanent in Zen** (and Firefox Developer Edition, Nightly, ESR): Zen does
     not enforce add-on signatures, but the preference defaults to on. In
     `about:config` set `xpinstall.signatures.required` to `false`, then open the
     `.xpi` file in the browser and accept it. This relaxes a safety check of the
     whole browser; only do it if you accept that.

3. Open a YouTube video. `journalctl --user -u lugn-linux-agent` stays quiet; the
   agent's `browser` block appears in the next state snapshot, and Lugn's
   computer section shows it.

## Develop and test

The logic that decides anything lives in plain modules with no browser API:
`sites.ts` (address → category), `model.ts` (what is in a snapshot),
`publisher.ts` (connection, coalescing, keepalive, reconnect). `background.ts`
only wires browser events to them. `content-video.ts` is the page script and is
tested against a fake page. From the repository root:

```sh
npx vitest run tests/browser-extension.test.ts
```

To try it against a local test page, build with
`--extra-match 'http://127.0.0.1/*'` (the package is then named `-test`; never
install that one for daily use).

## Remove

Remove the add-on in `about:addons`, delete
`~/.mozilla/native-messaging-hosts/lugn_browser_host.json` and set
`browser_enabled = false` (or remove it) in the agent's configuration.
