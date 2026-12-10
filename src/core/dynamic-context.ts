import { z } from 'zod';
import type { ComputerReadings } from './computer.js';

/**
 * Context-dependent hysteresis for Dynamisk.
 *
 * A single fixed timeout cannot tell "paused the video to get a drink" from
 * "closed the video and opened the mail". This module reads what is in front of
 * the person (from the browser extension and the window list) and says how long
 * the room may stay dark before it follows a change, in the specific context:
 *
 * - a video paused in front of you, or a next one being chosen, is not the end
 *   of watching: the room stays dark for a long time, longer while you keep
 *   using that page;
 * - another page or another application in front, even with the video still
 *   paused, is a real change of activity: the room follows after a few seconds.
 *
 * Everything here is pure and works on ages (milliseconds before now), so every
 * outcome is reproducible from the inputs.
 */
export const DynamicViewingConfigSchema = z
  .object({
    /** Use the browser and window context at all; false keeps the earlier rules. */
    enabled: z.boolean().default(true),
    /** A paused video in front keeps the room dark this long after the pause or last use. */
    pausedHoldMs: z.number().int().min(10_000).max(7_200_000).default(900_000),
    /** Choosing the next video (home, search, channel) keeps it dark this long. */
    browsingHoldMs: z
      .number()
      .int()
      .min(10_000)
      .max(7_200_000)
      .default(300_000),
    /** A finished video, while the next may autoplay. */
    endedHoldMs: z.number().int().min(5_000).max(3_600_000).default(120_000),
    /** The next video is loading. */
    loadingHoldMs: z.number().int().min(5_000).max(600_000).default(90_000),
    /** Another page or application in front for this long means something else has begun. */
    switchAwayMs: z.number().int().min(0).max(120_000).default(6_000),
    /** Visible share of the screen that media windows must fill to count as a cinema. */
    tiledMediaShare: z.number().int().min(50).max(100).default(80),
  })
  .strict();
export type DynamicViewingConfig = z.output<typeof DynamicViewingConfigSchema>;

/** A paused video never keeps the room dark longer than this, whatever you do on the page. */
export const PAUSED_CAP_MS = 3_600_000;

/** What is in front of the person, as far as the browser feed and window list tell. */
export type DynamicFront =
  | {
      kind: 'video_page';
      /** YouTube page kind, or null on other video sites. */
      page: string | null;
      /** Ages in ms; null when the browser did not say. */
      pageAgeMs: number | null;
      frontAgeMs: number | null;
      media: {
        state: 'loading' | 'playing' | 'paused' | 'buffering' | 'ended';
        stateAgeMs: number | null;
        interactionAgeMs: number | null;
        ad: boolean;
      } | null;
    }
  | { kind: 'other_page'; category: string; frontAgeMs: number | null }
  | { kind: 'other_app'; frontAgeMs: number | null };

export type DynamicMediaCoverage = {
  /** Visible share of the screen filled by game and video windows together. */
  percent: number;
  windows: number;
  evidence: string[];
};

export type BrowserContext = {
  front: DynamicFront | null;
  /** True when a video plays in a window that is on screen; null when the feed is unknown. */
  videoPlaying: boolean | null;
  coverage: DynamicMediaCoverage | null;
};

/** Browser data older than this is ignored even if the agent still carries it. */
export const BROWSER_MAX_AGE_MS = 60_000;

const age = (now: number, at: number | null): number | null =>
  at === null ? null : Math.max(0, now - at);

function matchesBrowser(
  app: { id: string | null; resourceClass: string | null } | null | undefined,
  name: string,
): boolean {
  if (!app) return false;
  return `${app.id ?? ''} ${app.resourceClass ?? ''}`
    .toLowerCase()
    .includes(name);
}

/**
 * Window classes that belong to games: Steam (`steam_app_<id>`, also from
 * Heroic and umu), native Unity and Unreal builds (`velocidrone.x86_64`),
 * Wine and Proton executables (`gta5_enhanced.exe`) and gamescope. The Linux
 * agent applies the same rules when it classifies the activity.
 */
export function isGameWindowClass(
  resourceClass: string | null | undefined,
): boolean {
  const name = (resourceClass ?? '').trim().toLowerCase();
  return (
    /^steam_app_[a-z0-9_-]+$/.test(name) ||
    /^[a-z0-9][a-z0-9._-]*\.(x86_64|exe)$/.test(name) ||
    name === 'gamescope'
  );
}
const isGameClass = isGameWindowClass;

/**
 * True when something says the window in front fills the screen: the window
 * list marks the active window full screen, or the browser in front is in full
 * screen. KWin's own flag for the active window can lag behind or miss a
 * browser's full screen, so this only ever adds evidence, never removes it.
 */
