import { describe, expect, it, vi } from 'vitest';
import { LugnEngine } from '../src/application/lugn-engine.js';
import {
  ExperienceRequestError,
  type ExperienceApi,
} from '../src/application/experience-api.js';
import { FakeClock } from '../src/core/clock.js';
import { startDisplayServer } from './support/hub-server.js';

describe('Hub experience authorization and delivery', () => {
  async function fixture() {
    const engine = new LugnEngine(new FakeClock());
    let notify: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const snapshot = {
      routines: { generation: 'first', definitions: [], runs: [], next: [] },
    };
    const request = vi.fn<ExperienceApi['request']>(async () => ({
      accepted: true,
    }));
    const onHubScene = vi.fn();
    const { server, origin } = await startDisplayServer(engine, {
      onHubScene,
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
  it('routes bedtime only with an authenticated Hub token and matching origin', async () => {
    const f = await fixture();
    const route = `${f.origin}${f.server.pathForHub('bed')}display-api/bedtime`;
    const body = {
      action: 'start',
      wakeTime: '07:30',
      mode: 'auto',
      music: false,
      expectedGeneration: 'generation',
      requestId: 'request',
    };
    expect(
      (
        await fetch(route, {
          method: 'POST',
          headers: {
            Origin: 'https://foreign.invalid',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(403);
    expect(f.request).not.toHaveBeenCalled();
    expect(
      (
        await fetch(`${f.origin}/k/${'x'.repeat(32)}/display-api/bedtime`, {
          method: 'POST',
          headers: { Origin: f.origin, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(404);
    expect(f.request).not.toHaveBeenCalled();
    const response = await fetch(route, {
      method: 'POST',
      headers: { Origin: f.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    expect(f.request).toHaveBeenCalledExactlyOnceWith(
      'routines/bedtime',
      body,
      {
        actor: { type: 'user', id: 'nest-dashboard:bed' },
        source: 'lugn.cast_dashboard.bed',
      },
    );
  });
});
