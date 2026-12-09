import { expect, it, vi } from 'vitest';
import { flush } from './support/async.js';
import { haMusicAdapter, musicRoom, ROOM } from './support/music.js';

const user = { actor: { type: 'user' as const }, source: 'dashboard' };

function setup() {
  const transport = vi.fn<typeof fetch>(
    async () => new Response(null, { status: 200 }),
  );
  const s = musicRoom({
    adapter: (clock) => haMusicAdapter(clock, { transport }),
    music: { feedbackTimeoutMs: 1_000 },
    // These cases pin the exact policy command and its feedback matching.
    musicAutomaticFades: false,
  });
  const { clock, adapter, engine } = s;
  const observe = (volume: number) => {
    clock.advanceBy(1);
    expect(
      adapter.acceptStateChangedEvent({
        event_type: 'state_changed',
        data: {
          entity_id: 'media_player.room',
          new_state: {
            entity_id: 'media_player.room',
            state: 'playing',
            attributes: { volume_level: volume, media_title: 'Track' },
            last_updated: new Date(clock.now()).toISOString(),
            last_changed: '2026-10-04T09:00:00Z',
          },
        },
      }),
    ).toBe(true);
  };
  const request = (volume: number) =>
    engine.requestMusic(ROOM, { property: 'volume', value: volume }, user);
  const status = (id: string) =>
    engine.state.music.commands.find((c) => c.id === id)?.status;
  observe(0.3);
  return { ...s, transport, observe, request, status };
}

it.each([
  [0.11, false],
  [0.14, false],
  [0.11, true],
  [0.14, true],
] as const)(
  'Auto returns manual %s to the configured curve through HA (feedback before acceptance: %s)',
  async (volume, feedbackFirst) => {
    const { engine, transport, observe, request, policy, presence } = setup();
    let accept = () => {};
    await presence('occupied');
    await engine.handleBilresaPress('2', 'multi_press_1');
    await request(volume);
    observe(volume);
    transport.mockClear();
    if (feedbackFirst)
      transport.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            accept = () => resolve(new Response(null, { status: 200 }));
          }),
      );

    engine.setMusicVolumeAuthority({ target: ROOM, mode: 'auto' }, user);
    await flush();
    expect(policy()).toMatchObject({
      mode: 'auto',
      policyEnabled: true,
      policyActive: true,
      configuredBaseline: 0.3,
      manualReference: null,
      effectiveTarget: 0.3,
    });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, options] = transport.mock.calls[0]!;
    expect(String(url)).toContain('/services/media_player/volume_set');
    expect(JSON.parse(String(options?.body))).toEqual({
      entity_id: 'media_player.room',
      volume_level: 0.3,
    });
    observe(0.3);
    accept();
    await flush();
    expect(engine.state.music.commands.at(-1)).toMatchObject({
      requested: { property: 'volume', value: 0.3 },
      status: 'confirmed',
    });
    expect(policy()?.mode).toBe('auto');
  },
);

it('attributes a delayed superseded HA volume step without discarding or confirming the newer target', async () => {
  const { clock, engine, observe, request, policy, status } = setup();
  const older = await request(0.35);
  clock.advanceBy(100);
  const newer = await request(0.4);
  observe(0.35);
  expect(engine.getMusicState(ROOM).observed.volume).toBe(0.35);
  expect(engine.getMusicState(ROOM).requested.volume).toBe(0.4);
  expect(status(older.id)).toBe('superseded');
  expect(status(newer.id)).toBe('pending');
  expect(policy()).toMatchObject({
    mode: 'manual',
    baseline: 0.3,
    manualReference: 0.4,
    effectiveTarget: 0.4,
  });
  observe(0.4);
  expect(status(newer.id)).toBe('confirmed');
  expect(engine.getMusicState(ROOM).requested.volume).toBeUndefined();
  // The old step's attribution was consumed. A later physical change to that
  // same level must update the manual reference normally.
  observe(0.35);
  expect(policy()).toMatchObject({
    mode: 'manual',
    baseline: 0.3,
    manualReference: 0.35,
    effectiveTarget: 0.35,
  });
});

it.each([
  'different value',
  'expired old step',
  'already confirmed',
  'failed old step',
] as const)('retains external volume changes for %s', async (scenario) => {
  const { clock, engine, transport, observe, request, policy } = setup();
  if (scenario === 'failed old step') {
    transport.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(request(0.35)).rejects.toThrow('Music command failed');
  } else {
    await request(0.35);
  }
  if (scenario === 'expired old step') clock.advanceBy(1_000);
  if (scenario === 'already confirmed') observe(0.35);
  await request(0.4);
  if (scenario === 'already confirmed') observe(0.4);
  const external = scenario === 'different value' ? 0.55 : 0.35;
  observe(external);
  expect(engine.getMusicState(ROOM).requested.volume).toBeUndefined();
  expect(policy()).toMatchObject({
    mode: 'manual',
    baseline: 0.3,
    manualReference: external,
    effectiveTarget: external,
  });
});
