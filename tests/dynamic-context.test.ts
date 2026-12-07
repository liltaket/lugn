import { describe, expect, it } from 'vitest';
import type { ComputerBrowser } from '../src/core/computer.js';
import {
  browserContext,
  DynamicViewingConfigSchema,
  frontFullscreen,
  isGameWindowClass,
  isTiledCinema,
  viewingHold,
  type DynamicFront,
} from '../src/core/dynamic-context.js';

const config = DynamicViewingConfigSchema.parse({});
const S = 1000;
const M = 60_000;

const youtube = (
  media: Partial<
    NonNullable<DynamicFront & { kind: 'video_page' }>['media'] & object
  > | null,
  over: Partial<Extract<DynamicFront, { kind: 'video_page' }>> = {},
): DynamicFront => ({
  kind: 'video_page',
  page: 'watch',
  pageAgeMs: 60 * M,
  frontAgeMs: 60 * M,
  media: media && {
    state: 'paused',
    stateAgeMs: 0,
    interactionAgeMs: null,
    ad: false,
    ...media,
  },
  ...over,
});

describe('viewing hold', () => {
  it('keeps the room dark for a paused video, longer while the page is used', () => {
    const fresh = viewingHold(youtube({ stateAgeMs: 2 * M }), config)!;
    expect(fresh.reason).toBe('paused');
    expect(fresh.remainingMs).toBe(13 * M);
    const used = viewingHold(
      youtube({ stateAgeMs: 10 * M, interactionAgeMs: 30 * S }),
      config,
    )!;
    expect(used.remainingMs).toBe(14.5 * M);
    const unused = viewingHold(youtube({ stateAgeMs: 10 * M }), config)!;
    expect(unused.remainingMs).toBe(5 * M);
    expect(
      viewingHold(youtube({ stateAgeMs: 16 * M }), config)!.remainingMs,
    ).toBe(0);
  });

  it('caps how long a paused video holds the room however busy the page is', () => {
    const hold = viewingHold(
      youtube({ stateAgeMs: 59 * M, interactionAgeMs: 1 * S }),
      config,
    )!;
    expect(hold.remainingMs).toBe(1 * M);
    expect(
      viewingHold(
        youtube({ stateAgeMs: 61 * M, interactionAgeMs: 1 * S }),
        config,
      )!.remainingMs,
    ).toBe(0);
  });

  it('does not hold while the video plays or buffers', () => {
    expect(viewingHold(youtube({ state: 'playing' }), config)).toBeNull();
    expect(viewingHold(youtube({ state: 'buffering' }), config)).toBeNull();
  });

  it('holds through the next video loading and an ended video', () => {
    expect(
      viewingHold(youtube({ state: 'loading', stateAgeMs: 20 * S }), config),
    ).toMatchObject({
      reason: 'loading_next',
      remainingMs: 70 * S,
    });
    expect(
      viewingHold(youtube({ state: 'ended', stateAgeMs: 30 * S }), config),
    ).toMatchObject({
      reason: 'ended',
      remainingMs: 90 * S,
    });
  });

  it('holds while choosing the next video, from the last navigation', () => {
    const browsing = viewingHold(
      youtube(null, { page: 'results', pageAgeMs: 90 * S, frontAgeMs: 4 * M }),
      config,
    )!;
    expect(browsing).toMatchObject({ reason: 'browsing_next' });
    expect(browsing.remainingMs).toBe(5 * M - 90 * S);
    expect(
      viewingHold(
        youtube(null, { page: 'home', pageAgeMs: 6 * M, frontAgeMs: 6 * M }),
        config,
      )!.remainingMs,
    ).toBe(0);
  });

  it('releases a few seconds after something else is in front, even with the video paused', () => {
    const justSwitched = viewingHold(
      { kind: 'other_page', category: 'assistant', frontAgeMs: 2 * S },
      config,
    )!;
    expect(justSwitched).toMatchObject({
      reason: 'switched_away',
      remainingMs: 4 * S,
    });
    expect(
      viewingHold({ kind: 'other_app', frontAgeMs: 9 * S }, config)!
        .remainingMs,
    ).toBe(0);
    // An unknown age is not a reason to wait.
    expect(
      viewingHold({ kind: 'other_app', frontAgeMs: null }, config)!.remainingMs,
    ).toBe(0);
  });

  it('is off when disabled or when nothing is known', () => {
    expect(viewingHold(youtube({}), { ...config, enabled: false })).toBeNull();
    expect(viewingHold(null, config)).toBeNull();
  });
});

