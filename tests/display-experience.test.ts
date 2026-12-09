import { createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import {
  ExperienceRequestError,
  type ExperienceApi,
} from '../src/application/experience-api.js';
import { FakeClock } from '../src/core/clock.js';
import { LugnDisplayServer } from '../src/runtime/display-server.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('Hub experience authorization and delivery', () => {
  async function fixture() {
    const finder = createServer();
    await new Promise<void>((resolve) =>
      finder.listen(0, '127.0.0.1', resolve),
    );
    const address = finder.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    const port = address.port;
    await new Promise<void>((resolve) => finder.close(() => resolve()));
    const engine = new LugnEngine(new FakeClock());
    cleanups.push(() => engine.dispose());
    let notify: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const snapshot = {
      routines: { generation: 'first', definitions: [], runs: [], next: [] },
    };
    const request = vi.fn<ExperienceApi['request']>(async () => ({
      accepted: true,
    }));
    const onHubScene = vi.fn();
    const server = new LugnDisplayServer({
      onHubScene,
      host: '127.0.0.1',
      port,
      hubs: [
        {
          id: 'bed',
          role: 'bed',
          token: 'b'.repeat(32),
          castHost: '127.0.0.1',
        },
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
      experience: {
        snapshot: () => snapshot,
        request,
        subscribe: (listener) => {
          notify = listener;
          return unsubscribe;
        },
      },
    });
    await server.start();
    cleanups.push(() => server.stop());
    const origin = `http://127.0.0.1:${port}`;
    return {
      origin,
      server,
      onHubScene,
      sceneId: [...engine.scenes.keys()][0]!,
      request,
      snapshot,
      unsubscribe,
      notify: () => notify?.(),
    };
  }

  it('uses only the authenticated Hub role for both action types and rejects untrusted origins', async () => {
    const f = await fixture();
    for (const role of ['bed', 'desk']) {
      for (const [path, route] of [
        ['routine', 'routines/action'],
        ['suggestion', 'intelligence/suggestion'],
      ]) {
        const url = `${f.origin}${f.server.pathForHub(role)}display-api/${path}`;
        const body = {
          id: 'test',
          action: path === 'routine' ? 'cancel' : 'dismiss',
        };
        const invalid = await fetch(url, {
          method: 'POST',
          headers: {
            Origin: 'https://untrusted.invalid',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        expect(invalid.status).toBe(403);
        const valid = await fetch(url, {
          method: 'POST',
          headers: { Origin: f.origin, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(valid.status).toBe(200);
        expect(f.request).toHaveBeenLastCalledWith(route, body, {
          actor: { type: 'user', id: `nest-dashboard:${role}` },
          source: `lugn.cast_dashboard.${role}`,
        });
      }
    }
    expect(f.request).toHaveBeenCalledTimes(4);
    f.request.mockRejectedValueOnce(
      new ExperienceRequestError(409, 'routine_disabled'),
    );
    const disabled = await fetch(
      `${f.origin}${f.server.pathForHub('bed')}display-api/routine`,
      {
        method: 'POST',
        headers: { Origin: f.origin, 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toEqual({ error: 'routine_disabled' });
  });

  it('reports an accepted scene with the authenticated Hub’s role only', async () => {
    const f = await fixture();
    const known = f.sceneId;
    const choose = (role: 'bed' | 'desk', sceneId: string) =>
      fetch(`${f.origin}${f.server.pathForHub(role)}display-api/scene`, {
        method: 'POST',
        headers: { Origin: f.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sceneId }),
      });
    expect((await choose('bed', 'scene.unknown')).status).toBe(400);
    expect(f.onHubScene).not.toHaveBeenCalled();
    expect((await choose('bed', known)).status).toBe(200);
    expect((await choose('desk', known)).status).toBe(200);
    expect(f.onHubScene.mock.calls).toEqual([
      ['bed', known],
      ['desk', known],
    ]);
  });

  it('streams routine-only state changes and removes its listener on disconnect', async () => {
    const f = await fixture();
    const stream = await fetch(
      `${f.origin}${f.server.pathForHub('bed')}display-api/events`,
    );
    const reader = stream.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      '"generation":"first"',
    );
    f.snapshot.routines.generation = 'second';
    f.notify();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      '"generation":"second"',
    );
    await reader.cancel();
    await vi.waitFor(() => expect(f.unsubscribe).toHaveBeenCalledOnce());
  });

  it('pushes a dial view to every open Hub stream as a named event', async () => {
    const f = await fixture();
    const open = async (hub: 'bed' | 'desk') => {
      const stream = await fetch(
        `${f.origin}${f.server.pathForHub(hub)}display-api/events`,
      );
      const reader = stream.body!.getReader();
      // The first chunk is the snapshot.
      await reader.read();
      return reader;
    };
    const bed = await open('bed');
    const desk = await open('desk');
    const before = Date.now();
    const written = new Promise((resolve) =>
      f.server.showDial(
        { kind: 'brightness', percent: 62, lights: 7 },
        resolve,
      ),
    );
    // Both streams hand it to their sockets, then it is reported once.
    await expect(written).resolves.toEqual({ streams: 2, held: 0 });
    for (const reader of [bed, desk]) {
      const chunk = new TextDecoder().decode((await reader.read()).value);
      const match = /^event: dial\ndata: (.*)\n\n$/.exec(chunk);
      expect(match).not.toBeNull();
      const view = JSON.parse(match![1]!) as Record<string, unknown>;
      expect(view).toMatchObject({
        kind: 'brightness',
        percent: 62,
        lights: 7,
      });
      expect(view['at']).toBeGreaterThanOrEqual(before);
      await reader.cancel();
    }
    // Closed streams are forgotten; showing on none is harmless.
    await vi.waitFor(() => expect(f.unsubscribe).toHaveBeenCalledTimes(2));
    const none = vi.fn();
    f.server.showDial({ kind: 'toast', title: 'Dynamisk', detail: null }, none);
    expect(none).toHaveBeenCalledWith({ streams: 0, held: 0 });
  });

  it('prefers the dedicated uncompressed /dial-events stream over /events and falls back on close', async () => {
    const f = await fixture();
    const eventsResp = await fetch(
      `${f.origin}${f.server.pathForHub('bed')}display-api/events`,
      { headers: { 'accept-encoding': 'gzip' } },
    );
    const eventsReader = eventsResp.body!.getReader();
    await eventsReader.read();

    const dialResp = await fetch(
      `${f.origin}${f.server.pathForHub('bed')}display-api/dial-events`,
      { headers: { 'accept-encoding': 'gzip, deflate' } },
    );
    expect(dialResp.status).toBe(200);
    // Dedicated dial stream stays uncompressed so writes never touch zlib.
    expect(dialResp.headers.get('content-encoding')).toBeNull();
    const dialReader = dialResp.body!.getReader();
    expect(new TextDecoder().decode((await dialReader.read()).value)).toBe(
      ': ready\n\n',
    );

    const written = new Promise((resolve) =>
      f.server.showDial(
        { kind: 'brightness', percent: 55, lights: 6 },
        resolve,
      ),
    );
    // Sent only to the dedicated dial stream, not duplicated on /events.
    await expect(written).resolves.toEqual({ streams: 1, held: 0 });
    const chunk = new TextDecoder().decode((await dialReader.read()).value);
    const match = /^event: dial\ndata: (.*)\n\n$/.exec(chunk);
    expect(match).not.toBeNull();
    const firstView = JSON.parse(match![1]!) as Record<string, unknown>;
    expect(firstView).toMatchObject({
      kind: 'brightness',
      percent: 55,
      lights: 6,
    });
    expect(typeof firstView['seq']).toBe('number');
    expect(typeof firstView['sid']).toBe('string');

    // Enforces the per-Hub connection limit (2) and rejects query params/origins.
    const secondDial = await fetch(
      `${f.origin}${f.server.pathForHub('bed')}display-api/dial-events`,
    );
    expect(secondDial.status).toBe(200);
    const thirdDial = await fetch(
      `${f.origin}${f.server.pathForHub('bed')}display-api/dial-events`,
    );
    expect(thirdDial.status).toBe(503);
    const badOrigin = await fetch(
      `${f.origin}${f.server.pathForHub('bed')}display-api/dial-events`,
      { headers: { Origin: 'http://untrusted.test' } },
    );
    expect(badOrigin.status).toBe(403);

    // Closing the dedicated dial streams restores fallback delivery on /events.
    await dialReader.cancel();
    await secondDial.body!.cancel();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const fallbackWritten = new Promise((resolve) =>
      f.server.showDial(
        { kind: 'brightness', percent: 60, lights: 6 },
        resolve,
      ),
    );
    await expect(fallbackWritten).resolves.toEqual({ streams: 1, held: 0 });
    const fallbackChunk = new TextDecoder().decode(
      (await eventsReader.read()).value,
    );
    expect(fallbackChunk).toContain('event: dial');
    expect(fallbackChunk).toContain('"percent":60');
    await eventsReader.cancel();
  });

  it('coalesces state snapshots during an active dial burst and flushes the latest once quiet', async () => {
    const f = await fixture();
    const eventsResp = await fetch(
      `${f.origin}${f.server.pathForHub('bed')}display-api/events`,
    );
    const reader = eventsResp.body!.getReader();
    // Initial snapshot.
    await reader.read();
    // Signal active dial burst (no dial stream open -> fallback gets dial event).
    f.server.showDial({ kind: 'brightness', percent: 50, lights: 6 });
    const dialChunk = new TextDecoder().decode((await reader.read()).value);
    expect(dialChunk).toContain('event: dial');

    // Rapid burst of intermediate state updates while dial is active.
    for (let i = 1; i <= 5; i += 1) {
      f.snapshot.routines.generation = `step-${i}`;
      f.notify();
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    // Wait for the quiet window (250 ms) to flush the latest snapshot once.
    const flushed = new TextDecoder().decode((await reader.read()).value);
    expect(flushed).toContain('"generation":"step-5"');
    expect(flushed).not.toContain('"generation":"step-1"');
    await reader.cancel();
  });
});
