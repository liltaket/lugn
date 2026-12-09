// Duo peeks in (the Duolingo reminder, docs/DUOLINGO.md): while the payload
// carries a `duolingo.nudge`, Duo rises a little over the bottom right corner
// of whatever page the Hub shows, says his line in a bubble, and slips away
// again when the nudge ends. No page changes and nothing else is covered.
//
// His face follows the stage of the evening (data-stage 1–5): the lids sink,
// the brows go from sad (3) to angry (4) to furious (5). Two answers:
// "Klart!" asks Duolingo now and "Inte ikväll" ends the evening's reminders.
// A test from the control panel gets a single "Stäng".
//
// Only opacity and transform are animated, each once per peek.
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

  /** The nudge on screen, or null. */
  let shown = null;
  /** Nudges that have already slipped away, so they do not come back. */
  const gone = new Set();
  let leaveTimer = 0;
  let hideTimer = 0;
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

  function enter(nudge) {
    shown = nudge;
    window.clearTimeout(hideTimer);
    root.dataset.stage = String(STAGES.has(nudge.stage) ? nudge.stage : 1);
    title.textContent = nudge.title || 'Hej, det är Duo';
    line.textContent = nudge.message || 'Dagens lektion är inte gjord än.';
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
    // The next frame, so the way up is animated from below the edge.
    window.requestAnimationFrame?.(() =>
      window.requestAnimationFrame?.(() => root.classList.add('dp-in')),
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
    root.classList.remove('dp-in');
    hideTimer = window.setTimeout(() => {
      if (!shown) root.hidden = true;
    }, 700);
  }

  function draw() {
    const nudge = current();
    if (!nudge) return leave();
    if (shown?.id === nudge.id) return;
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

  window.addEventListener('lugn:payload', draw);
  draw();

  globalThis.lugnDuoPeek = {
    /** The nudge on screen (tests, the preview fixture). */
    shown: () => shown,
  };
})();