const NOW = 1_000_000_000;
const browser = (
  windows: Array<{
    focused?: boolean;
    state?: 'normal' | 'fullscreen' | 'minimized' | 'maximized';
    category?: ComputerBrowser['windows'][number]['tab'] extends infer T
      ? T extends { category: infer C }
        ? C
        : never
      : never;
    page?: 'watch' | 'home' | 'results' | null;
    media?: 'playing' | 'paused' | null;
    activatedAgo?: number;
    pageAgo?: number;
    visible?: boolean;
  }>,
  over: Partial<ComputerBrowser> = {},
): ComputerBrowser => ({
  name: 'zen',
  updatedAt: NOW - 1000,
  focused: windows.some((window) => window.focused ?? true),
  windows: windows.map((window) => ({
    focused: window.focused ?? true,
    focusedAt: NOW - 60 * M,
    state: window.state ?? 'normal',
    tab: {
      category: window.category ?? 'video',
      site: 'youtube',
      page: window.page ?? 'watch',
      pageAt: NOW - (window.pageAgo ?? 60 * M),
      activatedAt: NOW - (window.activatedAgo ?? 60 * M),
      audible: window.media === 'playing',
      visible: window.visible ?? true,
      media: window.media
        ? {
            state: window.media,
            stateAt: NOW - 20 * S,
            changedAt: NOW - 5 * M,
            fullscreen: false,
            ad: false,
            live: false,
            interactionAt: null,
          }
        : null,
    },
  })),
  background: [],
  ...over,
});

const zen = { id: 'zen', resourceClass: 'zen' };

describe('browser context', () => {
  it('puts a video page in front when the browser is the active application', () => {
    const context = browserContext(
      {
        browser: browser([{ media: 'paused' }]),
        visibleApplications: null,
        activeApplication: zen,
      },
      NOW,
      30 * S,
    );
    expect(context.videoPlaying).toBe(false);
    expect(context.front).toMatchObject({
      kind: 'video_page',
      page: 'watch',
      media: { state: 'paused', stateAgeMs: 20 * S },
    });
  });

  it('sees another page of the browser, and another application, as something else', () => {
    const mail = browserContext(
      {
        browser: browser([
          { category: 'mail', media: null, page: null, activatedAgo: 3 * S },
        ]),
        visibleApplications: null,
        activeApplication: zen,
      },
      NOW,
      null,
    );
    expect(mail.front).toEqual({
      kind: 'other_page',
      category: 'mail',
      frontAgeMs: 3 * S,
    });
    const editor = browserContext(
      {
        browser: browser([{ media: 'paused' }]),
        visibleApplications: null,
        activeApplication: { id: 'org.kde.konsole', resourceClass: 'konsole' },
      },
      NOW,
      12 * S,
    );
    expect(editor.front).toEqual({ kind: 'other_app', frontAgeMs: 12 * S });
  });

  it('counts a playing video only when its window is on screen', () => {
    const playing = browser([{ media: 'playing', focused: false }], {
      focused: false,
    });
    const game = { id: 'steam_app_620', resourceClass: 'steam_app_620' };
    const hidden = browserContext(
      {
        browser: playing,
        visibleApplications: [
          {
            id: game.id,
            resourceClass: game.resourceClass,
            fullscreen: true,
            active: true,
            sharePercent: 100,
          },
        ],
        activeApplication: game,
      },
      NOW,
      null,
    );
    expect(hidden.videoPlaying).toBe(false);
    const beside = browserContext(
      {
        browser: playing,
        visibleApplications: [
          {
            id: game.id,
            resourceClass: game.resourceClass,
            fullscreen: false,
            active: true,
            sharePercent: 50,
          },
          {
            id: 'zen',
            resourceClass: 'zen',
            fullscreen: false,
            active: false,
            sharePercent: 50,
          },
        ],
        activeApplication: game,
      },
      NOW,
      null,
    );
    expect(beside.videoPlaying).toBe(true);
    expect(beside.coverage).toMatchObject({ percent: 100, windows: 2 });
    expect(isTiledCinema(beside.coverage, config)).toBe(true);
  });

  it('is not a tiled cinema when the windows fill too little, or only one plays', () => {
    const small = browserContext(
      {
        browser: browser([{ media: 'playing', focused: false }], {
          focused: false,
        }),
        visibleApplications: [
          {
            id: 'steam_app_1',
            resourceClass: 'steam_app_1',
            fullscreen: false,
            active: true,
            sharePercent: 40,
          },
          {
            id: 'zen',
            resourceClass: 'zen',
            fullscreen: false,
            active: false,
            sharePercent: 30,
          },
        ],
        activeApplication: { id: 'steam_app_1', resourceClass: 'steam_app_1' },
      },
      NOW,
      null,
    );
    expect(isTiledCinema(small.coverage, config)).toBe(false);
    const nothingPlays = browserContext(
      {
        browser: browser([{ media: 'paused', focused: false }], {
          focused: false,
        }),
        visibleApplications: [
          {
            id: 'org.kde.konsole',
            resourceClass: 'konsole',
            fullscreen: false,
            active: true,
            sharePercent: 50,
          },
          {
            id: 'zen',
            resourceClass: 'zen',
            fullscreen: false,
            active: false,
            sharePercent: 50,
          },
        ],
        activeApplication: { id: 'org.kde.konsole', resourceClass: 'konsole' },
      },
      NOW,
      null,
    );
    expect(isTiledCinema(nothingPlays.coverage, config)).toBe(false);
  });

  it('does not count a browser window without a video as a video window', () => {
    const zenWindow = (share: number, active: boolean) => ({
      id: 'zen',
      resourceClass: 'zen',
      fullscreen: false,
      active,
      sharePercent: share,
    });
    // Mail in one window, a video playing in another, side by side.
    const mailAndVideo = browser([
      { category: 'mail', page: null, media: null },
      { media: 'playing', focused: false },
    ]);
    const twoWindows = browserContext(
      {
        browser: mailAndVideo,
        visibleApplications: [zenWindow(50, true), zenWindow(50, false)],
        activeApplication: zen,
      },
      NOW,
      null,
    );
    expect(twoWindows.coverage).toMatchObject({ percent: 50, windows: 1 });
    expect(isTiledCinema(twoWindows.coverage, config)).toBe(false);

    // A game beside the browser, which also has a mail window open: only one
    // browser window can be the video, and which one is unknown.
    const game = {
      id: 'steam_app_620',
      resourceClass: 'steam_app_620',
      fullscreen: false,
      active: true,
      sharePercent: 60,
    };
    const withGame = browserContext(
      {
        browser: mailAndVideo,
        visibleApplications: [game, zenWindow(40, false), zenWindow(10, false)],
        activeApplication: game,
      },
      NOW,
      null,
    );
    expect(withGame.coverage).toMatchObject({ percent: 70, windows: 2 });
    expect(isTiledCinema(withGame.coverage, config)).toBe(false);

    // Two videos in two windows that fill the screen are still one cinema.
    const twoVideos = browserContext(
      {
        browser: browser([
          { media: 'playing' },
          { media: 'playing', focused: false },
        ]),
        visibleApplications: [zenWindow(50, true), zenWindow(50, false)],
        activeApplication: zen,
      },
      NOW,
      null,
    );
    expect(isTiledCinema(twoVideos.coverage, config)).toBe(true);
  });

  it('ignores a browser feed that has gone quiet', () => {
    const context = browserContext(
      {
        browser: browser([{ media: 'playing' }], { updatedAt: NOW - 2 * M }),
        visibleApplications: null,
        activeApplication: zen,
      },
      NOW,
      null,
    );
    expect(context.videoPlaying).toBeNull();
    expect(context.front).toBeNull();
  });
});

