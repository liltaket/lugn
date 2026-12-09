import { createServer } from 'node:net';
import { expect, it, vi } from 'vitest';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import type { ExperienceApi } from '../src/application/experience-api.js';
import { FakeClock } from '../src/core/clock.js';
import { LugnDisplayServer } from '../src/runtime/display-server.js';

it('routes Duo’s answers from a Hub and shows him only on his Hubs', async () => {
  const finder = createServer();
  await new Promise<void>((resolve) => finder.listen(0, '127.0.0.1', resolve));
  const address = finder.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const port = address.port;
  await new Promise<void>((resolve) => finder.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const engine = new LugnEngine(new FakeClock());
  const request = vi.fn<ExperienceApi['request']>(async () => ({
    duolingo: { status: 'done' },
  }));
  const server = new LugnDisplayServer({
    host: '127.0.0.1',
    port,
    hubs: [
      { id: 'bed', role: 'bed', token: 'b'.repeat(32), castHost: '127.0.0.1' },
      {
        id: 'desk',
        role: 'desk',
        token: 'd'.repeat(32),
        castHost: '127.0.0.1',
      },
    ],
    capabilities: new CapabilityRegistry(engine),
    scenes: [...engine.scenes.values()],
    stateProvider: () => engine.state,
    stateStream: engine.stream,
    duolingoHubs: ['bed'],
    experience: {
      snapshot: () => ({ routines: { ok: true }, duolingo: { version: 1 } }),
      subscribe: () => () => undefined,
      request,
    },
  });
  try {
    await server.start();
    const base = `${origin}${server.pathForHub('bed')}`;
    const state = async (hub: string) =>
      (await (
        await fetch(`${origin}${server.pathForHub(hub)}display-api/state`)
      ).json()) as { routines?: unknown; duolingo?: unknown };
    expect((await state('bed')).duolingo).toEqual({ version: 1 });
    // The desk Hub gets the rest of the experience, but no Duo.
    const desk = await state('desk');
    expect(desk.routines).toEqual({ ok: true });
    expect(desk.duolingo).toBeUndefined();

    const body = { action: 'check' };
    expect(
      (
        await fetch(`${base}display-api/duolingo`, {
          method: 'POST',
          headers: {
            Origin: 'https://foreign.invalid',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(403);
    expect(request).not.toHaveBeenCalled();
    const response = await fetch(`${base}display-api/duolingo`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    expect(request).toHaveBeenCalledExactlyOnceWith('duolingo/action', body, {
      actor: { type: 'user', id: 'nest-dashboard:bed' },
      source: 'lugn.cast_dashboard.bed',
    });
  } finally {
    await server.stop();
    engine.dispose();
  }
});
