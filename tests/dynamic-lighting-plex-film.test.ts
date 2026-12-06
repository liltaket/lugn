import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import {
  DynamicLightingController,
  type PaletteSource,
} from '../src/application/dynamic-lighting.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import {
  unknownComputerReadings,
  type ComputerObservation,
} from '../src/core/computer.js';
import type {
  ContextEstimate,
  ContextSource,
  InRoomLevel,
} from '../src/core/context-fusion.js';
import { DynamicLightingConfigSchema } from '../src/core/dynamic-lighting.js';
import type { PlexObservation } from '../src/core/plex.js';
import type { LightingScene } from '../src/core/schemas.js';
import {
  estimate,
  live,
  MINUTE,
  SECOND,
  session,
  unreachable,
} from './support/plex-film.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const flush = async () => {
  for (let i = 0; i < 80; i++) await Promise.resolve();
};

const targets = ['lighting.ceiling', 'lighting.desk', 'lighting.strip'];
const scene = (id: string, dynamic?: 'adaptive'): LightingScene => ({
  id,
  name: id,
  lighting: Object.fromEntries(
    targets.map((target) => [
      target,
      { power: true, brightness: 40, colorTemperature: 2700 },
    ]),
  ),
  ...(dynamic ? { dynamic } : {}),
});
const idlePalette: PaletteSource = {
  current: () => ({ playing: false, palette: [] }),
  subscribe: () => () => undefined,
};
const user = { type: 'user' as const, id: 'tester' };