export function frontFullscreen(
  readings: Pick<
    ComputerReadings,
    'browser' | 'visibleApplications' | 'activeApplication'
  >,
  now: number,
): boolean {
  if (readings.visibleApplications?.some((app) => app.active && app.fullscreen))
    return true;
  const browser = readings.browser;
  if (!browser || now - browser.updatedAt > BROWSER_MAX_AGE_MS) return false;
  const active = readings.activeApplication;
  if (active ? !matchesBrowser(active, browser.name) : !browser.focused)
    return false;
  const focused = browser.windows.find((window) => window.focused);
  return (
    focused !== undefined &&
    focused.state !== 'minimized' &&
    (focused.state === 'fullscreen' || focused.tab?.media?.fullscreen === true)
  );
}

/**
 * Reads the browser feed and the visible window list into the context the
 * decisions use. `now` is the desktop's clock (the times in `readings`);
 * `appAgeMs` is how long the active application has been the same one, which
 * only the controller can know.
 */
export function browserContext(
  readings: Pick<
    ComputerReadings,
    'browser' | 'visibleApplications' | 'activeApplication'
  >,
  now: number,
  appAgeMs: number | null,
): BrowserContext {
  const browser = readings.browser;
  const active = readings.activeApplication;
  const visible = readings.visibleApplications ?? null;
  if (!browser || now - browser.updatedAt > BROWSER_MAX_AGE_MS)
    // Without the browser feed nothing says what is in front, so nothing holds.
    return {
      front: null,
      videoPlaying: null,
      coverage: coverageOf(null, null, visible),
    };
  const name = browser.name;
  const browserApps = visible?.filter((app) => matchesBrowser(app, name)) ?? [];
  const browserVisibleShare = Math.max(
    0,
    ...browserApps.map((app) => app.sharePercent),
  );
  // With no window list, only the focused browser window is known to be seen.
  const seen = (focused: boolean) =>
    focused || (visible !== null && browserVisibleShare >= 15);

  let videoPlaying = false;
  for (const window of browser.windows) {
    const media = window.tab?.media;
    if (
      window.state !== 'minimized' &&
      window.tab?.category === 'video' &&
      window.tab.visible &&
      media &&
      (media.state === 'playing' || media.state === 'buffering') &&
      seen(window.focused)
    )
      videoPlaying = true;
  }

  // What is in front: the browser's focused window when the browser is the
  // active application, otherwise whichever application is.
  const browserActive = active ? matchesBrowser(active, name) : browser.focused;
  let front: DynamicFront | null = null;
  const focused = browser.windows.find((window) => window.focused);
  if (browserActive && focused?.tab) {
    const tab = focused.tab;
    const frontAgeMs = minAge(
      age(now, tab.activatedAt),
      age(now, focused.focusedAt),
      appAgeMs,
    );
    if (tab.category === 'video') {
      front = {
        kind: 'video_page',
        page: tab.page,
        pageAgeMs: age(now, tab.pageAt),
        frontAgeMs,
        media: tab.media && {
          state: tab.media.state,
          stateAgeMs: age(now, tab.media.stateAt),
          interactionAgeMs: age(now, tab.media.interactionAt),
          ad: tab.media.ad,
        },
      };
    } else front = { kind: 'other_page', category: tab.category, frontAgeMs };
  } else if (active) front = { kind: 'other_app', frontAgeMs: appAgeMs };

  return { front, videoPlaying, coverage: coverageOf(browser, name, visible) };
}

function minAge(...ages: Array<number | null>): number | null {
  const known = ages.filter((value): value is number => value !== null);
  return known.length === 0 ? null : Math.min(...known);
}

/**
 * Game and video windows that share the screen. Two or more windows that
 * together fill it are a cinema, the same as one full-screen window. Each
 * window's share is of its own screen, so shares are added per screen
 * (`output`) and the screen they fill most is the answer; windows without an
 * output number are one group, as an agent that does not report it is read.
 */
function coverageOf(
  browser: ComputerReadings['browser'] | null,
  name: string | null,
  visible: ComputerReadings['visibleApplications'] | null,
): DynamicMediaCoverage | null {
  if (!visible) return null;
  const videoStates = new Set<string>();
  let videoWindows = 0;
  for (const window of browser?.windows ?? []) {
    const media = window.tab?.media;
    if (
      window.tab?.category === 'video' &&
      media &&
      window.state !== 'minimized'
    ) {
      videoStates.add(media.state);
      videoWindows += 1;
    }
  }
  const outputs = new Map<number | null, typeof visible>();
  for (const app of visible) {
    const key = app.output ?? null;
    outputs.set(key, [...(outputs.get(key) ?? []), app]);
  }
  let best: DynamicMediaCoverage | null = null;
  for (const apps of outputs.values()) {
    const coverage = coverageOfOutput(apps, name, videoStates, videoWindows);
    if (coverage && (!best || betterCoverage(coverage, best))) best = coverage;
  }
  return best;
}

