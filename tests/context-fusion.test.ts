import { describe, expect, it } from 'vitest';
import {
  analyze,
  combineAcross,
  combineCorrelated,
  ContextFusion,
  ContextFusionConfigSchema,
  ContextEstimateSchema,
  decay,
  evidenceWeight,
  levelWithHysteresis,
  type Evidence,
  type ExternalEvidenceSource,
} from '../src/core/context-fusion.js';
import {
  config,
  hold,
  inputsFor,
  levelChanges,
  MINUTE,
  primaryChanges,
  SECOND,
  simulate,
  type DeviceSpec,
  type World,
} from './support/context-fusion.js';

const context = { level: 'unknown', incumbent: null } as const;
const device = (
  world: World,
  id: 'desktop' | 'laptop',
  now = 0,
  cfg = config(),
) => analyze(inputsFor(world, now), cfg, context).devices[id]!;

describe('decay and combination', () => {
  it('halves each half-life, never fades facts without one, and forgets after eight', () => {
    expect(decay(0, 90_000)).toBe(1);
    expect(decay(90_000, 90_000)).toBeCloseTo(0.5, 10);
    expect(decay(180_000, 90_000)).toBeCloseTo(0.25, 10);
    expect(decay(10 * 90_000, 90_000)).toBe(0);
    expect(decay(99_999_999, Infinity)).toBe(1);
    // An observation from the future is not older than now.
    expect(decay(-5_000, 90_000)).toBe(1);
  });

  it('signs a contribution by polarity and ages it by its kind', () => {
    const base: Evidence = {
      id: 'x:input',
      source: 'computer',
      kind: 'input',
      polarity: 1,
      strength: 2,
      observedAt: 0,
    };
    expect(evidenceWeight(base, 0)).toBe(2);
    expect(evidenceWeight(base, 90_000)).toBeCloseTo(1, 10);
    expect(evidenceWeight({ ...base, polarity: -1 }, 90_000)).toBeCloseTo(
      -1,
      10,
    );
    expect(evidenceWeight({ ...base, halfLifeMs: 10_000 }, 10_000)).toBeCloseTo(
      1,
      10,
    );
  });

  it('lets many weak correlated signals add far less than a strong one', () => {
    const weak = Array(8).fill(0.4);
    expect(combineCorrelated(weak, 3.6)).toBeCloseTo(0.4 + 0.3 * 0.4 * 7, 10);
    expect(combineCorrelated(weak, 3.6)).toBeLessThan(1.5);
    expect(combineCorrelated([3, 3, 3, 3], 3.6)).toBe(3.6);
    expect(combineCorrelated([-1, 0], 3.6)).toBe(0);
  });

  it('counts each further independent source half as much, up to a cap', () => {
    expect(combineAcross([2, 2, 2], 99)).toBeCloseTo(2 + 1 + 0.5, 10);
    expect(combineAcross([4, 4, 4], 4.5)).toBe(4.5);
  });

  it('keeps a level inside its hysteresis band', () => {
    // The boundary between unknown and likely is 1.2; the band is 0.6 wide.
    expect(levelWithHysteresis(1.3, 'unknown', 0.6)).toBe('unknown');
    expect(levelWithHysteresis(1.6, 'unknown', 0.6)).toBe('likely');
    expect(levelWithHysteresis(1.0, 'likely', 0.6)).toBe('likely');
    expect(levelWithHysteresis(0.8, 'likely', 0.6)).toBe('unknown');
    expect(levelWithHysteresis(5, 'absent', 0.6)).toBe('present');
    expect(levelWithHysteresis(-5, 'present', 0.6)).toBe('absent');
  });
});