class FakeContext implements ContextSource {
  level: InRoomLevel | null = 'present';
  private readonly listeners = new Set<() => void>();
  current(): ContextEstimate | null {
    return this.level === null ? null : estimate(this.level);
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  set(level: InRoomLevel | null) {
    this.level = level;
    for (const listener of this.listeners) listener();
  }
}

type Over = {
  enabled?: boolean;
  withContext?: boolean;
  glide?: boolean;
  viewing?: Record<string, unknown>;
  computer?: boolean;
};

async function fixture(over: Over = {}) {
  const clock = new FakeClock(Date.parse('2026-11-22T11:00:00Z'));
  const adapter = new SimulatedLightingAdapter(clock);
  const engine = new LugnEngine(clock, {
    deviceIds: targets,
    adapter,
    scenes: [scene('scene.plain'), scene('scene.adaptive', 'adaptive')],
  });
  cleanups.push(() => engine.dispose());
  await engine.handleHomePresence('home');
  await engine.handlePresence({
    type: 'presence.changed',
    presence: 'occupied',
    personCount: 1,
  });
  const context = new FakeContext();
  const decisions: string[] = [];
  const controller = new DynamicLightingController({
    clock,
    engine,
    palette: idlePalette,
    config: DynamicLightingConfigSchema.parse({
      targets: {
        'lighting.ceiling': 'main',
        'lighting.desk': 'desk',
        'lighting.strip': 'accent',
      },
      settleMs: 4000,
      minChangeIntervalMs: 1000,
      glide: over.glide ? { enabled: true } : { enabled: false },
      plexFilm: { enabled: over.enabled ?? true },
      ...(over.viewing ? { viewing: over.viewing } : {}),
    }),
    ...(over.withContext === false ? {} : { context }),
    onDecision: (message) => decisions.push(message),
  });
  cleanups.push(() => controller.dispose());
  let sequence = 0;
  const computer = (
    readings: Partial<ReturnType<typeof unknownComputerReadings>> = {},
    activity: ComputerObservation['activity']['classification'] = 'desktop',
  ) => {
    engine.acceptComputerObservation({
      deviceId: 'desktop',
      availability: 'online',
      freshness: 'fresh',
      reason: 'live',
      observedAt: clock.now(),
      receivedAt: clock.now(),
      sessionId: 's',
      sequence: sequence++,
      lastEvent: null,
      observed: {
        ...unknownComputerReadings(),
        networkOnline: true,
        locked: false,
        idle: false,
        fullscreen: false,
        ...readings,
      },
      activity: {
        classification: activity,
        source: 'desktop-agent',
        basis: null,
      },
    });
  };
  // The computer is in ordinary use unless a test says otherwise.
  if (over.computer !== false) computer();
  const plex = (observation: PlexObservation) =>
    engine.acceptPlexObservation(observation);
  /** Steps in small hops so the controller's evaluations run between timers. */
  const advance = async (ms: number, hop = SECOND) => {
    for (let left = ms; left > 0; left -= hop) {
      clock.advanceBy(Math.min(hop, left));
      await flush();
    }
  };
  const desired = (target: string) =>
    engine.state.lighting.devices[target]!.effectiveDesired;
  /** A Plex session of the room's own film as of now. */
  const film = (over: Parameters<typeof session>[0] = {}) =>
    session({ at: clock.now(), ...over });
  return {
    clock,
    engine,
    adapter,
    context,
    controller,
    decisions,
    computer,
    plex,
    advance,
    desired,
    film,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** The film plays; the room has settled into the film look. */
async function startFilm(f: Fixture) {
  await f.engine.activateScene('scene.adaptive', user);
  await f.advance(5 * SECOND);
  expect(f.controller.snapshot().situation).toBe('desk');
  f.plex(live(f.film()));
  await f.advance(6 * SECOND);
  expect(f.controller.snapshot()).toMatchObject({
    situation: 'cinema',
    reason: 'plex_film',
  });
}

describe('Dynamisk film look from Plex', () => {
  it('goes dark for your own film on a player in the room, and says why', async () => {
    const f = await fixture();
    await startFilm(f);
    expect(f.desired('lighting.desk').power).toBe(false);
    expect(f.desired('lighting.ceiling').power).toBe(false);
    expect(f.desired('lighting.strip').brightness).toBeLessThanOrEqual(6);
    const status = f.controller.snapshot();
    expect(status.evidence.join(' ')).toContain(
      'Plex movie plays on living-room-tv',
    );
    expect(f.decisions.at(-1)).toMatch(/cinema — plex_film \(Plex movie plays/);
    expect(JSON.stringify([status, f.decisions])).not.toMatch(
      /Example|own-user/,
    );
  });

  it('is inert by default, without fusion and without Plex', async () => {
    for (const over of [
      { enabled: false },
      { withContext: false },
    ] satisfies Over[]) {
      const f = await fixture(over);
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(5 * SECOND);
      f.plex(live(f.film()));
      await f.advance(30 * SECOND);
      expect(f.controller.snapshot().situation).toBe('desk');
    }
    const quiet = await fixture();
    await quiet.engine.activateScene('scene.adaptive', user);
    await quiet.advance(60 * SECOND);
    expect(quiet.engine.state.plex.reason).toBe('not_configured');
    expect(quiet.controller.snapshot().situation).toBe('desk');
  });

  it('ignores another user’s film and a film in another room', async () => {
    const f = await fixture();
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SECOND);
    f.plex(live(f.film({ attribution: 'other' })));
    await f.advance(30 * SECOND);
    expect(f.controller.snapshot().situation).toBe('desk');
    f.plex(
      live(
        f.film({
          placement: {
            deviceKey: 'bedroom-tv',
            location: 'elsewhere',
            computerDeviceId: null,
          },
        }),
      ),
    );
    await f.advance(30 * SECOND);
    expect(f.controller.snapshot().situation).toBe('desk');
    f.plex(live(f.film({ mediaType: 'track' })));
    await f.advance(30 * SECOND);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('does not start while you are not known to be in the room', async () => {
    const f = await fixture();
    f.context.set('unknown');
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SECOND);
    f.plex(live(f.film()));
    await f.advance(30 * SECOND);
    expect(f.controller.snapshot().situation).toBe('desk');
    f.context.set('present');
    await f.advance(10 * SECOND);
    expect(f.controller.snapshot().situation).toBe('cinema');
  });

  it('holds a 3 minute pause and lets go after 20 minutes', async () => {
    const f = await fixture();
    await startFilm(f);
    const pausedAt = f.clock.now();
    const paused = () =>
      f.film({
        state: 'paused',
        stateChangedAt: pausedAt,
        positionObservedAt: pausedAt,
      });
    f.plex(live(paused()));
    await f.advance(3 * MINUTE, 10 * SECOND);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'cinema',
      hold: {
        reason: 'paused',
        evidence: expect.stringMatching(/^Plex paused \d+ min ago$/),
      },
    });
    expect(f.decisions.some((line) => line.includes('[stays: paused'))).toBe(
      true,
    );
    expect(f.desired('lighting.desk').power).toBe(false);
    // Plex repeats the paused state now and then; that changes nothing.
    f.plex(live(paused()));
    await f.advance(11 * MINUTE, 10 * SECOND);
    expect(f.controller.snapshot().situation).toBe('cinema');
    await f.advance(6 * MINUTE, 10 * SECOND);
    expect(f.controller.snapshot().situation).toBe('desk');
    expect(f.desired('lighting.desk').power).toBe(true);
  });

  it('follows a stop soon, and the end of an episode after its short hold', async () => {
    const f = await fixture();
    await startFilm(f);
    f.plex(live());
    await f.advance(20 * SECOND);
    expect(f.controller.snapshot().situation).toBe('cinema');
    await f.advance(30 * SECOND);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('does not flicker between two episodes', async () => {
    const f = await fixture();
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SECOND);
    const episode = (key: string, offset: number) =>
      f.film({
        sessionKey: key,
        mediaType: 'episode',
        durationMs: 45 * MINUTE,
        viewOffsetMs: offset,
      });
    f.plex(live(episode('1', 44 * MINUTE)));
    await f.advance(10 * SECOND);
    const before = f.adapter.dispatched.length;
    f.plex(live());
    await f.advance(45 * SECOND);
    f.plex(live(episode('2', 0)));
    await f.advance(60 * SECOND);
    expect(f.controller.snapshot().situation).toBe('cinema');
    expect(f.decisions.filter((line) => line.includes(': desk —')).length).toBe(
      1,
    );
    expect(f.adapter.dispatched.length).toBe(before);
  });

  it('lets go when you leave the room, without waiting', async () => {
    const f = await fixture();
    await startFilm(f);
    f.context.set('absent');
    await f.advance(3 * SECOND);
    expect(f.controller.snapshot().situation).toBe('cinema');
    await f.advance(3 * SECOND);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('holds when Plex cannot be read, then lets go', async () => {
    const f = await fixture();
    await startFilm(f);
    f.plex(unreachable());
    await f.advance(4 * MINUTE, 10 * SECOND);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'cinema',
      hold: { reason: 'source_unsure' },
    });
    await f.advance(2 * MINUTE, 10 * SECOND);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('stays dark when Plex comes back with the film still playing', async () => {
    const f = await fixture();
    await startFilm(f);
    f.plex(unreachable());
    await f.advance(2 * MINUTE, 10 * SECOND);
    const sent = f.adapter.dispatched.length;
    f.plex(live(f.film({ stateChangedAt: f.clock.now() - 3 * MINUTE })));
    await f.advance(MINUTE, 10 * SECOND);
    expect(f.controller.snapshot().situation).toBe('cinema');
    expect(f.controller.snapshot().hold).toBeUndefined();
    expect(f.adapter.dispatched.length).toBe(sent);
  });

  it('works for a player in the room that is not the computer, and holds there too', async () => {
    // No computer observation at all: the film alone makes the cinema.
    const f = await fixture({ computer: false });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SECOND);
    expect(f.controller.snapshot().situation).toBe('unknown');
    f.plex(live(f.film()));
    await f.advance(6 * SECOND);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'cinema',
      reason: 'plex_film',
    });
    f.plex(live(f.film({ state: 'paused' })));
    await f.advance(5 * MINUTE, 10 * SECOND);
    expect(f.controller.snapshot().situation).toBe('cinema');
  });

  it('respects a hand adjustment of a lamp', async () => {
    const f = await fixture();
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SECOND);
    await f.engine.setLighting(
      'lighting.desk',
      { power: true, brightness: 77, colorTemperature: 4500 },
      { actor: user },
      undefined,
      'target',
    );
    await f.advance(2 * SECOND);
    f.plex(live(f.film()));
    await f.advance(10 * SECOND);
    expect(f.controller.snapshot().situation).toBe('cinema');
    expect(f.desired('lighting.desk')).toMatchObject({
      power: true,
      brightness: 77,
    });
    expect(f.controller.snapshot().heldByUser).toContain('lighting.desk');
    // The other lamps still follow the film.
    expect(f.desired('lighting.ceiling').power).toBe(false);
  });

  it('never turns Dynamisk on, and leaves other scenes alone', async () => {
    const f = await fixture();
    await f.engine.activateScene('scene.plain', user);
    await f.advance(5 * SECOND);
    const sent = f.adapter.dispatched.length;
    f.plex(live(f.film()));
    await f.advance(30 * SECOND);
    expect(f.engine.state.lighting.currentScene).toBe('scene.plain');
    expect(f.adapter.dispatched.length).toBe(sent);
    expect(f.controller.snapshot().mode).toBeNull();
  });

  describe('a film on the computer itself', () => {
    const zen = { id: 'zen', resourceClass: 'zen' };
    /** The browser feed: one focused window whose tab is of `category`. */
    const front = (
      f: Fixture,
      category: 'video' | 'mail',
      activatedAt: number,
    ) => {
      const now = f.clock.now();
      f.computer({
        activeApplication: zen,
        browser: {
          name: 'zen',
          updatedAt: now,
          focused: true,
          windows: [
            {
              focused: true,
              focusedAt: activatedAt,
              state: 'normal',
              tab: {
                category,
                site: null,
                page: null,
                pageAt: activatedAt,
                activatedAt,
                audible: false,
                visible: true,
                media: null,
              },
            },
          ],
          background: [],
        },
      });
    };
    const app = (f: Fixture) => front(f, 'video', f.clock.now() - 30 * MINUTE);
    const onComputer = (f: Fixture, state: 'playing' | 'paused', at: number) =>
      f.film({
        state,
        stateChangedAt: at,
        placement: {
          deviceKey: 'desktop-player',
          location: 'room',
          computerDeviceId: 'desktop',
        },
      });
    async function pausedOnComputer() {
      const f = await fixture();
      app(f);
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(5 * SECOND);
      f.plex(live(onComputer(f, 'playing', f.clock.now())));
      await f.advance(6 * SECOND);
      expect(f.controller.snapshot().situation).toBe('cinema');
      f.plex(live(onComputer(f, 'paused', f.clock.now())));
      await f.advance(2 * MINUTE, 10 * SECOND);
      app(f);
      await f.advance(SECOND);
      expect(f.controller.snapshot()).toMatchObject({
        situation: 'cinema',
        hold: { reason: 'paused' },
      });
      return f;
    }

    it('holds the pause while the player stays in front', async () => {
      const f = await pausedOnComputer();
      app(f);
      await f.advance(5 * MINUTE, 10 * SECOND);
      expect(f.controller.snapshot().situation).toBe('cinema');
    });

    it('is left within seconds when something else comes to the front after the pause', async () => {
      const f = await pausedOnComputer();
      const switchedAt = f.clock.now();
      front(f, 'mail', switchedAt);
      await f.advance(3 * SECOND);
      expect(f.controller.snapshot().situation).toBe('cinema');
      front(f, 'mail', switchedAt);
      await f.advance(5 * SECOND);
      expect(f.controller.snapshot().situation).toBe('desk');
      expect(f.desired('lighting.desk').power).toBe(true);
    });

    it('is not left for that reason when the film is on another player', async () => {
      const f = await fixture();
      app(f);
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(5 * SECOND);
      f.plex(live(f.film()));
      await f.advance(6 * SECOND);
      f.plex(live(f.film({ state: 'paused' })));
      await f.advance(2 * MINUTE, 10 * SECOND);
      front(f, 'mail', f.clock.now());
      await f.advance(10 * SECOND);
      expect(f.controller.snapshot().situation).toBe('cinema');
    });
  });

  it('does not treat a locked computer as watching its own film', async () => {
    const f = await fixture();
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SECOND);
    f.computer({ locked: true });
    f.plex(
      live(
        f.film({
          placement: {
            deviceKey: 'desktop-player',
            location: 'room',
            computerDeviceId: 'desktop',
          },
        }),
      ),
    );
    await f.advance(30 * SECOND);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'lounge',
      reason: 'screen_locked',
    });
    // The same film on a room TV is unaffected by the locked computer.
    f.plex(live(f.film()));
    await f.advance(10 * SECOND);
    expect(f.controller.snapshot().situation).toBe('cinema');
  });

  it('fades into and out of the film instead of jumping', async () => {
    const f = await fixture({ glide: true });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(8 * SECOND);
    expect(f.desired('lighting.desk').brightness).toBe(80);
    f.plex(live(f.film()));
    const brightness: number[] = [];
    for (let i = 0; i < 160; i++) {
      await f.advance(100, 100);
      const desired = f.desired('lighting.desk');
      brightness.push(desired.power === false ? 0 : (desired.brightness ?? 0));
    }
    const steps = [...new Set(brightness)];
    expect(steps.length).toBeGreaterThanOrEqual(5);
    expect(brightness.at(-1)).toBe(0);
    for (let i = 1; i < brightness.length; i++)
      expect(brightness[i]!).toBeLessThanOrEqual(brightness[i - 1]!);
    // And back up in steps once the film is over for good.
    f.plex(live());
    const up: number[] = [];
    for (let i = 0; i < 600; i++) {
      await f.advance(100, 100);
      const desired = f.desired('lighting.desk');
      up.push(desired.power === false ? 0 : (desired.brightness ?? 0));
    }
    expect(new Set(up).size).toBeGreaterThanOrEqual(5);
    expect(up.at(-1)).toBe(80);
  });
});
