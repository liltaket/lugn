import { createServer } from 'node:net';
import { expect, it, vi } from 'vitest';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import type { ExperienceApi } from '../src/application/experience-api.js';
import { FakeClock } from '../src/core/clock.js';
import { duolingoHubRule, DuolingoConfigSchema } from '../src/core/duolingo.js';
import type { DuolingoFact } from '../src/core/hub-rules.js';
import { LugnDisplayServer } from '../src/runtime/display-server.js';

it('routes Duo’s answers from a Hub and shows Duo while a reminder is on', async () => {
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
  let fact: DuolingoFact = 'pending';
  const config = DuolingoConfigSchema.parse({
    source: { type: 'duolingo', username: 'someone' },
  });
  const server = new LugnDisplayServer({
    host: '127.0.0.1',
    port,
    hubs: [
      { id: 'bed', role: 'bed', token: 'b'.repeat(32), castHost: '127.0.0.1' },
    ],
    capabilities: new CapabilityRegistry(engine),
    scenes: [...engine.scenes.values()],
    stateProvider: () => engine.state,
    stateStream: engine.stream,
    hubRules: [duolingoHubRule(config)],
    duolingoFact: () => fact,
    experience: {
      snapshot: () => ({ duolingo: { version: 1 } }),
      subscribe: () => () => undefined,
      request,
    },
  });
  try {
    await server.start();
    const base = `${origin}${server.pathForHub('bed')}`;
    const state = async () =>
      (await (await fetch(`${base}display-api/state`)).json()) as {
        hubPolicy?: { scene: { kind: string } | null };
        duolingo?: unknown;
      };
    const quiet = await state();
    expect(quiet.duolingo).toEqual({ version: 1 });
    expect(quiet.hubPolicy?.scene).toBeNull();
    fact = 'nudge';
    expect((await state()).hubPolicy?.scene).toMatchObject({ kind: 'duo' });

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