/** Playing media first, then the larger share, then more windows. */
function betterCoverage(
  next: DynamicMediaCoverage,
  best: DynamicMediaCoverage,
): boolean {
  const nextPlaying = next.evidence.length > 0;
  const bestPlaying = best.evidence.length > 0;
  if (nextPlaying !== bestPlaying) return nextPlaying;
  if (next.percent !== best.percent) return next.percent > best.percent;
  return next.windows > best.windows;
}

function coverageOfOutput(
  visible: NonNullable<ComputerReadings['visibleApplications']>,
  name: string | null,
  videoStates: ReadonlySet<string>,
  videoWindows: number,
): DynamicMediaCoverage | null {
  let percent = 0;
  let windows = 0;
  let playing = false;
  const evidence: string[] = [];
  const browserApps: typeof visible = [];
  for (const app of visible) {
    if (isGameClass(app.resourceClass)) {
      percent += app.sharePercent;
      windows += 1;
      playing = true;
      evidence.push(`game ${app.sharePercent} %`);
    } else if (name !== null && matchesBrowser(app, name))
      browserApps.push(app);
  }
  // The window list cannot say which browser window shows the video, so no
  // more browser windows count than show one, and the smallest of them: a mail
  // window beside a video window never makes the pair look like a cinema.
  for (const app of [...browserApps]
    .sort((left, right) => left.sharePercent - right.sharePercent)
    .slice(0, videoWindows)) {
    percent += app.sharePercent;
    windows += 1;
    playing ||= videoStates.has('playing') || videoStates.has('buffering');
    evidence.push(`video ${app.sharePercent} %`);
  }
  return windows === 0
    ? null
    : {
        percent: Math.min(100, percent),
        windows,
        evidence: playing ? evidence : [],
      };
}

/** True when media windows fill enough of the screen to count as one cinema. */
export function isTiledCinema(
  coverage: DynamicMediaCoverage | null | undefined,
  config: Pick<DynamicViewingConfig, 'tiledMediaShare'>,
): boolean {
  return (
    !!coverage &&
    coverage.windows >= 2 &&
    coverage.evidence.length > 0 &&
    coverage.percent >= config.tiledMediaShare
  );
}

export type ViewingHold = {
  /** Machine-readable cause, also shown to the operator. */
  reason:
    'paused' | 'ended' | 'loading_next' | 'browsing_next' | 'switched_away';
  /** How much longer the room should stay as it is, from now. */
  remainingMs: number;
  evidence: string;
};

const MINUTE = 60_000;
const minutes = (ms: number) => Math.max(1, Math.round(ms / MINUTE));

/**
 * How much longer the room should stay dark given what is in front of the
 * person, or null when nothing speaks for staying (the ordinary short settle
 * applies). It only describes the wish to stay; the controller decides whether
 * the situation is one that can be held.
 */
export function viewingHold(
  front: DynamicFront | null | undefined,
  config: DynamicViewingConfig,
): ViewingHold | null {
  if (!config.enabled || !front) return null;
  if (front.kind !== 'video_page') {
    const since = front.frontAgeMs ?? config.switchAwayMs;
    return {
      reason: 'switched_away',
      remainingMs: Math.max(0, config.switchAwayMs - since),
      evidence:
        front.kind === 'other_page'
          ? `Another kind of page (${front.category}) has been in front for ${Math.round(since / 1000)} s`
          : `Another application has been in front for ${Math.round(since / 1000)} s`,
    };
  }
  const media = front.media;
  if (media) {
    // Using the page counts as still being there, for as long as the cap allows.
    const engaged = minAge(media.stateAgeMs, media.interactionAgeMs);
    switch (media.state) {
      case 'playing':
      case 'buffering':
        return null;
      case 'paused': {
        const sincePause = media.stateAgeMs ?? 0;
        const remaining = Math.min(
          config.pausedHoldMs - (engaged ?? 0),
          Math.max(config.pausedHoldMs, PAUSED_CAP_MS) - sincePause,
        );
        return {
          reason: 'paused',
          remainingMs: Math.max(0, remaining),
          evidence: `Video paused ${minutes(sincePause)} min ago in the page in front`,
        };
      }
      case 'ended':
        return {
          reason: 'ended',
          remainingMs: Math.max(0, config.endedHoldMs - (engaged ?? 0)),
          evidence: 'The video has ended and the next may start',
        };
      case 'loading':
        return {
          reason: 'loading_next',
          remainingMs: Math.max(
            0,
            config.loadingHoldMs - (media.stateAgeMs ?? 0),
          ),
          evidence: 'The next video is loading',
        };
    }
  }
  // A video site without a player: home, search results or a channel.
  const since = minAge(front.pageAgeMs, front.frontAgeMs);
  return {
    reason: 'browsing_next',
    remainingMs: Math.max(0, config.browsingHoldMs - (since ?? 0)),
    evidence: `Looking for the next video (${front.page ?? 'video site'})`,
  };
}