describe('what one device says', () => {
  const typing: DeviceSpec = { inputAgeMs: 1000 };

  it('treats input at a fixed desktop in the room as strong evidence', () => {
    const d = device({ desktop: typing }, 'desktop');
    expect(d.anchored).toBe(true);
    expect(d.state).toBe('active');
    expect(d.pos).toBeGreaterThan(3.2);
    expect(d.pos).toBeLessThanOrEqual(3.6);
    expect(d.eligible).toBe(true);
  });

  it('treats the same input at an undocked laptop as moderate, boosted by an occupied sensor and cut by an empty one', () => {
    const unknown = device({ laptop: typing, sensor: 'unknown' }, 'laptop');
    const occupied = device({ laptop: typing, sensor: 'occupied' }, 'laptop');
    const empty = device({ laptop: typing, sensor: 'empty' }, 'laptop');
    expect(unknown.anchored).toBe(false);
    expect(unknown.pos).toBeGreaterThan(1.5);
    expect(unknown.pos).toBeLessThan(2.2);
    expect(occupied.pos).toBeGreaterThan(unknown.pos * 1.2);
    expect(empty.pos).toBeLessThan(unknown.pos * 0.6);
    // A laptop most likely elsewhere in the house must not drive the room.
    expect(empty.eligible).toBe(false);
    expect(unknown.eligible).toBe(true);
  });

  it('treats a laptop with an external display, on AC at home, as docked when its owner says so', () => {
    const docked = {
      inputAgeMs: 1000,
      device: { externalDisplays: 1, powerSource: 'ac' as const, atHome: true },
    };
    expect(device({ laptop: docked }, 'laptop').docked).toBe(true);
    expect(device({ laptop: docked }, 'laptop').pos).toBeGreaterThan(3.2);
    // Not on AC, no external display, away from home, or not declared dockable.
    for (const change of [
      { powerSource: 'battery' as const },
      { externalDisplays: 0 },
      { atHome: false },
    ])
      expect(
        device(
          { laptop: { ...docked, device: { ...docked.device, ...change } } },
          'laptop',
        ).docked,
      ).toBe(false);
    const undeclared = config({
      devices: {
        laptop: { kind: 'laptop', mobility: 'portable', placement: 'room' },
      },
    });
    expect(device({ laptop: docked }, 'laptop', 0, undeclared).docked).toBe(
      false,
    );
  });

  it('judges docking from Home Assistant when the laptop does not say where it is', () => {
    const docked = {
      inputAgeMs: 1000,
      device: { externalDisplays: 1, powerSource: 'ac' as const },
    };
    expect(device({ laptop: docked, home: 'home' }, 'laptop').docked).toBe(
      true,
    );
    expect(device({ laptop: docked, home: 'unknown' }, 'laptop').docked).toBe(
      false,
    );
  });

  it('reads locked, lid closed and display asleep as negative for that device only', () => {
    for (const [spec, state] of [
      [{ locked: true }, 'locked'],
      [{ device: { lidClosed: true } }, 'lid_closed'],
      [{ device: { displayAwake: false } }, 'display_off'],
    ] as const) {
      const analysis = analyze(
        inputsFor(
          {
            desktop: { inputAgeMs: 1000, ...spec },
            laptop: { inputAgeMs: 1000 },
          },
          0,
        ),
        config(),
        context,
      );
      expect(analysis.devices['desktop']!.state).toBe(state);
      expect(analysis.devices['desktop']!.pos).toBe(0);
      expect(analysis.devices['desktop']!.neg).toBeGreaterThan(0);
      expect(analysis.devices['desktop']!.eligible).toBe(false);
      // The other computer is untouched.
      expect(analysis.devices['laptop']!.state).toBe('active');
      expect(analysis.devices['laptop']!.pos).toBeGreaterThan(1.5);
    }
  });

  it('counts a closed laptop lid with an awake external display as clamshell use, not as inactive', () => {
    const d = device(
      {
        laptop: {
          inputAgeMs: 1000,
          device: { lidClosed: true, externalDisplays: 1, displayAwake: true },
        },
      },
      'laptop',
    );
    expect(d.state).toBe('active');
    const asleep = device(
      {
        laptop: {
          inputAgeMs: 1000,
          device: { lidClosed: true, externalDisplays: 1, displayAwake: false },
        },
      },
      'laptop',
    );
    expect(asleep.state).toBe('display_off');
  });

  it('lets the input age from the agent override the boolean idle flag', () => {
    // idle says true, but the keyboard was touched a second ago.
    const fresh = device(
      { desktop: { idle: true, inputAgeMs: 1000 } },
      'desktop',
    );
    expect(fresh.state).toBe('active');
    // idle says false, but nothing was touched for an hour.
    const stale = device(
      { desktop: { idle: false, inputAgeMs: 3_600_000 } },
      'desktop',
    );
    expect(stale.state).toBe('idle');
    // Without the age the flag decides.
    expect(
      device({ desktop: { idle: true, inputAgeMs: null } }, 'desktop').state,
    ).toBe('idle');
  });

  it('ages input by its half-life, counting the time since the sample', () => {
    const at = (inputAgeMs: number, sinceSampleMs = 0) =>
      analyze(
        inputsFor({ desktop: { inputAgeMs, app: null } }, sinceSampleMs, 0),
        config(),
        context,
      ).devices['desktop']!.pos;
    const fresh = at(0);
    expect(at(90_000)).toBeCloseTo(fresh / 2, 1);
    // The sample is 45 s old and the input was 45 s old when sampled.
    expect(at(45_000, 45_000)).toBeCloseTo(fresh / 2, 1);
    expect(at(20 * MINUTE)).toBe(0);
  });

  it('weights a not-idle heartbeat well below real input, and fades it faster', () => {
    const heartbeat = device({ desktop: { inputAgeMs: null } }, 'desktop');
    const input = device({ desktop: { inputAgeMs: 1000 } }, 'desktop');
    expect(heartbeat.pos).toBeLessThan(input.pos / 1.5);
    expect(heartbeat.signals).toContain('session_active');
    expect(input.signals).toContain('input');
  });

  it('adds media, audio and calls, but not as much as input', () => {
    const base: DeviceSpec = { inputAgeMs: null, idle: true, app: null };
    const media = device({ desktop: { ...base, media: 'music' } }, 'desktop');
    const audio = device({ desktop: { ...base, audio: true } }, 'desktop');
    const call = device(
      { desktop: { ...base, device: { cameraInUse: true } } },
      'desktop',
    );
    expect(media.pos).toBeGreaterThan(audio.pos);
    expect(call.pos).toBeGreaterThan(media.pos);
    expect(call.pos).toBeLessThan(3.4);
    const mic = device(
      { desktop: { ...base, device: { microphoneInUse: true } } },
      'desktop',
    );
    expect(mic.pos).toBeLessThan(call.pos);
  });

  it('cannot reach a strong signal by piling up weak ones', () => {
    const everything: DeviceSpec = {
      inputAgeMs: null,
      app: 'editor',
      audio: true,
      media: 'music',
      device: { microphoneInUse: true },
    };
    const laptop = device({ laptop: everything }, 'laptop');
    const typing = device({ laptop: { inputAgeMs: 1000 } }, 'laptop');
    expect(laptop.evidence.length).toBeGreaterThanOrEqual(4);
    expect(laptop.pos).toBeLessThan(typing.pos * 1.4);
    expect(laptop.pos).toBeLessThan(2.2);
  });

  it('applies the per-device weight overrides', () => {
    const quiet = config({
      devices: {
        desktop: {
          kind: 'desktop',
          mobility: 'fixed',
          placement: 'room',
          weights: { input: 0.5 },
        },
      },
    });
    const only: DeviceSpec = { inputAgeMs: 0, app: null };
    const normal = device({ desktop: only }, 'desktop').pos;
    const scaled = device({ desktop: only }, 'desktop', 0, quiet).pos;
    expect(scaled).toBeCloseTo(normal / 2, 1);
  });

  it('halves a fixed device with unknown placement and flips one in another room', () => {
    const placed = (placement: string) =>
      config({
        devices: {
          desktop: { kind: 'desktop', mobility: 'fixed', placement },
        },
      });
    const room = device(
      { desktop: { inputAgeMs: 0 } },
      'desktop',
      0,
      placed('room'),
    );
    const unknown = device(
      { desktop: { inputAgeMs: 0 } },
      'desktop',
      0,
      placed('unknown'),
    );
    const away = device(
      { desktop: { inputAgeMs: 0 } },
      'desktop',
      0,
      placed('elsewhere'),
    );
    expect(unknown.pos).toBeCloseTo(room.pos / 2, 1);
    expect(away.pos).toBe(0);
    expect(away.neg).toBeGreaterThan(1.5);
    expect(away.eligible).toBe(false);
  });

  it('never lets a computer without a stated placement become primary', () => {
    const unprofiled = ContextFusionConfigSchema.parse({
      mode: 'active',
      devices: {},
    });
    const unknown = config({
      devices: { desktop: { kind: 'desktop', mobility: 'fixed' } },
    });
    for (const cfg of [unprofiled, unknown]) {
      const fusion = new ContextFusion(cfg);
      const out = hold(
        fusion,
        {
          sensor: 'occupied',
          desktop: { inputAgeMs: 500, device: { form: 'desktop' } },
        },
        0,
        2 * MINUTE,
      );
      const last = out.at(-1)!;
      // Weak evidence: the room still reads present (the sensor says so) and
      // the desktop is in use, but it is never offered as the driver.
      expect(last.inRoom.level).toBe('present');
      expect(last.devices['desktop']).toMatchObject({
        state: 'active',
        eligible: false,
      });
      expect(last.primaryDeviceId).toBeNull();
      expect(out.every((e) => e.primaryDeviceId === null)).toBe(true);
    }
    // Declared in the room, the same desktop does become primary.
    const placed = hold(
      new ContextFusion(config()),
      { sensor: 'occupied', desktop: { inputAgeMs: 500 } },
      0,
      2 * MINUTE,
    ).at(-1)!;
    expect(placed.primaryDeviceId).toBe('desktop');
  });

  it('lets a portable computer that is not placed in the room never drive, docked or not', () => {
    const portable = config({
      devices: { laptop: { kind: 'laptop', mobility: 'portable' } },
    });
    const a = device(
      { sensor: 'occupied', laptop: { inputAgeMs: 500 } },
      'laptop',
      0,
      portable,
    );
    expect(a.use).toBeGreaterThan(0.6);
    expect(a.eligible).toBe(false);
    // A laptop its owner says is docked at the desk is placed there by that
    // statement, whatever `placement` says.
    const dockable = config({
      devices: {
        laptop: { kind: 'laptop', mobility: 'portable', dockedMeans: true },
      },
    });
    const docked = device(
      {
        sensor: 'occupied',
        laptop: {
          inputAgeMs: 500,
          device: {
            externalDisplays: 1,
            powerSource: 'ac' as const,
            atHome: true,
          },
        },
      },
      'laptop',
      0,
      dockable,
    );
    expect(docked.docked).toBe(true);
    expect(docked.eligible).toBe(true);
  });

  it('falls back to what the agent says about the form when a device has no profile', () => {
    const none = ContextFusionConfigSchema.parse({ mode: 'shadow' });
    const desk = analyze(
      inputsFor({ desktop: { inputAgeMs: 0, device: { form: 'desktop' } } }, 0),
      none,
      context,
    ).devices['desktop']!;
    expect(desk.anchored).toBe(true);
    // Placement is unknown, so only half the strength of a declared desk.
    expect(desk.pos).toBeLessThan(2);
    const lap = analyze(
      inputsFor({ laptop: { inputAgeMs: 0, device: { form: 'laptop' } } }, 0),
      none,
      context,
    ).devices['laptop']!;
    expect(lap.anchored).toBe(false);
  });

  it('does not use an offline, stale or very old reading, and does not count it as negative', () => {
    for (const spec of [
      { availability: 'offline' as const },
      { freshness: 'stale' as const },
      { availability: 'unknown' as const },
    ]) {
      const d = device({ desktop: { ...spec, inputAgeMs: 0 } }, 'desktop');
      expect(d.state).toBe('unavailable');
      expect(d.pos).toBe(0);
      expect(d.neg).toBe(0);
    }
    // Fresh according to the adapter but received three minutes ago.
    const old = analyze(
      inputsFor({ desktop: { inputAgeMs: 0 } }, 3 * MINUTE, 0),
      config(),
      context,
    ).devices['desktop']!;
    expect(old.state).toBe('unavailable');
  });

  it('says a portable computer away from home is probably with the person', () => {
    const d = device(
      { laptop: { inputAgeMs: 0, device: { atHome: false } } },
      'laptop',
    );
    expect(d.pos).toBe(0);
    expect(d.neg).toBeGreaterThan(1.5);
  });
});

