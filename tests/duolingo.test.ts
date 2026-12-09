import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DuolingoProfileSource,
  HomeAssistantLessonSource,
} from '../src/adapters/duolingo-profile.js';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import { DuolingoApi } from '../src/application/duolingo-api.js';
import {
  DuolingoReminder,
  type LessonSource,
} from '../src/application/duolingo-reminder.js';
import type { ExperienceApi } from '../src/application/experience-api.js';
import { HubSettingsService } from '../src/application/hub-settings.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import {
  DUO_LINES,
  DuolingoConfigSchema,
  inReminderWindow,
  peekIntervalMinutes,
  pickDuoLine,
  readDuolingoProfile,
  readLessonEntityState,
  reminderGate,
  reminderStage,
  stageStarts,
  streakEndsAt,
  timeLeftText,
  type LessonReading,
  type ReminderGateInput,
} from '../src/core/duolingo.js';
import type { LightingScene } from '../src/core/schemas.js';
import { validateRuntimeFileConfig } from '../src/runtime/config.js';

// 8 December 2026: Stockholm is UTC+1.
const at = (time: string, day = 8) =>
  Date.parse(`2026-12-${String(day).padStart(2, '0')}T${time}:00+01:00`);
const minutes = (time: string) =>
  Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const flush = async () => {
  for (let i = 0; i < 80; i++) await Promise.resolve();
};

const window = { from: '20:00', until: '24:00' };
const evening = { window };
/** The evening the room tests below were written for. */
const longEvening = {
  window: { from: '18:00', until: '24:00' },
  stages: {
    wondering: '20:00',
    disappointed: '21:30',
    angry: '22:45',
    furious: '23:30',
  },
  everyMinutes: 40,
};

describe('reading the lesson status', () => {
  const profile = (currentStreak: unknown, extra: object = {}) => ({
    users: [{ streak: 12, streakData: { currentStreak }, ...extra }],
  });

  it('is done when the current streak ends today', () => {
    expect(
      readDuolingoProfile(
        profile({ length: 12, startDate: '2026-11-27', endDate: '2026-12-08' }),
        '2026-12-08',
      ),
    ).toEqual({ status: 'done', streak: 12 });
  });

  it('is not done while the streak ends yesterday or there is none', () => {
    expect(
      readDuolingoProfile(
        profile({ length: 11, startDate: '2026-11-27', endDate: '2026-12-07' }),
        '2026-12-08',
      ),
    ).toEqual({ status: 'pending', streak: 11 });
    expect(readDuolingoProfile(profile(null), '2026-12-08')).toEqual({
      status: 'pending',
      streak: 0,
    });
  });

  it('never guesses: anything else is unknown', () => {
    expect(readDuolingoProfile({ users: [] }, '2026-12-08')).toMatchObject({
      status: 'unknown',
      error: 'user_not_found',
    });
    expect(readDuolingoProfile({ users: [{}] }, '2026-12-08')).toMatchObject({
      status: 'unknown',
      error: 'streak_not_public',
    });
    expect(readDuolingoProfile('<html>', '2026-12-08')).toMatchObject({
      status: 'unknown',
      error: 'unexpected_answer',
    });
    expect(
      readDuolingoProfile(
        profile({ length: 3, startDate: '2026-12-07', endDate: '2026-12-09' }),
        '2026-12-08',
      ),
    ).toMatchObject({ status: 'unknown', error: 'date_ahead' });
  });

  it('asks the public profile with the username only, and fails to unknown', async () => {
    const asked: string[] = [];
    const source = new DuolingoProfileSource({
      username: 'someone',
      fetch: (async (url: URL) => {
        asked.push(String(url));
        return new Response(
          JSON.stringify(
            profile({
              length: 4,
              startDate: '2026-12-05',
              endDate: '2026-12-08',
            }),
          ),
        );
      }) as typeof fetch,
    });
    expect(await source.read('2026-12-08')).toEqual({
      status: 'done',
      streak: 4,
    });
    expect(asked[0]).toBe(
      'https://www.duolingo.com/2017-06-30/users?username=someone&fields=users%7Bstreak%2CstreakData%7D',
    );
    const down = new DuolingoProfileSource({
      username: 'someone',
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });
    expect(await down.read('2026-12-08')).toMatchObject({
      status: 'unknown',
      error: 'unreachable',
    });
    const limited = new DuolingoProfileSource({
      username: 'someone',
      fetch: (async () =>
        new Response('slow down', { status: 429 })) as typeof fetch,
    });
    expect(await limited.read('2026-12-08')).toMatchObject({
      status: 'unknown',
      error: 'http_429',
    });
  });

  it('follows a Home Assistant entity: on is done, unavailable is unknown', () => {
    expect(readLessonEntityState('on').status).toBe('done');
    expect(readLessonEntityState('off').status).toBe('pending');
    expect(readLessonEntityState('unavailable')).toMatchObject({
      status: 'unknown',
      error: 'entity_unavailable',
    });
    const entity = new HomeAssistantLessonSource(
      'binary_sensor.duolingo_streak',
    );
    let changes = 0;
    entity.subscribe(() => changes++);
    expect(entity.current().status).toBe('unknown');
    expect(
      entity.acceptState({
        entity_id: 'binary_sensor.duolingo_streak',
        state: 'off',
      }),
    ).toBe(true);
    expect(
      entity.acceptStateChangedEvent({
        type: 'event',
        event: {
          event_type: 'state_changed',
          data: {
            entity_id: 'binary_sensor.duolingo_streak',
            new_state: { state: 'on' },
          },
        },
      }),
    ).toBe(true);
    expect(entity.current().status).toBe('done');
    expect(
      entity.acceptStateChangedEvent({
        data: { entity_id: 'light.other', new_state: { state: 'on' } },
      }),
    ).toBe(false);
    entity.invalidate();
    expect(entity.current()).toMatchObject({
      status: 'unknown',
      error: 'disconnected',
    });
    expect(changes).toBe(3);
  });
});

