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
  duoCopy,
  duolingoHubRule,
  DuolingoConfigSchema,
  inReminderWindow,
  readDuolingoProfile,
  readLessonEntityState,
  reminderGate,
  reminderStage,
  type LessonReading,
  type ReminderGateInput,
} from '../src/core/duolingo.js';
import {
  composeHubPolicy,
  evaluateCondition,
  HubRulesSchema,
  stockholmClock,
  type HubFacts,
} from '../src/core/hub-rules.js';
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

const window = { from: '18:00', until: '22:30' };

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
  it('splits the window into four stages', () => {
    expect(reminderStage(minutes('18:00'), window)).toBe(1);
    expect(reminderStage(minutes('19:10'), window)).toBe(2);
    expect(reminderStage(minutes('20:20'), window)).toBe(3);
    expect(reminderStage(minutes('22:29'), window)).toBe(4);
    expect(inReminderWindow(minutes('17:59'), window)).toBe(false);
    expect(inReminderWindow(minutes('22:30'), window)).toBe(false);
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
      [{ minutes: minutes('22:45') }, 'outside'],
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

  it('gets more disappointed and leaves out the streak it does not know', () => {
    expect(duoCopy(1, 0, 10).title).toBe(DUO_LINES[1].title);
    expect(duoCopy(4, 0, 10).title).toBe('Sista chansen ikväll');
    for (let turn = 0; turn < 8; turn++) {
      expect(duoCopy(3, turn, null).message).not.toContain('{streak}');
      expect(duoCopy(3, turn, 0).message).not.toMatch(/\d+ dagar/);
    }
    expect(duoCopy(3, 2, 41).message).toBe('41 dagar i rad. Än så länge.');
    // Consecutive reminders say something new.
    expect(duoCopy(2, 0, 5).message).not.toBe(duoCopy(2, 1, 5).message);
  });
});