describe('conflicts between the sensor, home and the computers', () => {
  const run = (world: World, forMs = 3 * MINUTE) => {
    const fusion = new ContextFusion(config());
    return hold(fusion, world, 0, forMs).at(-1)!;
  };

  it('sensor occupied with no computer evidence is present', () => {
    expect(run({ sensor: 'occupied' }).inRoom.level).toBe('present');
  });

  it('never lets a computer argue an occupied room empty', () => {
    const e = run({
      sensor: 'occupied',
      desktop: { locked: true },
      laptop: { idle: true, inputAgeMs: 3_600_000 },
    });
    expect(e.inRoom.level).toBe('present');
    expect(e.inRoom.conflicts).toEqual([]);
  });

  it('reports fresh desktop input against an empty sensor as likely context and flags it', () => {
    const e = run({ sensor: 'empty', desktop: { inputAgeMs: 4000 } });
    expect(e.inRoom.level).toBe('likely');
    expect(e.inRoom.conflicts).toEqual(['sensor_empty_desk_input']);
    expect(e.reasons.join(' ')).toMatch(/sensor miss/);
  });

  it('does not read fresh input as a sensor miss from a computer with no stated placement', () => {
    const fusion = new ContextFusion(
      config({ devices: { desktop: { kind: 'desktop', mobility: 'fixed' } } }),
    );
    const e = hold(
      fusion,
      { sensor: 'empty', desktop: { inputAgeMs: 4000 } },
      0,
      3 * MINUTE,
    ).at(-1)!;
    expect(e.inRoom.conflicts).not.toContain('sensor_empty_desk_input');
    expect(e.inRoom.conflicts).toEqual(['sensor_empty_computer_active']);
    expect(e.inRoom.level).toBe('unknown');
  });

  it('lets that exception expire as the input ages', () => {
    const e = run({ sensor: 'empty', desktop: { inputAgeMs: 25_000 } });
    expect(e.inRoom.level).toBe('unknown');
    expect(e.inRoom.conflicts).toEqual(['sensor_empty_computer_active']);
  });

  it('does not apply the desk exception when Home Assistant says away', () => {
    const e = run({
      sensor: 'empty',
      home: 'away',
      desktop: { inputAgeMs: 2000 },
    });
    expect(e.inRoom.conflicts).not.toContain('sensor_empty_desk_input');
    expect(e.inRoom.level).toBe('unknown');
  });

  it('relies on the computers when the sensor is unknown', () => {
    expect(
      run({ sensor: 'unknown', desktop: { inputAgeMs: 1000 } }).inRoom.level,
    ).toBe('present');
    expect(
      run({ sensor: 'unknown', laptop: { inputAgeMs: 1000 } }).inRoom.level,
    ).toBe('likely');
    expect(run({ sensor: 'unknown' }).inRoom.level).toBe('unknown');
  });

  it('calls an empty room with only an undocked laptop in use unknown, never present', () => {
    const e = run({ sensor: 'empty', laptop: { inputAgeMs: 1000 } });
    expect(e.inRoom.level).toBe('unknown');
    expect(e.primaryDeviceId).toBeNull();
  });

  it('is absent when home says away, unless a fixed device is in use right now', () => {
    expect(run({ home: 'away' }).inRoom.level).toBe('absent');
    expect(
      run({ home: 'away', laptop: { inputAgeMs: 1000 } }).inRoom.level,
    ).not.toBe('present');
    const desk = run({ home: 'away', desktop: { inputAgeMs: 1000 } });
    expect(desk.inRoom.level).toBe('unknown');
    expect(desk.inRoom.conflicts).toEqual(['home_away_but_active']);
  });

  it('lets two active computers both be activities and chooses the desktop', () => {
    const e = run({
      sensor: 'occupied',
      desktop: { activity: 'gaming', inputAgeMs: 1000, fullscreen: true },
      laptop: { activity: 'desktop', inputAgeMs: 1000 },
    });
    expect(e.primaryDeviceId).toBe('desktop');
    expect(e.activities.map((a) => `${a.deviceId}:${a.kind}`).sort()).toEqual([
      'desktop:gaming',
      'laptop:work',
    ]);
  });

  it('keeps the evidence list short, material and strongest first', () => {
    const e = run({
      sensor: 'occupied',
      desktop: { inputAgeMs: 1000, app: 'editor' },
    });
    expect(e.inRoom.evidence[0]).toBe('sensor:occupied');
    expect(e.inRoom.evidence).toContain('desktop:input');
    expect(e.inRoom.evidence.length).toBeLessThanOrEqual(16);
    expect(ContextEstimateSchema.safeParse(e).success).toBe(true);
  });

  it('treats an exit grace as weak occupancy', () => {
    const e = run({ sensor: 'occupied', exitPending: true });
    expect(e.inRoom.level).toBe('unknown');
  });
});

