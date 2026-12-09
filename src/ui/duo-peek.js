// Duo peeks in (the Duolingo reminder, docs/DUOLINGO.md): while the payload
// carries a `duolingo.nudge`, Duo looks in over the page the Hub shows, says
// his line, and slips away again when the nudge ends. No page changes.
//
// Where: on Hem he takes the cover art's place (or, without a large cover,
// the clock's), so the dashboard's controls stay free; he rises from the
// bottom of that card. On every other page he rises over the bottom right
// corner with his line in a bubble.
//
// His face follows the stage of the evening (data-stage 1–5): the lids sink,
// the brows go from sad (3) to angry (4) to furious (5); from stage 4 the
// screen's edges glow red while he is there. Under the title: the streak and,
// from stage 3, the time left until midnight (by the second at stage 5). Two
// answers: "Klart!" asks Duolingo now and "Inte ikväll" ends the evening's
// reminders. A test from the control panel gets a single "Stäng".
//
// Only opacity and transform are animated; the countdown changes text.
(() => {
  'use strict';

  const root = document.getElementById('duo-peek');
  if (!root) return;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const DUO_URL = `${typeof BASE_PATH === 'string' ? BASE_PATH : './'}display-api/duolingo`;
  const STAGES = new Set([1, 2, 3, 4, 5]);

  const title = root.querySelector('.dp-title');
  const line = root.querySelector('.dp-line');
  const actions = root.querySelector('.dp-actions');
  root.querySelector('.dp-owl').append(owl());
  // The streak and the countdown, under the title.
  const meta = document.createElement('span');
  meta.className = 'dp-meta';
  meta.hidden = true;
  const streakText = document.createElement('b');
  const leftText = document.createElement('span');
  meta.append(flame(), streakText, leftText);
  title.after?.(meta);
  // The red edges (stages 4 and 5), under Duo and over the page.
  const vignette = document.createElement('div');
  vignette.className = 'dp-vignette';
  vignette.setAttribute('aria-hidden', 'true');
  root.before?.(vignette);

  const find = (selector) => document.querySelector?.(`#app-root ${selector}`);
  const box = (element) => element?.getBoundingClientRect?.() ?? null;
  const radius = (element) =>
    window.getComputedStyle?.(element)?.borderTopLeftRadius || '22px';

  /**
   * The places on Hem Duo may take for a peek, best first. Each shows and
   * does nothing a short peek must leave reachable: the cover art (down to
   * the title, never the music controls), the 3D print's card, and the clock
   * and air values above the scenes. Each gives its rectangle, or null when
   * it is not on screen or too small for him.
   */
  const DOCKS = [
    () => {
      const art = box(find('#music-artwork-image'));
      if (!art || art.width < 300) return null;
      // Down to the title, which stays readable under him.
      const title = box(find('#music-now-playing'));
      const bottom =
        title && title.height > 0 && title.top > art.top
          ? Math.min(art.bottom, title.top - 8)
          : art.bottom;
      if (bottom - art.top < 260) return null;
      const card = find('.music-feature');
      const r = card ? radius(card) : '22px';
      return {
        rect: {
          left: art.left,
          right: art.right,
          top: art.top,
          bottom,
          width: art.width,
          height: bottom - art.top,
        },
        radius: `${r} ${r} 0 0`,
      };
    },
    () => {
      const card = find('#print-activity');
      const rect = box(card);
      if (!rect || rect.width < 300 || rect.height < 200) return null;
      return { rect, radius: radius(card) };
    },
    () => {
      const grid = box(find('#scene-grid'));
      if (!grid || grid.width < 420 || grid.top < 170) return null;
      const top = Math.max(0, grid.top - 208);
      return {
        rect: {
          left: grid.left,
          right: grid.right,
          top,
          bottom: grid.top - 10,
          width: grid.width,
          height: grid.top - 10 - top,
        },
        radius: '22px',
      };
    },
  ];

  /** The nudge on screen, or null. */
  let shown = null;
  /** Nudges that have already slipped away, so they do not come back. */
  const gone = new Set();
  let leaveTimer = 0;
  let hideTimer = 0;
  let tickTimer = 0;
  let busy = false;

  const serverNow = () =>
    typeof estimatedServerNow === 'function'
      ? estimatedServerNow()
      : Date.now();

  function current() {
    const payload = typeof latestPayload === 'undefined' ? null : latestPayload;
    const nudge = payload?.duolingo?.nudge;
    if (!nudge || !Number.isInteger(nudge.id) || gone.has(nudge.id))
      return null;
    if (typeof nudge.until === 'number' && nudge.until <= serverNow())
      return null;
    return nudge;
  }

  function button(label, body, main = false) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = main ? 'dp-act dp-main' : 'dp-act';
    node.textContent = label;
    node.addEventListener('click', () => void act(body));
    return node;
  }

  /** Takes a place on Hem when one is on screen; else the corner. */
  function place() {
    if (!root.style) return;
    const view = box(root.parentElement);
    let dock = null;
    for (const candidate of DOCKS) {
      dock = view ? candidate() : null;
      const rect = dock?.rect;
      // Off screen (another page, or one passing by): not this one.
      if (
        rect &&
        (rect.left < view.left - 1 ||
          rect.top < view.top - 1 ||
          rect.right > view.right + 1 ||
          rect.bottom > view.bottom + 1)
      )
        dock = null;
      if (dock) break;
    }
    if (!dock) {
      delete root.dataset.dock;
      for (const name of ['left', 'top', 'width', 'height', 'borderRadius'])
        root.style[name] = '';
      root.style.removeProperty?.('--dp-clear');
      return;
    }
    const left = dock.rect.left - view.left;
    const top = dock.rect.top - view.top;
    root.dataset.dock = 'card';
    root.style.left = `${left}px`;
    root.style.top = `${top}px`;
    root.style.width = `${dock.rect.width}px`;
    root.style.height = `${dock.rect.height}px`;
    root.style.borderRadius = dock.radius;
    // The Bed Hub's own overlay owns x 896–1024, y 0–72: no text under it.
    const clear = left + dock.rect.width > 896 && top < 72 ? 72 - top - 8 : 0;
    root.style.setProperty?.('--dp-clear', `${Math.max(0, clear)}px`);
  }

  const two = (value) => String(value).padStart(2, '0');

  /** "47 min kvar", "1 h 12 min kvar", and "24 min 09 s kvar" at stage 5. */
  function tick() {
    window.clearTimeout(tickTimer);
    const nudge = shown;
    if (!nudge) return;
    const payload = typeof latestPayload === 'undefined' ? null : latestPayload;
    const streak = payload?.duolingo?.streak;
    streakText.textContent =
      Number.isInteger(streak) && streak > 0
        ? `${streak} ${streak === 1 ? 'dag' : 'dagar'}`
        : '';
    const ends = nudge.streakEndsAt;
    const left =
      typeof ends === 'number' ? Math.max(0, ends - serverNow()) : null;
    let text = '';
    if (left !== null && nudge.stage >= 3) {
      const seconds = Math.ceil(left / 1000);
      const minutes = Math.ceil(seconds / 60);
      if (nudge.stage >= 5 && seconds < 3600)
        text = `${Math.floor(seconds / 60)} min ${two(seconds % 60)} s kvar`;
      else if (minutes >= 60)
        text = `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''} kvar`;
      else text = `${minutes} min kvar`;
    }
    leftText.textContent = text;
    meta.dataset.both = String(Boolean(text && streakText.textContent));
    meta.hidden = !text && !streakText.textContent;
    if (text) tickTimer = window.setTimeout(tick, 1000 - (left % 1000) + 20);
  }

  function enter(nudge) {
    shown = nudge;
    window.clearTimeout(hideTimer);
    const stage = STAGES.has(nudge.stage) ? nudge.stage : 1;
    root.dataset.stage = String(stage);
    vignette.dataset.stage = String(stage);
    title.textContent = nudge.title || 'Hej, det är Duo';
    line.textContent = nudge.message || 'Dagens lektion är inte gjord än.';
    place();
    tick();
    actions.replaceChildren(
      ...(nudge.test
        ? [button('Stäng', { action: 'stop' }, true)]
        : [
            button('Klart!', { action: 'check' }, true),
            button('Inte ikväll', { action: 'dismiss' }),
          ]),
    );
    root.hidden = false;
    root.classList.remove('dp-in');
    vignette.classList.remove('dp-in');
    // The next frame, so the way up is animated from below the edge.
    window.requestAnimationFrame?.(() =>
      window.requestAnimationFrame?.(() => {
        root.classList.add('dp-in');
        vignette.classList.add('dp-in');
      }),
    );
    window.clearTimeout(leaveTimer);
    if (typeof nudge.until === 'number')
      leaveTimer = window.setTimeout(
        draw,
        Math.max(0, nudge.until - serverNow()) + 50,
      );
  }

  function leave() {
    if (!shown) return;
    gone.add(shown.id);
    shown = null;
    window.clearTimeout(leaveTimer);
    window.clearTimeout(tickTimer);
    root.classList.remove('dp-in');
    vignette.classList.remove('dp-in');
    hideTimer = window.setTimeout(() => {
      if (!shown) root.hidden = true;
    }, 700);
  }

  function draw() {
    const nudge = current();
    if (!nudge) return leave();
    // The same peek: the dashboard under him may have changed its layout.
    if (shown?.id === nudge.id) return place();
    if (shown) gone.add(shown.id);
    enter(nudge);
  }

  async function act(body) {
    if (busy || typeof postJson !== 'function') return;
    busy = true;
    root.setAttribute('aria-busy', 'true');
    try {
      const result = await postJson(DUO_URL, body, true);
      if (result?.snapshot?.state && typeof acceptPayload === 'function')
        acceptPayload(result.snapshot);
      if (body.action === 'check' && typeof showToast === 'function') {
        const status = result?.duolingo?.status;
        if (status === 'done') showToast('Bra. Duo släpper dig.', 'success');
        else
          showToast(
            status === 'unknown'
              ? 'Duo kan inte se Duolingo just nu.'
              : 'Duo ser ingen lektion idag än.',
            'pending',
          );
      }
      if (body.action !== 'check') leave();
    } catch {
      if (typeof showToast === 'function')
        showToast('Duo nådde inte Lugn. Försök igen.', 'error');
    } finally {
      busy = false;
      root.removeAttribute('aria-busy');
      draw();
    }
  }

  /**
   * Duo, Lugn's own drawing: a round green owl. Lids and brows are moved by
   * the stylesheet, stage by stage.
   */
  function owl() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 200 200');
    svg.setAttribute('aria-hidden', 'true');
    const add = (parent, tag, attributes) => {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attributes))
        node.setAttribute(key, value);
      parent.append(node);
      return node;
    };
    const defs = add(svg, 'defs', {});
    for (const [id, cx] of [
      ['dp-owl-left', 68],
      ['dp-owl-right', 132],
    ])
      add(add(defs, 'clipPath', { id }), 'circle', { cx, cy: 92, r: 27 });
    add(svg, 'path', { class: 'owl-body', d: 'M44 58 36 22l34 24Z' });
    add(svg, 'path', { class: 'owl-body', d: 'm156 58 8-36-34 24Z' });
    add(svg, 'path', {
      class: 'owl-body',
      d: 'M100 34c46 0 74 30 74 78v22c0 32-30 52-74 52s-74-20-74-52v-22c0-48 28-78 74-78Z',
    });
    add(svg, 'path', {
      class: 'owl-wing',
      d: 'M28 118c-10 10-12 30-2 42 6-10 14-18 18-30Z',
    });
    add(svg, 'path', {
      class: 'owl-wing',
      d: 'M172 118c10 10 12 30 2 42-6-10-14-18-18-30Z',
    });
    add(svg, 'ellipse', {
      class: 'owl-belly',
      cx: 100,
      cy: 146,
      rx: 46,
      ry: 34,
    });
    for (const [side, cx] of [
      ['left', 68],
      ['right', 132],
    ]) {
      const eye = add(svg, 'g', { 'clip-path': `url(#dp-owl-${side})` });
      add(eye, 'circle', { class: 'owl-white', cx, cy: 92, r: 27 });
      add(eye, 'circle', {
        class: 'owl-pupil',
        cx: cx + (side === 'left' ? 4 : -4),
        cy: 96,
        r: 12,
      });
      add(eye, 'rect', {
        class: 'owl-lid',
        x: cx - 30,
        y: 34,
        width: 60,
        height: 38,
      });
      add(svg, 'path', {
        class: `owl-brow owl-brow-${side}`,
        d: `M${cx - 22} 58h44`,
      });
    }
    add(svg, 'path', { class: 'owl-beak', d: 'M88 114h24l-12 16Z' });
    return svg;
  }

  /** The flame of a streak. */
  function flame() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute(
      'd',
      'M12 2c1 4 5 6 5 11a5 5 0 0 1-10 0c0-2.4 1.2-4 2.6-5.2.2 1.8 1 2.9 2.2 3.4C11 8.6 11 5.2 12 2Z',
    );
    svg.append(path);
    return svg;
  }

  window.addEventListener('lugn:payload', draw);
  // Another page, or the end of a swipe: Hem's cards may have moved.
  window.addEventListener('lugn:pages-settled', () => {
    if (shown) place();
  });
  draw();

  globalThis.lugnDuoPeek = {
    /** The nudge on screen (tests, the preview fixture). */
    shown: () => shown,
  };
})();