describe('game windows', () => {
  it('recognises Steam, native Unity, Wine and gamescope window classes', () => {
    for (const name of [
      'steam_app_620',
      'steam_app_umu-3240220',
      'velocidrone.x86_64',
      'GTA5_Enhanced.exe',
      'gamescope',
    ])
      expect(isGameWindowClass(name), name).toBe(true);
    for (const name of ['zen', 'heroic', 'steam', '.exe', 'steam_app_', null])
      expect(isGameWindowClass(name), String(name)).toBe(false);
  });
});

describe('full screen in front', () => {
  const zenApp = { id: 'zen', resourceClass: 'zen' };
  const feed = (
    window: Partial<ComputerBrowser['windows'][number]>,
    mediaFullscreen = false,
  ): ComputerBrowser => ({
    name: 'zen',
    updatedAt: NOW,
    focused: true,
    windows: [
      {
        focused: true,
        focusedAt: null,
        state: 'normal',
        tab: {
          category: 'video',
          site: 'youtube',
          page: 'watch',
          pageAt: null,
          activatedAt: null,
          audible: true,
          visible: true,
          media: {
            state: 'playing',
            stateAt: null,
            changedAt: null,
            fullscreen: mediaFullscreen,
            ad: false,
            live: false,
            interactionAt: null,
          },
        },
        ...window,
      },
    ],
    background: [],
  });

  it('takes the window list as evidence for any application', () => {
    expect(
      frontFullscreen(
        {
          browser: null,
          activeApplication: { id: null, resourceClass: 'velocidrone.x86_64' },
          visibleApplications: [
            {
              id: null,
              resourceClass: 'velocidrone.x86_64',
              fullscreen: true,
              active: true,
              sharePercent: 100,
            },
          ],
        },
        NOW,
      ),
    ).toBe(true);
  });

  it('takes the browser in front being full screen as evidence', () => {
    const readings = (browser: ComputerBrowser, app = zenApp) => ({
      browser,
      activeApplication: app,
      visibleApplications: null,
    });
    expect(frontFullscreen(readings(feed({ state: 'fullscreen' })), NOW)).toBe(
      true,
    );
    expect(frontFullscreen(readings(feed({}, true)), NOW)).toBe(true);
    expect(frontFullscreen(readings(feed({})), NOW)).toBe(false);
    // Another application in front, or a feed that has gone quiet, says nothing.
    expect(
      frontFullscreen(
        readings(feed({ state: 'fullscreen' }), {
          id: 'konsole',
          resourceClass: 'konsole',
        }),
        NOW,
      ),
    ).toBe(false);
    expect(
      frontFullscreen(
        readings({ ...feed({ state: 'fullscreen' }), updatedAt: NOW - 5 * M }),
        NOW,
      ),
    ).toBe(false);
  });
});