describe('time: dwell, hysteresis and stickiness', () => {
  it('arrives quickly: present after the arrive dwell, not before', () => {
    const fusion = new ContextFusion(config());
    const world: World = { sensor: 'occupied' };
    expect(fusion.update(inputsFor(world, 0)).inRoom.level).toBe('unknown');
    expect(fusion.update(inputsFor(world, 2 * SECOND)).inRoom.level).toBe(
      'unknown',
    );
    expect(fusion.update(inputsFor(world, 3 * SECOND)).inRoom.level).toBe(
      'present',
    );
  });

  it('leaves slowly: still present for most of a minute after the sensor says empty', () => {
    const fusion = new ContextFusion(config());
    hold(fusion, { sensor: 'occupied' }, 0, 10 * SECOND);
    const out = hold(fusion, { sensor: 'empty' }, 10 * SECOND, 90 * SECOND);
    const left = out.findIndex((e) => e.inRoom.level !== 'present');
    expect(left).toBeGreaterThan(0);
    // 5 s steps from t = 10 s: it leaves at 70 s, a minute after the change.
    expect(out[left]!.at - 10 * SECOND).toBe(60 * SECOND);
    expect(out[left]!.inRoom.level).toBe('absent');
  });

  it('restarts the dwell when the direction turns back', () => {
    const fusion = new ContextFusion(config());
    hold(fusion, { sensor: 'occupied' }, 0, 10 * SECOND);
    hold(fusion, { sensor: 'empty' }, 10 * SECOND, 50 * SECOND);
    // Just before the level would leave, the sensor sees someone again.
    const back = hold(fusion, { sensor: 'occupied' }, 61 * SECOND, 3 * MINUTE);
    expect(back.every((e) => e.inRoom.level === 'present')).toBe(true);
  });

  it('changes level at most once when the input alternates every five seconds', () => {
    const fusion = new ContextFusion(config());
    const estimates = simulate(
      fusion,
      (at) => ({
        sensor: 'unknown',
        desktop:
          (at / (5 * SECOND)) % 2 === 0
            ? { inputAgeMs: 300 }
            : { idle: true, inputAgeMs: 3_600_000 },
      }),
      0,
      10 * MINUTE,
    );
    // It does arrive (otherwise the bound would prove nothing), once.
    expect(levelChanges(estimates)).toBe(1);
    expect(estimates.at(-1)!.inRoom.level).toBe('present');
    expect(primaryChanges(estimates)).toBeLessThanOrEqual(2);
  });

  it('changes level at most once when the sensor alternates every five seconds', () => {
    const fusion = new ContextFusion(config());
    const estimates = simulate(
      fusion,
      (at) => ({
        sensor: (at / (5 * SECOND)) % 2 === 0 ? 'occupied' : 'empty',
      }),
      0,
      10 * MINUTE,
    );
    expect(levelChanges(estimates)).toBe(1);
    expect(estimates.at(-1)!.inRoom.level).toBe('present');
  });

  it('never arrives for input that flickers faster than the arrive dwell', () => {
    const fusion = new ContextFusion(config());
    const estimates = simulate(
      fusion,
      (at) => ({
        sensor: (at / SECOND) % 2 === 0 ? 'occupied' : 'empty',
      }),
      0,
      2 * MINUTE,
      SECOND,
    );
    expect(levelChanges(estimates)).toBe(0);
  });

  it('stays bounded under seeded random noise on every source', () => {
    let seed = 12345;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    // One world per heartbeat, drawn once so wake-ups see the same world.
    const worlds = new Map<number, World>();
    const worldAt = (at: number): World => {
      let world = worlds.get(at);
      if (!world) {
        world = {
          sensor:
            random() < 0.5 ? 'occupied' : random() < 0.5 ? 'empty' : 'unknown',
          home: random() < 0.1 ? 'away' : 'home',
          desktop:
            random() < 0.5
              ? { inputAgeMs: Math.floor(random() * 120_000) }
              : { locked: true },
          laptop: {
            inputAgeMs: Math.floor(random() * 600_000),
            idle: random() < 0.5,
          },
        };
        worlds.set(at, world);
      }
      return world;
    };
    const fusion = new ContextFusion(config());
    const estimates = simulate(fusion, worldAt, 0, 30 * MINUTE);
    // 360 heartbeats of heavy noise: a flip every few samples would be ~180.
    expect(levelChanges(estimates)).toBeLessThan(30);
    expect(primaryChanges(estimates)).toBeLessThan(30);
  });

  it('adopts a first device quickly and a challenger only after a lead held for a while', () => {
    const fusion = new ContextFusion(config());
    // The laptop is used first (sensor occupied: its use is boosted).
    const first = hold(
      fusion,
      { sensor: 'occupied', laptop: { inputAgeMs: 500 } },
      0,
      10 * SECOND,
    );
    expect(first[0]!.primaryDeviceId).toBeNull();
    expect(first.at(-1)!.primaryDeviceId).toBe('laptop');
    // The desktop begins to be used and clearly leads.
    const world: World = {
      sensor: 'occupied',
      laptop: { inputAgeMs: 500 },
      desktop: { inputAgeMs: 500 },
    };
    const out = hold(fusion, world, 15 * SECOND, 30 * SECOND);
    const switched = out.find((e) => e.primaryDeviceId === 'desktop')!;
    expect(switched).toBeDefined();
    expect(switched.at - 15 * SECOND).toBeGreaterThanOrEqual(12 * SECOND);
    expect(primaryChanges(out)).toBe(1);
  });

  it('does not switch for a challenger that leads by less than the margin', () => {
    const fusion = new ContextFusion(config());
    // Two docked-like laptops are not available; use desktop and the laptop
    // docked at the desk, whose strengths are equal: no lead, no switch.
    const docked = {
      inputAgeMs: 500,
      device: { externalDisplays: 1, powerSource: 'ac' as const, atHome: true },
    };
    hold(
      fusion,
      { sensor: 'occupied', desktop: { inputAgeMs: 500 } },
      0,
      10 * SECOND,
    );
    const out = hold(
      fusion,
      { sensor: 'occupied', desktop: { inputAgeMs: 500 }, laptop: docked },
      15 * SECOND,
      3 * MINUTE,
    );
    expect(out.every((e) => e.primaryDeviceId === 'desktop')).toBe(true);
  });

  it('releases a device that stops qualifying only after the release dwell', () => {
    const fusion = new ContextFusion(config());
    hold(
      fusion,
      { sensor: 'occupied', desktop: { inputAgeMs: 500 } },
      0,
      10 * SECOND,
    );
    const out = hold(
      fusion,
      { sensor: 'occupied', desktop: { locked: true } },
      15 * SECOND,
      40 * SECOND,
    );
    const released = out.find((e) => e.primaryDeviceId === null)!;
    expect(released.at - 15 * SECOND).toBe(15 * SECOND);
  });

  it('hands over to another device when the incumbent stops qualifying', () => {
    const fusion = new ContextFusion(config());
    hold(
      fusion,
      { sensor: 'occupied', desktop: { inputAgeMs: 500 } },
      0,
      10 * SECOND,
    );
    const out = hold(
      fusion,
      {
        sensor: 'occupied',
        desktop: { locked: true },
        laptop: { inputAgeMs: 500 },
      },
      15 * SECOND,
      40 * SECOND,
    );
    expect(out.at(-1)!.primaryDeviceId).toBe('laptop');
  });
});