describe('the evening and the gate', () => {
  it('turns from friendly to furious, half an hour before midnight', () => {
    expect(stageStarts(evening)).toEqual(
      ['20:00', '21:30', '22:30', '23:00', '23:30'].map(minutes),
    );
    expect(reminderStage(minutes('20:00'), evening)).toBe(1);
    expect(reminderStage(minutes('21:29'), evening)).toBe(1);
    expect(reminderStage(minutes('21:30'), evening)).toBe(2);
    expect(reminderStage(minutes('22:30'), evening)).toBe(3);
    expect(reminderStage(minutes('23:00'), evening)).toBe(4);
    expect(reminderStage(minutes('23:29'), evening)).toBe(4);
    expect(reminderStage(minutes('23:30'), evening)).toBe(5);
    expect(reminderStage(minutes('23:59'), evening)).toBe(5);
    expect(inReminderWindow(minutes('19:59'), window)).toBe(false);
    // The window runs to midnight itself.
    expect(inReminderWindow(minutes('23:59'), window)).toBe(true);
    // Stage times of one's own; a shorter window is split the same way.
    const own = {
      window: { from: '19:00', until: '23:00' },
      stages: {
        wondering: '20:00',
        disappointed: '21:00',
        angry: '22:00',
        furious: '22:40',
      },
    };
    expect(reminderStage(minutes('22:39'), own)).toBe(4);
    expect(reminderStage(minutes('22:40'), own)).toBe(5);
    expect(stageStarts({ window: { from: '18:00', until: '22:00' } })).toEqual(
      ['18:00', '19:30', '20:30', '21:00', '21:30'].map(minutes),
    );
  });

  it('comes more often as the evening runs out', () => {
    expect(peekIntervalMinutes(1, 60)).toBe(60);
    expect(peekIntervalMinutes(2, 60)).toBe(60);
    expect(peekIntervalMinutes(3, 60)).toBe(30);
    expect(peekIntervalMinutes(4, 60)).toBe(15);
    expect(peekIntervalMinutes(5, 60)).toBe(8);
    expect(peekIntervalMinutes(5, 12)).toBe(5);
  });

  it('counts down to midnight, when the streak is lost', () => {
    const now = at('23:12') + 20_000;
    expect(streakEndsAt(now, minutes('23:12'))).toBe(at('23:12') + 48 * 60_000);
    expect(timeLeftText(1)).toBe('en minut');
    expect(timeLeftText(0.2)).toBe('en minut');
    expect(timeLeftText(47.5)).toBe('48 minuter');
    expect(timeLeftText(60)).toBe('en timme');
    expect(timeLeftText(65)).toBe('en timme och 5 minuter');
    expect(timeLeftText(121)).toBe('2 timmar och en minut');
  });

  const ready: ReminderGateInput = {
    enabled: true,
    status: 'pending',
    minutes: minutes('20:00'),
    window,
    dismissedToday: false,
    snoozed: false,
    home: 'home',
    room: 'occupied',
    watching: false,
    scene: 'scene.soft_light',
    pauseDuringScenes: ['scene.all_off', 'scene.movie_light'],
  };

  it('is ready only when everything is known to allow it', () => {
    expect(reminderGate(ready)).toBe('ready');
    // Nothing reports full screen: that is no film.
    expect(reminderGate({ ...ready, watching: null })).toBe('ready');
    const cases: Array<[Partial<ReminderGateInput>, string]> = [
      [{ enabled: false }, 'off'],
      [{ status: 'unknown' }, 'unknown'],
      [{ status: 'done' }, 'done'],
      [{ minutes: minutes('17:30') }, 'outside'],
      [{ dismissedToday: true }, 'dismissed'],
      [{ snoozed: true }, 'snoozed'],
      [{ home: 'away' }, 'away'],
      [{ room: 'confirmed_empty' }, 'room'],
      // Unknown presence is not empty, but nobody to remind either.
      [{ room: 'unknown' }, 'room'],
      [{ watching: true }, 'watching'],
      [{ scene: 'scene.movie_light' }, 'scene'],
    ];
    for (const [change, gate] of cases)
      expect(reminderGate({ ...ready, ...change })).toBe(gate);
  });

  it('draws lines at random, without repeats, and leaves out an unknown streak', () => {
    expect(pickDuoLine(1, 10, () => 0).title).toBe(DUO_LINES[1].title);
    expect(pickDuoLine(4, 10, () => 0).title).toBe('Din svit är i fara');
    expect(pickDuoLine(5, 10, () => 0.999).title).toBe('Sista chansen');
    for (let draw = 0; draw < 20; draw++) {
      const random = () => draw / 20;
      expect(pickDuoLine(5, null, random).message).not.toContain('{streak}');
      expect(pickDuoLine(5, 0, random).message).not.toMatch(/\d+ dagar/);
      // Without the time left, no line needs it.
      expect(pickDuoLine(5, 10, random).message).not.toContain('{left}');
      expect(pickDuoLine(5, 10, random, new Set(), 27).message).not.toMatch(
        /[{}]/,
      );
    }
    // The time left, as a word, and a line that starts with it.
    expect(pickDuoLine(4, 312, () => 0, new Set(), 58).message).toBe(
      'Din svit på 312 dagar tar slut om 58 minuter.',
    );
    expect(
      pickDuoLine(5, 312, () => 0, new Set([DUO_LINES[5].lines[0]!]), 1)
        .message,
    ).toBe('En minut kvar. Sedan är det bara du och jag.');
    expect(
      pickDuoLine(3, 41, () => 0, new Set(DUO_LINES[3].lines.slice(0, 3)))
        .message,
    ).toBe('41 dagar i rad. Än så länge.');
    // One evening says each line once before any comes back.
    const used = new Set<string>();
    const { lines } = DUO_LINES[5];
    for (let draw = 0; draw < lines.length; draw++)
      used.add(pickDuoLine(5, 7, Math.random, used, 20).line);
    expect(used.size).toBe(lines.length);
    expect(lines).toContain(pickDuoLine(5, 7, Math.random, used, 20).line);
    // Every stage has plenty to say.
    for (const stage of [1, 2, 3, 4, 5] as const)
      expect(DUO_LINES[stage].lines.length).toBeGreaterThanOrEqual(8);
  });
});