describe('configuration and the Hub rule', () => {
  it('fills in quiet defaults and refuses a window past midnight', () => {
    const config = DuolingoConfigSchema.parse({
      source: { type: 'duolingo', username: 'someone' },
    });
    expect(config).toMatchObject({
      enabled: true,
      pollMinutes: 5,
      window: { from: '18:00', until: '22:30' },
      everyMinutes: 45,
      showMinutes: 3,
      pauseDuringScenes: ['scene.all_off', 'scene.movie_light'],
      hub: { enabled: true, priority: 0, idleSeconds: 60 },
    });
    expect(config.lighting).toBeUndefined();
    expect(
      DuolingoConfigSchema.safeParse({
        source: { type: 'duolingo', username: 'someone' },
        window: { from: '21:00', until: '01:00' },
      }).success,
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
    expect(() =>
      validateRuntimeFileConfig(
        withDuolingo(
          {},
          {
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
              rules: [
                {
                  id: 'duolingo',
                  when: { home: 'home' },
                  then: { tags: ['x'] },
                },
              ],
            },
          },
        ),
      ),
    ).toThrow(/display\.rules\.0\.id/);
  });

  const facts = (duolingo: HubFacts['duolingo']): HubFacts => ({
    now: at('20:00'),
    hub: { id: 'bed', role: 'bed' },
    clock: stockholmClock(at('20:00')),
    home: 'home',
    arrivedAt: null,
    room: { presence: 'occupied', people: 1 },
    computers: {},
    lights: { anyOn: true, firstOnToday: null },
    musicPlaying: false,
    watching: false,
    airStuffy: false,
    duolingo,
  });

  it('reads the reminder as a three-valued fact', () => {
    const nudge = { duolingo: 'nudge' } as const;
    const pending = { duolingo: 'pending' } as const;
    expect(evaluateCondition(nudge, facts('nudge'))).toBe(true);
    expect(evaluateCondition(pending, facts('nudge'))).toBe(true);
    expect(evaluateCondition(nudge, facts('pending'))).toBe(false);
    expect(evaluateCondition({ duolingo: 'done' }, facts('done'))).toBe(true);
    expect(evaluateCondition(nudge, facts('off'))).toBe(false);
    expect(evaluateCondition(nudge, facts('unknown'))).toBe(null);
  });

  it('brings Duo up gently: from a resting page nobody just touched', () => {
    const config = DuolingoConfigSchema.parse({
      source: { type: 'duolingo', username: 'someone' },
      hub: { hubs: { role: 'desk' }, priority: 5 },
    });
    const rule = duolingoHubRule(config);
    // The rule is valid configuration in its own right.
    expect(HubRulesSchema.parse([rule])[0]).toEqual(rule);
    const policy = composeHubPolicy([rule], new Map([['duolingo', 1000]]));
    expect(policy.scene).toEqual({ kind: 'duo', skin: null, rule: 'duolingo' });
    expect(policy.pages).toContain('halsning');
    expect(policy.focus).toEqual({
      page: 'halsning',
      returnTo: 'home',
      fromPages: ['home', 'clock', 'foto'],
      idleSeconds: 60,
      rule: 'duolingo',
      token: 'duolingo@1000',
    });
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
      lighting: { target: 'lighting.strip' },
      ...over.config,
    }),
    engine,
    source,
    enabled: () => switchState.enabled,
    setEnabled: async (value) => {
      switchState.enabled = value;
    },
    log: (message) => logs.push(message),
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
  return {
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
  it('shows Duo, tints the lamp for a moment and hands it back to the scene', async () => {
    const { reminder, strip, advance, engine } = await room();
    expect(reminder.fact()).toBe('nudge');
    const nudge = reminder.snapshot().nudge!;
    expect(nudge).toMatchObject({ stage: 2, test: false });
    expect(nudge.title).toBe(DUO_LINES[2].title);
    expect(strip()).toMatchObject({ power: true, rgb: [255, 40, 24] });
    expect(reminder.snapshot().light?.state).toBe('tinted');
    // The ceiling keeps its white.
    expect(
      engine.state.lighting.devices['lighting.ceiling']!.effectiveDesired,
    ).toMatchObject({ colorTemperature: 2700 });

    await advance(20_000);
    expect(strip()).toMatchObject({ power: true, colorTemperature: 2700 });
    expect(strip()?.rgb).toBeUndefined();
    const device = engine.state.lighting.devices['lighting.strip']!;
    expect(
      Object.values(device.ownership).every((owner) => owner?.kind === 'scene'),
    ).toBe(true);
    expect(reminder.snapshot().light?.state).toBe('idle');

    // Duo stays for three minutes, then the Hub goes back.
    expect(reminder.fact()).toBe('nudge');
    await advance(3 * 60_000);
    expect(reminder.fact()).toBe('pending');
    expect(reminder.snapshot().nextAt).toBe(nudge.startedAt + 45 * 60_000);
  });

  it('comes back now and then, and only from the second stage with light', async () => {
    const { reminder, strip, advance } = await room({ at: at('18:10') });
    expect(reminder.snapshot().nudge?.stage).toBe(1);
    // Stage 1 leaves the lamp alone.
    expect(strip()?.rgb).toBeUndefined();
    await advance(3 * 60_000);
    expect(reminder.fact()).toBe('pending');
    await advance(40 * 60_000);
    expect(reminder.fact()).toBe('pending');
    await advance(3 * 60_000);
    expect(reminder.fact()).toBe('nudge');
  });

  it('stops at once and restores the lamp when the lesson is done', async () => {
    const { reminder, lesson, strip, advance, logs } = await room();
    expect(strip()?.rgb).toEqual([255, 40, 24]);
    lesson.reading = { status: 'done', streak: 42 };
    // While Duo is on screen, the profile is read every minute.
    await advance(60_000);
    expect(reminder.fact()).toBe('done');
    expect(reminder.snapshot().nudge).toBeNull();
    expect(strip()?.rgb).toBeUndefined();
    expect(strip()?.colorTemperature).toBe(2700);
    expect(logs).toContain('duolingo: reminder 1 ended: lesson done');
    // Done stays done for the evening: Duolingo is not asked again.
    const reads = lesson.reads;
    await advance(60 * 60_000);
    expect(lesson.reads).toBe(reads);
    expect(reminder.fact()).toBe('done');
  });

  it('"Klart!" asks Duolingo at once', async () => {
    const { reminder, lesson } = await room();
    lesson.reading = { status: 'done', streak: 42 };
    const snapshot = await reminder.act({ action: 'check' });
    expect(snapshot).toMatchObject({ status: 'done', nudge: null, streak: 42 });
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
    expect(reminder.fact()).toBe('unknown');
    expect(reminder.snapshot()).toMatchObject({
      gate: 'unknown',
      error: 'unreachable',
      nudge: null,
    });
    await advance(60 * 60_000);
    expect(reminder.snapshot().nudge).toBeNull();
    expect(lesson.reads).toBe(0);
  });

  it('ends a reminder that was showing when Duolingo stops answering', async () => {
    const { reminder, lesson, strip, advance } = await room();
    expect(reminder.fact()).toBe('nudge');
    lesson.reading = { status: 'unknown', streak: null, error: 'timeout' };
    await advance(60_000);
    expect(reminder.fact()).toBe('unknown');
    expect(strip()?.rgb).toBeUndefined();
  });

  it('waits for someone in the room, and leaves with them', async () => {
    const { reminder, engine, advance } = await room({ occupied: false });
    expect(reminder.snapshot()).toMatchObject({ gate: 'room', nudge: null });
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    });
    await flush();
    expect(reminder.fact()).toBe('nudge');
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'confirmed_empty',
      personCount: 0,
    });
    await advance(1000);
    expect(reminder.snapshot()).toMatchObject({ gate: 'room', nudge: null });
  });

  it('keeps quiet during a film scene and outside the evening', async () => {
    const { reminder, engine, advance } = await room({ at: at('17:00') });
    expect(reminder.snapshot().gate).toBe('outside');
    await engine.activateScene('scene.movie_light');
    await advance(70 * 60_000);
    expect(reminder.snapshot()).toMatchObject({ gate: 'scene', nudge: null });
    await engine.activateScene('scene.soft_light');
    await flush();
    expect(reminder.fact()).toBe('nudge');

    // The window closes: Duo goes, and nothing comes until tomorrow.
    const late = await room({ at: at('22:28') });
    expect(late.reminder.fact()).toBe('nudge');
    await late.advance(2 * 60_000);
    expect(late.reminder.snapshot()).toMatchObject({
      gate: 'outside',
      nudge: null,
    });
  });

  it('respects a snooze, a "not tonight" and the switch', async () => {
    const { reminder, advance, switchState } = await room();
    await reminder.act({ action: 'snooze', minutes: 60 });
    expect(reminder.snapshot()).toMatchObject({ gate: 'snoozed', nudge: null });
    await advance(59 * 60_000);
    expect(reminder.snapshot().nudge).toBeNull();
    await advance(2 * 60_000);
    expect(reminder.fact()).toBe('nudge');

    // 21:01: Duo looks in again. "Not tonight" sends him away.
    await reminder.act({ action: 'dismiss' });
    expect(reminder.snapshot()).toMatchObject({
      gate: 'dismissed',
      dismissedToday: true,
    });
    await advance(50 * 60_000);
    expect(reminder.snapshot().nudge).toBeNull();
    // Taken back on the panel: the next one comes when it is due.
    await reminder.act({ action: 'resume' });
    expect(reminder.fact()).toBe('nudge');

    await reminder.act({ action: 'enable', value: false });
    expect(switchState.enabled).toBe(false);
    expect(reminder.fact()).toBe('off');
    expect(reminder.snapshot().nudge).toBeNull();
  });

  it('never tints a lamp somebody set, and a hand during the tint wins', async () => {
    // Set by hand before the reminder: left alone.
    const early = await room({ at: at('17:55') });
    await early.engine.setLighting(
      'lighting.strip',
      { brightness: 70 },
      { actor: { type: 'user', id: 'test' } },
    );
    await early.advance(6 * 60_000);
    expect(early.reminder.fact()).toBe('nudge');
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
    const { reminder, strip, advance, switchState } = await room({
      at: at('12:00'),
    });
    switchState.enabled = false;
    expect(reminder.fact()).toBe('off');
    const snapshot = await reminder.act({ action: 'test', stage: 4 });
    expect(snapshot.nudge).toMatchObject({
      test: true,
      stage: 4,
      title: 'Sista chansen ikväll',
    });
    expect(reminder.fact()).toBe('nudge');
    expect(strip()?.rgb).toEqual([255, 40, 24]);
    await advance(2 * 60_000);
    expect(reminder.fact()).toBe('off');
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
    const { reminder } = await room({
      source: {
        kind: 'push',
        current: () => entity.current(),
        subscribe: (listener) => entity.subscribe(listener),
      },
    });
    expect(reminder.fact()).toBe('nudge');
    entity.acceptState({ entity_id: 'binary_sensor.duo', state: 'on' });
    expect(reminder.fact()).toBe('done');
    entity.invalidate();
    expect(reminder.fact()).toBe('unknown');
  });

  it('starts a new day afresh', async () => {
    const { reminder, lesson, advance } = await room({ at: at('21:00') });
    lesson.reading = { status: 'done', streak: 42 };
    await reminder.act({ action: 'check' });
    await reminder.act({ action: 'dismiss' });
    expect(reminder.fact()).toBe('done');
    lesson.reading = { status: 'pending', streak: 42 };
    // Yesterday's answer and "not tonight" do not carry over.
    await advance(21 * 60 * 60_000);
    expect(reminder.snapshot().dismissedToday).toBe(false);
    expect(reminder.fact()).toBe('nudge');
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
        { action: 'test', stage: 2 },
        invocation,
      ),
    ).toMatchObject({ duolingo: { nudge: { test: true, stage: 2 } } });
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