describe('activities', () => {
  it('reports several at once and keeps their start time', () => {
    const fusion = new ContextFusion(config());
    const world: World = {
      sensor: 'occupied',
      desktop: { activity: 'gaming', fullscreen: true, inputAgeMs: 500 },
      laptop: {
        activity: 'music',
        audio: true,
        media: 'music',
        inputAgeMs: 400_000,
      },
    };
    const out = hold(fusion, world, 1000, 60 * SECOND);
    const last = out.at(-1)!;
    const gaming = last.activities.find((a) => a.kind === 'gaming')!;
    const music = last.activities.find((a) => a.kind === 'music')!;
    expect(gaming.deviceId).toBe('desktop');
    expect(music.deviceId).toBe('laptop');
    expect(gaming.since).toBe(1000);
    expect(gaming.confidence).toBeGreaterThan(0.8);
  });

  it('keeps an activity through a gap shorter than ten seconds, and ends it after', () => {
    const fusion = new ContextFusion(config());
    const playing: World = {
      sensor: 'occupied',
      laptop: {
        activity: 'music',
        audio: true,
        media: 'music',
        inputAgeMs: 1000,
      },
    };
    hold(fusion, playing, 0, 20 * SECOND);
    const gap: World = {
      sensor: 'occupied',
      laptop: { activity: 'desktop', inputAgeMs: 1000 },
    };
    const during = fusion.update(inputsFor(gap, 25 * SECOND));
    expect(during.activities.find((a) => a.kind === 'music')?.since).toBe(0);
    const after = fusion.update(inputsFor(gap, 40 * SECOND));
    expect(after.activities.find((a) => a.kind === 'music')).toBeUndefined();
    // A new start is a new since.
    const again = fusion.update(inputsFor(playing, 45 * SECOND));
    expect(again.activities.find((a) => a.kind === 'music')?.since).toBe(
      45 * SECOND,
    );
  });

  it('reports a call from the camera or the microphone', () => {
    const e = new ContextFusion(config()).update(
      inputsFor(
        {
          sensor: 'occupied',
          laptop: { inputAgeMs: 100, device: { cameraInUse: true } },
        },
        0,
      ),
    );
    expect(e.activities).toContainEqual(
      expect.objectContaining({ kind: 'call', deviceId: 'laptop' }),
    );
  });

  it('reports a locked device as idle and shows music from it without a call to action', () => {
    const e = new ContextFusion(config()).update(
      inputsFor(
        {
          sensor: 'occupied',
          desktop: { locked: true, activity: 'music', audio: true },
        },
        0,
      ),
    );
    expect(e.activities.map((a) => a.kind).sort()).toEqual(['idle', 'music']);
    expect(e.primaryDeviceId).toBeNull();
  });
});