describe('configuration', () => {
  it('fills in quiet defaults and refuses an evening that does not add up', () => {
    const config = DuolingoConfigSchema.parse({
      source: { type: 'duolingo', username: 'someone' },
    });
    expect(config).toMatchObject({
      enabled: true,
      pollMinutes: 5,
      window: { from: '20:00', until: '24:00' },
      everyMinutes: 60,
      pauseDuringScenes: ['scene.all_off', 'scene.movie_light'],
      hub: { enabled: true, peekSeconds: 20 },
    });
    expect(config.stages).toBeUndefined();
    expect(config.lighting).toBeUndefined();
    const bad = (extra: object) =>
      DuolingoConfigSchema.safeParse({
        source: { type: 'duolingo', username: 'someone' },
        ...extra,
      }).success;
    expect(bad({ window: { from: '21:00', until: '01:00' } })).toBe(false);
    expect(bad({ window: { from: '24:00', until: '24:00' } })).toBe(false);
    expect(
      bad({
        stages: {
          wondering: '20:00',
          disappointed: '22:00',
          angry: '21:00',
          furious: '23:30',
        },
      }),
    ).toBe(false);
    expect(
      bad({
        window: { from: '18:00', until: '23:00' },
        stages: {
          wondering: '20:00',
          disappointed: '21:00',
          angry: '22:00',
          furious: '23:30',
        },
      }),
    ).toBe(false);
    expect(
      DuolingoConfigSchema.safeParse({
        source: { type: 'duolingo', username: 'not a name' },
      }).success,
    ).toBe(false);
  });

  it('is checked with the rest of the configuration', () => {
    const example = JSON.parse(
      readFileSync('config.example.json', 'utf8'),
    ) as Record<string, unknown>;
    const withDuolingo = (duolingo: object, extra: object = {}) => ({
      ...example,
      ...extra,
      duolingo: {
        source: { type: 'duolingo', username: 'someone' },
        ...duolingo,
      },
    });
    expect(() => validateRuntimeFileConfig(withDuolingo({}))).not.toThrow();
    expect(() =>
      validateRuntimeFileConfig(
        withDuolingo({ lighting: { target: 'lighting.desk' } }),
      ),
    ).not.toThrow();
    expect(() =>
      validateRuntimeFileConfig(
        withDuolingo({ lighting: { target: 'lighting.nowhere' } }),
      ),
    ).toThrow(/duolingo\.lighting\.target/);
    const display = {
      display: {
        publicUrl: 'http://192.168.1.10:8788/',
        hubs: [
          {
            id: 'bed',
            role: 'bed',
            castHost: '192.168.1.20',
            tokenEnv: 'LUGN_HUB_BED_TOKEN',
          },
        ],
      },
    };
    expect(() =>
      validateRuntimeFileConfig(
        withDuolingo({ hub: { hubs: ['bed'] } }, display),
      ),
    ).not.toThrow();
    expect(() =>
      validateRuntimeFileConfig(
        withDuolingo({ hub: { hubs: ['bed', 'attic'] } }, display),
      ),
    ).toThrow(/duolingo\.hub\.hubs\.1/);
  });
});

