/**
 * Content script for video sites. It watches the page's player and reports its
 * state to the extension's background script. It reads no titles, addresses or
 * page text, and only records *when* the person last used the page, never what
 * they typed or where the pointer is.
 *
 * This file is a classic script: no imports or exports.
 */
(() => {
  type State = 'loading' | 'playing' | 'paused' | 'buffering' | 'ended';
  type Report = {
    state: State;
    state_at_ms: number | null;
    changed_at_ms: number | null;
    fullscreen: boolean;
    ad: boolean;
    live: boolean;
    interaction_at_ms: number | null;
    visible: boolean;
  };

  /** Messages are at least this far apart; the first after a quiet spell is immediate. */
  const SEND_DELAY_MS = 100;
  const INTERACTION_REPORT_MS = 30_000;
  const INTERACTION_SAMPLE_MS = 2_000;
  const isYouTube = /(^|\.)youtube\.com$/.test(location.hostname);

  let video: HTMLVideoElement | null = null;
  let stateName: State | null = null;
  let stateAt: number | null = null;
  let changedAt: number | null = null;
  let loading = false;
  let interactionAt: number | null = null;
  let lastInteractionSample = 0;
  let timer: number | undefined;
  let lastKey = '';
  let lastSentAt = -Infinity;

  function pick(): HTMLVideoElement | null {
    if (isYouTube) {
      const main = document.querySelector<HTMLVideoElement>(
        'video.html5-main-video',
      );
      if (main) return main;
    }
    let best: HTMLVideoElement | null = null;
    let bestArea = -1;
    for (const candidate of Array.from(
      document.getElementsByTagName('video'),
    )) {
      // The largest player wins; among equals, one that is not paused.
      const area = candidate.clientWidth * candidate.clientHeight;
      if (
        area > bestArea ||
        (area === bestArea && best?.paused === true && !candidate.paused)
      ) {
        best = candidate;
        bestArea = area;
      }
    }
    return best;
  }

  function derive(element: HTMLVideoElement): State {
    if (element.ended) return 'ended';
    if (element.paused) return loading ? 'loading' : 'paused';
    if (element.seeking || element.readyState < 3) return 'buffering';
    return 'playing';
  }

  function build(now: number): Report | null {
    video = pick();
    if (!video) {
      stateName = null;
      return null;
    }
    const next = derive(video);
    if (next !== stateName) {
      stateName = next;
      stateAt = now;
    }
    return {
      state: next,
      state_at_ms: stateAt,
      changed_at_ms: changedAt,
      fullscreen: document.fullscreenElement !== null,
      ad:
        isYouTube &&
        document.querySelector('.html5-video-player.ad-showing') !== null,
      live: video.duration === Infinity,
      interaction_at_ms: interactionAt,
      visible: document.visibilityState === 'visible',
    };
  }

  function send(): void {
    timer = undefined;
    const report = build(Date.now());
    // The interaction time alone must not cause a message: it is coarse by design.
    const key = JSON.stringify(report && { ...report, interaction_at_ms: 0 });
    if (key === lastKey) return;
    lastKey = key;
    lastSentAt = Date.now();
    void browser.runtime
      .sendMessage({ t: 'lugn-media', media: report })
      .catch(() => undefined);
  }

  // Leading and trailing: a change after a quiet spell is sent at once; the
  // rest of a burst (YouTube's emptied, loadstart, canplay, playing) waits for
  // the end of the window and goes out as one message with the final state.
  function schedule(): void {
    if (timer !== undefined) return;
    const wait = Math.min(
      SEND_DELAY_MS,
      lastSentAt + SEND_DELAY_MS - Date.now(),
    );
    if (wait <= 0) send();
    else timer = window.setTimeout(send, wait);
  }

  function onMedia(event: Event): void {
    if (!(event.target instanceof HTMLVideoElement)) return;
    const now = Date.now();
    if (event.type === 'loadstart' || event.type === 'emptied') {
      loading = true;
      changedAt = now;
    } else if (
      event.type === 'playing' ||
      event.type === 'canplay' ||
      event.type === 'pause' ||
      event.type === 'ended'
    )
      loading = false;
    schedule();
  }

  for (const type of [
    'play',
    'playing',
    'pause',
    'waiting',
    'stalled',
    'seeking',
    'seeked',
    'ended',
    'loadstart',
    'emptied',
    'canplay',
  ])
    // Media events do not bubble; capturing sees every player on the page.
    document.addEventListener(type, onMedia, { capture: true, passive: true });
  document.addEventListener('fullscreenchange', schedule, { passive: true });
  document.addEventListener('visibilitychange', schedule, { passive: true });

  function onInteraction(): void {
    const now = Date.now();
    if (now - lastInteractionSample < INTERACTION_SAMPLE_MS) return;
    lastInteractionSample = now;
    if (
      interactionAt === null ||
      now - interactionAt >= INTERACTION_REPORT_MS
    ) {
      interactionAt = now;
      // At most one message per 30 s however much the person is moving.
      if (lastKey !== '') {
        lastKey = '';
        schedule();
      }
    }
  }
  for (const type of ['pointermove', 'pointerdown', 'keydown', 'wheel'])
    document.addEventListener(type, onInteraction, {
      capture: true,
      passive: true,
    });

  browser.runtime.onMessage.addListener((message: unknown) => {
    if ((message as { t?: unknown } | null)?.t === 'lugn-resync') {
      lastKey = '';
      schedule();
    }
  });
  schedule();
})();
