// The lamp15 dial on the Hub, iDrive style. Lugn pushes each dial event on
// the state stream as a small `dial` event (display.js passes it on as
// `lugn:dial` with the moment it arrived), ahead of any snapshot, so the Hub
// answers the knob at once:
//
//   brightness  a centred card: Ljusstyrka, the level the dial takes the lit
//               lights to and a bar; gone 1.5 s after the last click.
//   volume      the same card for the music player: Volym, the level and
//               what is playing.
//   scenes      press and turn: a strip of the scenes with the highlighted one
//               in the middle. Nothing is selected while it moves; Lugn
//               selects the highlighted scene once the knob has been still,
//               and the strip confirms it briefly.
//   toast       what a press or a long press did.
//
// Made to be read across the room: large type, solid surfaces, a highlighted
// scene in the Hub's accent. Every view is drawn in the next animation frame
// (only the newest, if several arrive within one), and motion takes at most
// 120 ms, so the number never trails the knob. It sits in the middle of the
// 600 px canvas, clear of the navbar's top row and scene dock, takes no taps,
// and changes only opacity and transform.
//
// Once a minute at most the Hub reports how long views took from arriving to
// being on screen (a `dial` probe phase in Lugn's journal).
(() => {
  'use strict';

  const overlay = document.getElementById('dial-overlay');
  if (!overlay) return;
  const label = overlay.querySelector('.do-label');
  const value = overlay.querySelector('.do-value-number');
  const unit = overlay.querySelector('.do-value-unit');
  const fill = overlay.querySelector('.do-bar-fill');
  const meta = overlay.querySelector('.do-meta');
  const strip = overlay.querySelector('.do-strip');
  const track = overlay.querySelector('.do-track');
  const stripState = overlay.querySelector('.do-strip-state');

  // Item width and gap of the scene strip (dial-overlay.css), so centring the
  // highlighted scene needs no layout read.
  const ITEM = 300;
  const GAP = 20;
  const HIDE_MS = {
    brightness: 1500,
    volume: 1500,
    browsing: 4000,
    selected: 1300,
    toast: 1800,
  };
  // A view that waited behind a slow stream is history by now.
  const STALE_MS = 2500;
  const REPORT_MS = 60_000;
  const PROBE_URL = `${location.pathname.replace(/\/?$/, '/')}display-api/probe`;

  let hideTimer = 0;
  let stripKey = '';
  let frame = 0;
  /** The newest view waiting for the next frame, with when it arrived. */
  let pending = null;
  const stats = { paint: [], coalesced: 0, stale: 0 };
  let reportTimer = 0;

  function fit() {
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (!width || !height) return;
    const zoom = Math.min(height / 600, width / 900);
    overlay.style.zoom = String(zoom);
    overlay.style.setProperty('--W', `${width / zoom}px`);
  }
  fit();
  window.addEventListener('resize', fit);

  function text(el, next) {
    if (el && el.textContent !== next) el.textContent = next;
  }

  function serverNow() {
    return typeof estimatedServerNow === 'function'
      ? estimatedServerNow()
      : Date.now();
  }

  function role() {
    return document.getElementById('app-root')?.dataset.role ?? 'unknown';
  }

  function hideLater(ms) {
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => {
      overlay.dataset.visible = 'false';
    }, ms);
  }

  function lights(count) {
    return count === 1 ? '1 lampa' : `${count} lampor`;
  }

  function showBrightness(view) {
    text(label, 'Ljusstyrka');
    if (view.percent === null) {
      text(value, '–');
      text(unit, '');
      fill.style.transform = 'scaleX(0)';
      text(meta, 'Ingen lampa är tänd');
    } else {
      text(value, String(view.percent));
      text(unit, '%');
      fill.style.transform = `scaleX(${Math.max(0.01, view.percent / 100)})`;
      text(meta, lights(view.lights));
    }
    hideLater(HIDE_MS.brightness);
  }

  function showVolume(view) {
    text(label, 'Volym');
    if (view.percent === null) {
      text(value, '–');
      text(unit, '');
      fill.style.transform = 'scaleX(0)';
    } else {
      text(value, String(view.percent));
      text(unit, '%');
      fill.style.transform = `scaleX(${Math.max(0.01, view.percent / 100)})`;
    }
    text(meta, typeof view.detail === 'string' ? view.detail : '');
    hideLater(HIDE_MS.volume);
  }

  function showScenes(view) {
    const key = view.scenes.map((scene) => scene.id).join('\n');
    if (key !== stripKey) {
      stripKey = key;
      track.replaceChildren(
        ...view.scenes.map((scene) => {
          const item = document.createElement('span');
          item.className = 'do-scene';
          // Its own box, so the name stays above the highlight layer.
          const name = document.createElement('span');
          name.className = 'do-scene-name';
          name.textContent = scene.name;
          item.append(name);
          return item;
        }),
      );
    }
    track.style.transform = `translateX(${-(view.index * (ITEM + GAP) + ITEM / 2)}px)`;
    Array.prototype.forEach.call(track.children, (item, index) => {
      const on = index === view.index;
      if ((item.dataset.on === 'true') !== on) item.dataset.on = String(on);
    });
    strip.dataset.state = view.state;
    text(
      stripState,
      view.state === 'selected' ? 'Valt' : 'Vrid och vänta för att välja',
    );
    hideLater(view.state === 'selected' ? HIDE_MS.selected : HIDE_MS.browsing);
  }

  function showToast(view) {
    text(label, view.title);
    text(meta, view.detail ?? '');
    hideLater(HIDE_MS.toast);
  }

  /** Draws a view now; false when it is too old or cannot be read. */
  function show(view) {
    if (!view || typeof view.kind !== 'string') return false;
    if (typeof view.at === 'number' && serverNow() - view.at > STALE_MS) {
      stats.stale += 1;
      return false;
    }
    overlay.dataset.role = role();
    if (view.kind === 'brightness') showBrightness(view);
    else if (view.kind === 'volume') showVolume(view);
    else if (view.kind === 'scenes' && Array.isArray(view.scenes))
      showScenes(view);
    else if (view.kind === 'toast' && typeof view.title === 'string')
      showToast(view);
    else return false;
    overlay.dataset.kind = view.kind;
    overlay.dataset.visible = 'true';
    if (overlay.hidden) overlay.hidden = false;
    return true;
  }

  const nextFrame =
    typeof window.requestAnimationFrame === 'function'
      ? (callback) => window.requestAnimationFrame(callback)
      : (callback) => window.setTimeout(callback, 16);

  // A task posted from the frame callback runs once that frame is painted.
  const afterPaint = (() => {
    if (typeof MessageChannel !== 'function')
      return (callback) => window.setTimeout(callback, 0);
    const channel = new MessageChannel();
    const callbacks = [];
    channel.port1.onmessage = () => callbacks.shift()?.();
    return (callback) => {
      callbacks.push(callback);
      channel.port2.postMessage(0);
    };
  })();

  function draw() {
    frame = 0;
    const next = pending;
    pending = null;
    if (!next || !show(next.view)) return;
    if (typeof next.arrivedAt === 'number')
      afterPaint(() => note(performance.now() - next.arrivedAt));
  }

  function queue(view, arrivedAt) {
    if (pending) stats.coalesced += 1;
    pending = { view, arrivedAt };
    if (!frame) frame = nextFrame(draw);
  }

  // ── Arrival to frame, reported at most once a minute ──

  function note(ms) {
    if (stats.paint.length < 600) stats.paint.push(ms);
    if (!reportTimer) reportTimer = window.setTimeout(report, REPORT_MS);
  }

  function report() {
    reportTimer = 0;
    const sorted = [...stats.paint].sort((a, b) => a - b);
    if (sorted.length === 0) return;
    const at = (share) =>
      Math.round(sorted[Math.floor((sorted.length - 1) * share)] * 10) / 10;
    const data = {
      role: role(),
      views: sorted.length,
      paintP50: at(0.5),
      paintP95: at(0.95),
      paintMax: at(1),
      coalesced: stats.coalesced,
      stale: stats.stale,
    };
    Object.assign(stats, { paint: [], coalesced: 0, stale: 0 });
    if (typeof fetch !== 'function') return;
    void fetch(PROBE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ run: 'dial', phase: 'dial', data }),
    }).catch(() => undefined);
  }

  window.addEventListener('lugn:dial', (event) => {
    try {
      const detail = event.detail;
      const raw =
        detail && typeof detail === 'object' && 'data' in detail
          ? detail.data
          : detail;
      queue(typeof raw === 'string' ? JSON.parse(raw) : raw, detail?.arrivedAt);
    } catch {
      // A view that cannot be read is skipped; the next one draws.
    }
  });

  // For the loopback preview and tests.
  globalThis.lugnDial = { show };
})();