// ── The service, with the real room engine and simulated lamps ──

const targets = ['lighting.ceiling', 'lighting.strip'];
const white = { power: true, brightness: 40, colorTemperature: 2700 };
const scene = (
  id: string,
  values: object = white,
  dynamic?: 'adaptive',
): LightingScene => ({
  id,
  name: id,
  lighting: Object.fromEntries(targets.map((target) => [target, values])),
  ...(dynamic ? { dynamic } : {}),
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function room(
  over: {
    at?: number;
    config?: Record<string, unknown>;
    source?: LessonSource;
    occupied?: boolean;
  } = {},
) {
  const clock = new FakeClock(over.at ?? at('20:00'));
  const adapter = new SimulatedLightingAdapter(clock);
  const engine = new LugnEngine(clock, {
    deviceIds: targets,
    adapter,
    scenes: [
      scene('scene.soft_light'),
      scene('scene.movie_light', { ...white, brightness: 10 }),
      scene('scene.all_off', { power: false }),
      scene('scene.dynamic', white, 'adaptive'),
      {
        id: 'scene.ceiling_only',
        name: 'scene.ceiling_only',
        lighting: { 'lighting.ceiling': white },
      },
    ],
  });
  cleanups.push(() => engine.dispose());
  await engine.handleHomePresence('home');
  if (over.occupied !== false)
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    });
  await engine.activateScene('scene.soft_light');
  await flush();
  const lesson: { reading: LessonReading; reads: number } = {
    reading: { status: 'pending', streak: 41 },
    reads: 0,
  };
  const source: LessonSource = over.source ?? {
    kind: 'poll',
    read: async () => {
      lesson.reads++;
      return { ...lesson.reading };
    },
  };
  const switchState = { enabled: true };
  const logs: string[] = [];
  const reminder = new DuolingoReminder({
    clock,
    config: DuolingoConfigSchema.parse({
      source: { type: 'duolingo', username: 'someone' },
      ...longEvening,
      lighting: { target: 'lighting.strip', fromStage: 2 },
      ...over.config,
    }),
    engine,
    source,
    enabled: () => switchState.enabled,
    setEnabled: async (value) => {
      switchState.enabled = value;
    },
    log: (message) => logs.push(message),
    // The first line that is left; tests that look at the words say so.
    random: () => 0,
  });
  cleanups.push(() => reminder.dispose());
  reminder.start();
  await flush();
  const strip = () => adapter.observed.get('lighting.strip');
  const advance = async (ms: number) => {
    // In steps, so the polls that the ticks start can answer in between.
    for (let left = ms; left > 0; left -= 10_000) {
      clock.advanceBy(Math.min(10_000, left));
      await flush();
    }
  };
  const on = () => reminder.snapshot().nudge !== null;
  const status = () => reminder.snapshot().status;
  return {
    on,
    status,
    clock,
    adapter,
    engine,
    reminder,
    lesson,
    switchState,
    logs,
    strip,
    advance,
  };
}