describe('external evidence', () => {
  class FakePlex implements ExternalEvidenceSource {
    readonly id = 'plex';
    items: Evidence[] = [];
    private readonly listeners = new Set<() => void>();
    current(now: number) {
      return this.items.filter((item) => item.observedAt <= now);
    }
    subscribe(listener: () => void) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }
    set(items: Evidence[]) {
      this.items = items;
      for (const listener of this.listeners) listener();
    }
  }
  const playback = (over: Partial<Evidence> = {}): Evidence => ({
    id: 'plex:tv:playback',
    source: 'external',
    deviceId: 'plex:tv',
    kind: 'playback',
    polarity: 1,
    strength: 1.8,
    observedAt: 0,
    activity: 'video',
    ...over,
  });

  it('adds room-level evidence and an activity without touching the model', () => {
    const source = new FakePlex();
    source.set([playback()]);
    const fusion = new ContextFusion(config());
    const e = fusion.update({
      ...inputsFor({ sensor: 'unknown' }, 1000),
      external: source.current(1000),
    });
    expect(e.inRoom.score).toBeGreaterThan(1.2);
    expect(e.inRoom.evidence).toContain('plex:tv:playback');
    expect(e.activities).toContainEqual(
      expect.objectContaining({ kind: 'video', deviceId: 'plex:tv' }),
    );
    // Not a computer, so it can never be the primary device.
    expect(e.primaryDeviceId).toBeNull();
  });

  it('cannot outweigh the sensor, and fades like anything else', () => {
    const source = new FakePlex();
    source.set([playback({ strength: 99 })]);
    const e = new ContextFusion(config()).update({
      ...inputsFor({ sensor: 'empty' }, 1000),
      external: source.current(1000),
    });
    // Capped at 2.0 against the sensor's −3.6.
    expect(e.inRoom.score).toBeCloseTo(-1.6 + 0.0, 1);
    expect(['unlikely', 'unknown']).toContain(e.inRoom.level);
    const later = analyze(
      { ...inputsFor({ sensor: 'unknown' }, 600_000), external: [playback()] },
      config(),
      context,
    );
    expect(later.score).toBeLessThan(0.1);
  });

  it('bounds hostile evidence: odd half-lives, activities and numbers', () => {
    const hostile = (over: Record<string, unknown>) =>
      playback(over as Partial<Evidence>);
    const score = (item: Evidence, now: number) =>
      analyze(
        { ...inputsFor({ sensor: 'unknown' }, now), external: [item] },
        config(),
        context,
      ).score;
    const day = 24 * 60 * MINUTE;
    // Evidence that claims never to fade, or whose half-life is not a number,
    // is still forgotten like any other.
    for (const halfLifeMs of [Infinity, NaN, 1e300, 0, -5])
      expect(score(hostile({ halfLifeMs }), day)).toBe(0);
    // A sane request is honoured.
    expect(
      score(hostile({ halfLifeMs: 20_000, activity: undefined }), 20_000),
    ).toBeCloseTo(score(hostile({ activity: undefined }), 0) / 2, 1);
    // An activity that is not one of the known kinds never reaches the estimate.
    const e = new ContextFusion(config()).update({
      ...inputsFor({ sensor: 'unknown' }, 1000),
      external: [
        hostile({ activity: 'self_destruct' }),
        hostile({ id: 'plex:tv:b', activity: 'video' }),
      ],
    });
    expect(ContextEstimateSchema.safeParse(e).success).toBe(true);
    expect(e.activities.map((a) => a.kind)).toEqual(['video']);
    // Non-finite strengths and times are dropped.
    for (const bad of [
      { strength: NaN },
      { strength: Infinity },
      { observedAt: NaN },
    ])
      expect(score(hostile(bad), 1000)).toBe(0);
  });

  it('ignores kinds that would impersonate the sensor or home state', () => {
    const forged = playback({ kind: 'presence_sensor', strength: 2 });
    const home = playback({ kind: 'home_state', polarity: -1 });
    const e = analyze(
      { ...inputsFor({ sensor: 'unknown' }, 0), external: [forged, home] },
      config(),
      context,
    );
    expect(e.score).toBe(0);
  });

  it('folds evidence about a computer into that computer', () => {
    const e = analyze(
      {
        ...inputsFor(
          { sensor: 'unknown', desktop: { inputAgeMs: 3_600_000 } },
          1000,
        ),
        external: [
          playback({
            deviceId: 'desktop',
            id: 'desktop:playback',
            kind: 'media_playing',
            strength: 1,
          }),
        ],
      },
      config(),
      context,
    );
    expect(e.devices['desktop']!.signals).toContain('media_playing');
  });

  it('applies external negatives only when the sensor does not see anyone', () => {
    const away = playback({ polarity: -1, strength: 2 });
    const occupied = analyze(
      { ...inputsFor({ sensor: 'occupied' }, 1000), external: [away] },
      config(),
      context,
    );
    expect(occupied.score).toBeCloseTo(3.6, 1);
    const unknown = analyze(
      { ...inputsFor({ sensor: 'unknown' }, 1000), external: [away] },
      config(),
      context,
    );
    expect(unknown.score).toBeCloseTo(-2, 1);
  });
});

