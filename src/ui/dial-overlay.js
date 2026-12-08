// The lamp15 dial on the Hub, iDrive style. Lugn pushes each dial event on
// the state stream as a small `dial` event (display.js passes it on as
// `lugn:dial`), ahead of any snapshot, so the Hub answers the knob at once:
//
//   brightness  a centred card: Ljusstyrka, the level the dial takes the lit
//               lights to and a bar; gone 1.5 s after the last click.
//   scenes      press and turn: a strip of the scenes with the highlighted one
//               in the middle. Nothing is selected while it moves; Lugn
//               selects the highlighted scene once the knob has been still,
//               and the strip confirms it briefly.
//   toast       what a press or a long press did.
//
// It sits in the middle of the 600 px canvas, clear of the navbar's top row
// and scene dock, takes no taps, and changes only opacity and transform.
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
  const ITEM = 184;
  const GAP = 12;
  const HIDE_MS = {
    brightness: 1500,
    browsing: 4000,
    selected: 1300,
    toast: 1800,
  };
  // A view that waited behind a slow stream is history by now.
  const STALE_MS = 2500;

  let hideTimer = 0;
  let stripKey = '';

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

  function showScenes(view) {
    const key = view.scenes.map((scene) => scene.id).join('\n');
    if (key !== stripKey) {
      stripKey = key;
      track.replaceChildren(
        ...view.scenes.map((scene) => {
          const item = document.createElement('span');
          item.className = 'do-scene';
          item.textContent = scene.name;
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

  function show(view) {
    if (!view || typeof view.kind !== 'string') return;
    if (typeof view.at === 'number' && serverNow() - view.at > STALE_MS) return;
    overlay.dataset.role = role();
    if (view.kind === 'brightness') showBrightness(view);
    else if (view.kind === 'scenes' && Array.isArray(view.scenes))
      showScenes(view);
    else if (view.kind === 'toast' && typeof view.title === 'string')
      showToast(view);
    else return;
    overlay.dataset.kind = view.kind;
    overlay.dataset.visible = 'true';
    if (overlay.hidden) overlay.hidden = false;
  }

  window.addEventListener('lugn:dial', (event) => {
    try {
      show(
        typeof event.detail === 'string'
          ? JSON.parse(event.detail)
          : event.detail,
      );
    } catch {
      // A view that cannot be read is skipped; the next one draws.
    }
  });

  // For the loopback preview and tests.
  globalThis.lugnDial = { show };
})();