describe('the reminder in the room', () => {
  it('lets Duo peek in, tints the lamp for a moment and hands it back to the scene', async () => {
    const { reminder, strip, advance, engine, on } = await room();
    const nudge = reminder.snapshot().nudge!;
    expect(nudge).toMatchObject({ stage: 2, test: false });
    expect(nudge.title).toBe(DUO_LINES[2].title);
    expect(nudge.until - nudge.startedAt).toBe(20_000);
    expect(strip()).toMatchObject({ power: true, rgb: [255, 40, 24] });
    expect(reminder.snapshot().light?.state).toBe('tinted');
    // The ceiling keeps its white.
    expect(
      engine.state.lighting.devices['lighting.ceiling']!.effectiveDesired,
    ).toMatchObject({ colorTemperature: 2700 });

    // After twenty seconds Duo is gone and the lamp is the scene's again.
    await advance(20_000);
    expect(on()).toBe(false);
    expect(strip()).toMatchObject({ power: true, colorTemperature: 2700 });
    expect(strip()?.rgb).toBeUndefined();
    const device = engine.state.lighting.devices['lighting.strip']!;
    expect(
      Object.values(device.ownership).every((owner) => owner?.kind === 'scene'),
    ).toBe(true);
    expect(reminder.snapshot().light?.state).toBe('idle');
    expect(reminder.snapshot().nextAt).toBe(nudge.startedAt + 40 * 60_000);
  });

  it('keeps the red its own length when the peek is shorter', async () => {
    const { on, strip, advance } = await room({
      config: {
        hub: { peekSeconds: 8 },
        lighting: { target: 'lighting.strip', seconds: 20, fromStage: 2 },
      },
    });
    await advance(10_000);
    expect(on()).toBe(false);
    expect(strip()?.rgb).toEqual([255, 40, 24]);
    await advance(10_000);
    expect(strip()?.rgb).toBeUndefined();
  });

  it('comes back now and then, at every new mood, and often at the end', async () => {
    const { reminder, strip, advance, on } = await room({ at: at('19:30') });
    expect(reminder.snapshot().nudge?.stage).toBe(1);
    // Stage 1 leaves the lamp alone.
    expect(strip()?.rgb).toBeUndefined();
    await advance(29 * 60_000);
    expect(on()).toBe(false);
    // 20:00: wondering Duo is shown when his stage starts, not at 20:10.
    await advance(60_000);
    expect(reminder.snapshot().nudge?.stage).toBe(2);
    await advance(39 * 60_000);
    expect(on()).toBe(false);
    await advance(60_000);
    expect(on()).toBe(true);

    // The default evening: furious Duo from 23:30, every eight minutes,
    // counting down to midnight.
    const late = await room({
      at: at('23:30'),
      config: {
        window: { from: '20:00', until: '24:00' },
        stages: undefined,
        everyMinutes: 60,
      },
    });
    expect(late.reminder.snapshot().nudge).toMatchObject({
      stage: 5,
      title: 'Sista chansen',
      message:
        'Om 30 minuter är din svit på 41 dagar borta. Och då kommer jag.',
      streakEndsAt: at('23:30') + 30 * 60_000,
    });
    const starts: number[] = [late.reminder.snapshot().nudge!.startedAt];
    for (let step = 0; step < 29; step++) {
      await late.advance(60_000);
      const nudge = late.reminder.snapshot().nudge;
      if (nudge && nudge.startedAt !== starts.at(-1))
        starts.push(nudge.startedAt);
    }
    expect(starts.map((start) => (start - starts[0]!) / 60_000)).toEqual([
      0, 8, 16, 24,
    ]);
  });

  it('never shows a new mood within five minutes of the last peek', async () => {
    const { reminder, advance, on } = await room({ at: at('19:58') });
    expect(reminder.snapshot().nudge?.stage).toBe(1);
    await advance(2 * 60_000);
    expect(on()).toBe(false);
    await advance(3 * 60_000);
    expect(reminder.snapshot().nudge?.stage).toBe(2);
  });

  it('says something new each time in an evening', async () => {
    const { reminder, advance } = await room({ at: at('23:30') });
    const said = new Set<string>();
    for (let step = 0; step < 3; step++) {
      said.add(reminder.snapshot().nudge!.message);
      await advance(10 * 60_000);
    }
    expect(said.size).toBe(3);
  });

  it('stops at once and restores the lamp when the lesson is done', async () => {
    const { reminder, lesson, strip, advance, logs, on, status } = await room();
    expect(strip()?.rgb).toEqual([255, 40, 24]);
    lesson.reading = { status: 'done', streak: 42 };
    // "Klart!" asks Duolingo at once.
    const snapshot = await reminder.act({ action: 'check' });
    expect(snapshot).toMatchObject({ status: 'done', nudge: null, streak: 42 });
    await flush();
    expect(on()).toBe(false);
    expect(strip()?.rgb).toBeUndefined();
    expect(strip()?.colorTemperature).toBe(2700);
    expect(logs).toContain('duolingo: reminder 1 ended: lesson done');
    // Done stays done for the evening: Duolingo is not asked again.
    const reads = lesson.reads;
    await advance(60 * 60_000);
    expect(lesson.reads).toBe(reads);
    expect(status()).toBe('done');
    expect(on()).toBe(false);
  });

  it('keeps to normal when Duolingo cannot be read', async () => {
    const { reminder, lesson, advance } = await room({
      source: {
        kind: 'poll',
        read: async () => ({
          status: 'unknown',
          streak: null,
          error: 'unreachable',
        }),
      },
    });
    expect(reminder.snapshot()).toMatchObject({
      status: 'unknown',
      gate: 'unknown',
      error: 'unreachable',
      nudge: null,
    });
    await advance(60 * 60_000);
    expect(reminder.snapshot().nudge).toBeNull();
    expect(lesson.reads).toBe(0);
  });

  it('goes quiet when Duolingo stops answering', async () => {
    const { reminder, lesson, advance } = await room();
    lesson.reading = { status: 'unknown', streak: null, error: 'timeout' };
    await advance(45 * 60_000);
    expect(reminder.snapshot()).toMatchObject({
      status: 'unknown',
      nudge: null,
    });
  });

  it('waits for someone in the room, and leaves with them', async () => {
    const { reminder, engine, advance, on } = await room({ occupied: false });
    expect(reminder.snapshot()).toMatchObject({ gate: 'room', nudge: null });
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    });
    await flush();
    expect(on()).toBe(true);
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'confirmed_empty',
      personCount: 0,
    });
    await advance(1000);
    expect(reminder.snapshot()).toMatchObject({ gate: 'room', nudge: null });
  });

  it('keeps quiet during a film scene and outside the evening', async () => {
    const { reminder, engine, advance, on } = await room({ at: at('17:00') });
    expect(reminder.snapshot().gate).toBe('outside');
    await engine.activateScene('scene.movie_light');
    await advance(70 * 60_000);
    expect(reminder.snapshot()).toMatchObject({ gate: 'scene', nudge: null });
    await engine.activateScene('scene.soft_light');
    await flush();
    expect(on()).toBe(true);

    // Midnight: Duo goes, and nothing comes until tomorrow evening.
    const late = await room({ at: at('23:59') });
    expect(late.on()).toBe(true);
    await late.advance(2 * 60_000);
    expect(late.reminder.snapshot()).toMatchObject({
      gate: 'outside',
      nudge: null,
    });
  });

  it('respects a snooze, a "not tonight" and the switch', async () => {
    const { reminder, advance, switchState, on } = await room();
    await reminder.act({ action: 'snooze', minutes: 60 });
    expect(reminder.snapshot()).toMatchObject({ gate: 'snoozed', nudge: null });
    await advance(59 * 60_000);
    expect(on()).toBe(false);
    await advance(60_000);
    expect(on()).toBe(true);

    // 21:00: Duo looks in again. "Not tonight" sends him away.
    await reminder.act({ action: 'dismiss' });
    expect(reminder.snapshot()).toMatchObject({
      gate: 'dismissed',
      dismissedToday: true,
      nudge: null,
    });
    await advance(50 * 60_000);
    expect(on()).toBe(false);
    // Taken back on the panel: the next one comes when it is due.
    await reminder.act({ action: 'resume' });
    expect(on()).toBe(true);

    await reminder.act({ action: 'enable', value: false });
    expect(switchState.enabled).toBe(false);
    expect(reminder.snapshot()).toMatchObject({ gate: 'off', nudge: null });
  });

  it('never tints a lamp somebody set, and a hand during the tint wins', async () => {
    // Set by hand before the reminder: left alone.
    const early = await room({ at: at('17:55') });
    await early.engine.setLighting(
      'lighting.strip',
      { brightness: 70 },
      { actor: { type: 'user', id: 'test' } },
    );
    await early.advance(5 * 60_000);
    expect(early.on()).toBe(true);
    expect(early.strip()?.rgb).toBeUndefined();
    // Stage 1 does not tint; try a test, which does.
    await early.reminder.act({ action: 'test', stage: 3 });
    expect(early.reminder.snapshot().light).toMatchObject({
      state: 'skipped',
      reason: 'adjusted',
    });
    expect(early.strip()?.brightness).toBe(70);

    // Dimmed by hand while red: the brightness stays, the colour goes back.
    const { engine, strip, advance, reminder } = await room();
    expect(strip()?.rgb).toEqual([255, 40, 24]);
    await engine.setLighting(
      'lighting.strip',
      { brightness: 15 },
      { actor: { type: 'user', id: 'test' } },
    );
    await flush();
    await advance(20_000);
    expect(strip()).toMatchObject({ brightness: 15, colorTemperature: 2700 });
    expect(strip()?.rgb).toBeUndefined();
    expect(reminder.snapshot().light?.state).toBe('idle');
  });

  it('takes the red back when a new scene leaves the lamp out', async () => {
    const { engine, strip, advance, reminder } = await room();
    expect(strip()?.rgb).toEqual([255, 40, 24]);
    await engine.activateScene('scene.ceiling_only');
    await flush();
    await advance(20_000);
    expect(strip()?.rgb).toBeUndefined();
    expect(strip()?.colorTemperature).toBe(2700);
    expect(reminder.snapshot().light?.state).toBe('idle');
  });

  it('leaves Dynamisk and an all-off room alone', async () => {
    const { reminder, engine, strip } = await room({ at: at('17:55') });
    await engine.activateScene('scene.dynamic');
    await flush();
    await reminder.act({ action: 'test' });
    expect(reminder.snapshot().light).toMatchObject({
      state: 'skipped',
      reason: 'dynamic_scene',
    });
    await engine.activateScene('scene.all_off');
    await flush();
    await reminder.act({ action: 'test' });
    expect(reminder.snapshot().light?.reason).toBe('lamp_off');
    expect(strip()?.power).toBe(false);
  });

  it('tests both effects on demand, whatever the evening says', async () => {
    const { reminder, strip, advance, switchState, on } = await room({
      at: at('12:00'),
    });
    switchState.enabled = false;
    const snapshot = await reminder.act({ action: 'test', stage: 5 });
    expect(snapshot.nudge).toMatchObject({
      test: true,
      stage: 5,
      title: 'Sista chansen',
    });
    expect(strip()?.rgb).toEqual([255, 40, 24]);
    await advance(20_000);
    expect(on()).toBe(false);
    expect(strip()?.rgb).toBeUndefined();
    // A test does not push back the real reminders.
    expect(reminder.snapshot().nextAt).toBeNull();
  });

  it('hands back a tint that a restart interrupted', async () => {
    const first = await room({ at: at('12:00') });
    await first.reminder.act({ action: 'test' });
    expect(first.strip()?.rgb).toEqual([255, 40, 24]);
    first.reminder.dispose();
    // A new process with the same room intent.
    const second = new DuolingoReminder({
      clock: first.clock,
      config: DuolingoConfigSchema.parse({
        source: { type: 'duolingo', username: 'someone' },
        lighting: { target: 'lighting.strip' },
      }),
      engine: first.engine,
      source: { kind: 'poll', read: async () => first.lesson.reading },
    });
    cleanups.push(() => second.dispose());
    second.start();
    await flush();
    expect(first.strip()?.rgb).toBeUndefined();
    expect(first.strip()?.colorTemperature).toBe(2700);
  });

  it('follows a Home Assistant entity without polling', async () => {
    const entity = new HomeAssistantLessonSource('binary_sensor.duo');
    entity.acceptState({ entity_id: 'binary_sensor.duo', state: 'off' });
    const { reminder, on, status, strip } = await room({
      source: {
        kind: 'push',
        current: () => entity.current(),
        subscribe: (listener) => entity.subscribe(listener),
      },
    });
    expect(on()).toBe(true);
    entity.acceptState({ entity_id: 'binary_sensor.duo', state: 'on' });
    await flush();
    expect(status()).toBe('done');
    expect(on()).toBe(false);
    expect(strip()?.rgb).toBeUndefined();
    entity.invalidate();
    expect(reminder.snapshot().status).toBe('unknown');
  });

  it('starts a new day afresh', async () => {
    const { reminder, lesson, advance, on, status } = await room({
      at: at('21:00'),
    });
    lesson.reading = { status: 'done', streak: 42 };
    await reminder.act({ action: 'check' });
    await reminder.act({ action: 'dismiss' });
    expect(status()).toBe('done');
    lesson.reading = { status: 'pending', streak: 42 };
    // Yesterday's answer and "not tonight" do not carry over.
    await advance(21 * 60 * 60_000);
    expect(reminder.snapshot().dismissedToday).toBe(false);
    expect(on()).toBe(true);
  });
});