describe('when the next look is worth taking (nextWakeAt)', () => {
  it('is null before any input and when nothing depends on time', () => {
    const fusion = new ContextFusion(config());
    expect(fusion.nextWakeAt()).toBeNull();
    fusion.update(inputsFor({ sensor: 'occupied' }, 0));
    // The level is still unknown, so the arrive dwell is running...
    expect(fusion.nextWakeAt()).toBe(3 * SECOND);
    fusion.update(inputsFor({ sensor: 'occupied' }, 3 * SECOND));
    // ...and once present with only the sensor, no clock can change anything.
    expect(fusion.nextWakeAt()).toBeNull();
  });

  it('names the dwell deadline of a level change in progress', () => {
    const fusion = new ContextFusion(config());
    hold(fusion, { sensor: 'occupied' }, 0, 10 * SECOND);
    fusion.update(inputsFor({ sensor: 'empty' }, 20 * SECOND));
    expect(fusion.nextWakeAt()).toBe(80 * SECOND);
  });

  it('finds the moment fading input crosses a threshold, through every earlier wake', () => {
    const fusion = new ContextFusion(config());
    // One reading, never refreshed: typing a second before it was taken.
    const only = inputsFor(
      { sensor: 'empty', desktop: { inputAgeMs: 1000 } },
      0,
      0,
    );
    let estimate = fusion.update(only);
    expect(estimate.inRoom.conflicts).toEqual(['sensor_empty_desk_input']);
    const wakes: number[] = [];
    while (estimate.inRoom.conflicts.includes('sensor_empty_desk_input')) {
      const at = fusion.nextWakeAt();
      expect(at).not.toBeNull();
      wakes.push(at!);
      estimate = fusion.update({ ...only, now: at! });
      expect(wakes.length).toBeLessThan(10);
    }
    // The sensor-miss exception ends when the input is 20 s old (19 s from now).
    expect(wakes.at(-1)!).toBeGreaterThan(18 * SECOND);
    expect(wakes.at(-1)!).toBeLessThanOrEqual(21 * SECOND);
    expect(estimate.inRoom.conflicts).toEqual(['sensor_empty_computer_active']);
  });

  it('wakes when an activity is about to expire', () => {
    const fusion = new ContextFusion(config());
    hold(
      fusion,
      {
        sensor: 'occupied',
        laptop: {
          activity: 'music',
          audio: true,
          media: 'music',
          inputAgeMs: 0,
        },
      },
      0,
      20 * SECOND,
    );
    fusion.update(
      inputsFor(
        { sensor: 'occupied', laptop: { activity: 'desktop', inputAgeMs: 0 } },
        25 * SECOND,
      ),
    );
    const at = fusion.nextWakeAt();
    expect(at).toBeGreaterThan(25 * SECOND);
    expect(at).toBeLessThanOrEqual(31 * SECOND);
  });
});