describe('the panel, the Hubs and the settings page', () => {
  it('adds the reminder to the experience API and routes its actions', async () => {
    const { reminder } = await room({ at: at('12:00') });
    const base: ExperienceApi = {
      snapshot: () => ({ routines: { ok: true } }),
      request: async () => ({ base: true }),
      subscribe: () => () => undefined,
    };
    const api = new DuolingoApi(base, reminder);
    expect(api.snapshot()).toMatchObject({
      routines: { ok: true },
      duolingo: { version: 1, gate: 'outside' },
    });
    const invocation = { actor: { type: 'user' as const, id: 'ui' } };
    expect(await api.request('routines/save', {}, invocation)).toEqual({
      base: true,
    });
    expect(
      await api.request(
        'duolingo/action',
        { action: 'test', stage: 5 },
        invocation,
      ),
    ).toMatchObject({ duolingo: { nudge: { test: true, stage: 5 } } });
    await expect(
      api.request('duolingo/action', { action: 'test', stage: 9 }, invocation),
    ).rejects.toThrow();
    await expect(
      api.request('duolingo/action', { action: 'reboot' }, invocation),
    ).rejects.toThrow();
  });

  it('offers the switch only with the reminder, and saves it only when used', async () => {
    const saved: unknown[] = [];
    const service = (duolingo: boolean) =>
      new HubSettingsService({
        rules: [],
        duolingo,
        save: async (settings) => {
          saved.push(settings);
          return settings;
        },
      });
    expect(
      service(false)
        .list()
        .map((item) => item.id),
    ).not.toContain('duolingo');
    const settings = service(true);
    expect(settings.list()).toContainEqual({
      id: 'duolingo',
      label: 'Duolingo-påminnelser',
      kind: 'toggle',
      value: true,
    });
    expect(settings.own().duolingo).toBeUndefined();
    await settings.set('duolingo', false);
    expect(settings.own().duolingo).toBe(false);
    expect(saved.at(-1)).toMatchObject({ duolingo: false });
  });
});