describe('purity', () => {
  it('is deterministic: the same steps give the same estimates', () => {
    const steps = (): unknown[] => {
      const fusion = new ContextFusion(config());
      const out: unknown[] = [];
      for (let at = 0; at <= 5 * MINUTE; at += 5 * SECOND)
        out.push(
          fusion.update(
            inputsFor(
              {
                sensor: at % 20_000 === 0 ? 'empty' : 'occupied',
                desktop: { inputAgeMs: (at / 5) % 50_000 },
                laptop: { inputAgeMs: 20_000 },
              },
              at,
            ),
          ),
        );
      return out;
    };
    expect(steps()).toEqual(steps());
  });

  it('does not change its inputs', () => {
    const inputs = inputsFor(
      { sensor: 'empty', desktop: { inputAgeMs: 500 } },
      1000,
    );
    const before = structuredClone(inputs);
    new ContextFusion(config()).update(inputs);
    expect(inputs).toEqual(before);
  });
});

describe('configuration', () => {
  it('defaults to off with no devices and sane parameters', () => {
    const parsed = ContextFusionConfigSchema.parse({});
    expect(parsed.mode).toBe('off');
    expect(parsed.devices).toEqual({});
    expect(parsed.params.arriveDwellMs).toBeLessThan(
      parsed.params.leaveDwellMs,
    );
    expect(parsed.params.primary.switchDwellMs).toBeGreaterThan(
      parsed.params.primary.adoptDwellMs,
    );
  });

  it('is strict about unknown keys, modes, kinds and out-of-range numbers', () => {
    const bad = (value: unknown) =>
      expect(ContextFusionConfigSchema.safeParse(value).success).toBe(false);
    bad({ mode: 'loud' });
    bad({ extra: true });
    bad({ devices: { desktop: { kind: 'toaster', mobility: 'fixed' } } });
    bad({ devices: { desktop: { kind: 'desktop', mobility: 'sideways' } } });
    bad({
      devices: { desktop: { kind: 'desktop', mobility: 'fixed', surprise: 1 } },
    });
    bad({
      devices: {
        desktop: { kind: 'desktop', mobility: 'fixed', weights: { input: 9 } },
      },
    });
    bad({ devices: { 'not valid': { kind: 'desktop', mobility: 'fixed' } } });
    bad({ params: { leaveDwellMs: 10 } });
    bad({ params: { primary: { minScore: 0 } } });
  });

  it('accepts docking only for a portable device', () => {
    expect(
      ContextFusionConfigSchema.safeParse({
        devices: {
          laptop: { kind: 'laptop', mobility: 'portable', dockedMeans: true },
        },
      }).success,
    ).toBe(true);
    expect(
      ContextFusionConfigSchema.safeParse({
        devices: {
          desktop: { kind: 'desktop', mobility: 'fixed', dockedMeans: true },
        },
      }).success,
    ).toBe(false);
  });
});
