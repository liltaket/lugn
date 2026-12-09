import { afterEach, expect, it } from 'vitest';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import { LugnDisplayServer } from '../src/runtime/display-server.js';
import { freePort } from './support/net.js';
import {
  cameraJpeg as jpeg,
  cameraStack,
  signIn,
  startHttpServer,
} from './support/photo-camera.js';

const hubToken = 'a'.repeat(32);
const deskToken = 'b'.repeat(32);
const EVIL = 'http://evil.test';
const json = { 'content-type': 'application/json' };
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const status = async (url: string, init?: RequestInit) =>
  (await fetch(url, init)).status;

async function setup() {
  const stack = await cameraStack(cleanups, {
    cameras: [{ id: 'entry', name: 'Entré', entityId: 'camera.private_entry' }],
    triggers: [],
  });
  const { service, media, clock } = stack;
  const { engine, base: origin } = await startHttpServer(
    cleanups,
    {
      bearerToken: 'private-ui-token',
      cameraService: service,
      cameraMedia: media,
    },
    clock,
  );
  const displayPort = await freePort();
  const display = new LugnDisplayServer({
    host: '127.0.0.1',
    port: displayPort,
    hubs: [
      { id: 'bed', role: 'bed', token: hubToken, castHost: '127.0.0.1' },
      { id: 'desk', role: 'desk', token: deskToken, castHost: '127.0.0.1' },
    ],
    capabilities: new CapabilityRegistry(engine),
    scenes: [...engine.scenes.values()],
    stateProvider: () => engine.state,
    cameraService: service,
    cameraMedia: media,
  });
  await display.start();
  cleanups.push(() => display.stop());
  const displayOrigin = `http://127.0.0.1:${displayPort}`;
  const { cookie, csrf } = await signIn(origin, 'private-ui-token');
  const hubBase = displayOrigin + `/k/${hubToken}`;
  /** A camera action from a Hub page, from `from` (the display by default). */
  const hubAction = (body: unknown, from = displayOrigin) =>
    fetch(hubBase + '/display-api/camera', {
      method: 'POST',
      headers: { Origin: from, ...json },
      body: JSON.stringify(body),
    });
  /** A Hub image path answers only its own Hub, from the display's own origin. */
  const expectBoundToHub = async (path: string) => {
    for (const token of ['c'.repeat(32), deskToken])
      expect(await status(displayOrigin + path.replace(hubToken, token))).toBe(
        404,
      );
    for (const headers of [
      { Origin: EVIL },
      { 'sec-fetch-site': 'cross-site' },
    ])
      expect(await status(displayOrigin + path, { headers })).toBe(403);
  };
  return {
    ...stack,
    origin,
    displayOrigin,
    cookie,
    headers: { Origin: origin, Cookie: cookie, 'X-Lugn-CSRF': csrf, ...json },
    hubAction,
    expectBoundToHub,
  };
}

it('requires a UI session, same origin and CSRF for camera actions/settings', async () => {
  const s = await setup();
  const action = s.origin + '/ui/api/cameras/action';
  const body = JSON.stringify({ action: 'show', cameraId: 'entry' });
  const post = (headers: Record<string, string>, payload = body) =>
    fetch(action, { method: 'POST', headers, body: payload });
  expect((await post({ Origin: s.origin, ...json })).status).toBe(401);
  const noCsrf = { ...s.headers, 'X-Lugn-CSRF': '' };
  expect((await post(noCsrf)).status).toBe(403);
  expect((await post({ ...s.headers, Origin: EVIL })).status).toBe(403);
  expect(
    await status(s.origin + '/ui/api/cameras/settings', {
      method: 'PUT',
      headers: noCsrf,
      body: '{}',
    }),
  ).toBe(403);
  expect(s.service.snapshot('web').active).toBeNull();
  const shown = await post(s.headers);
  expect(shown.status).toBe(200);
  expect(JSON.stringify(await shown.json())).not.toMatch(
    /private-ha-token|camera\.private_entry|ha\.test/,
  );
  expect(s.service.snapshot('web').active?.cameraId).toBe('entry');
  expect(s.service.snapshot('bed').active).toBeNull();
  const invalid = await post(
    s.headers,
    JSON.stringify({ action: 'show', cameraId: 'entry', url: EVIL }),
  );
  expect(invalid.status).toBe(400);
  const before = s.store.snapshot();
  const updated = await fetch(s.origin + '/ui/api/cameras/settings', {
    method: 'PUT',
    headers: s.headers,
    body: JSON.stringify({
      generation: before.generation,
      settings: { ...before.settings, enabled: false },
    }),
  });
  expect(updated.status).toBe(200);
  expect(s.service.snapshot('web').active).toBeNull();
  expect(s.upstream).not.toHaveBeenCalled();
});

it('protects UI images, applies privacy headers, and revokes old image paths on dismissal', async () => {
  const s = await setup();
  s.service.show('web', 'entry');
  const path = s.media.snapshot('web', '/ui/api/cameras/').active!.imageUrl!;
  const image = s.origin + path;
  expect(await status(image)).toBe(401);
  for (const extra of [{ Origin: EVIL }, { 'sec-fetch-site': 'cross-site' }])
    expect(
      await status(image, { headers: { Cookie: s.cookie, ...extra } }),
    ).toBe(403);
  const good = await fetch(image, { headers: { Cookie: s.cookie } });
  expect(good.status).toBe(200);
  expect(good.headers.get('cache-control')).toContain('no-store');
  expect(good.headers.get('cross-origin-resource-policy')).toBe('same-origin');
  expect(good.headers.get('x-content-type-options')).toBe('nosniff');
  expect(new Uint8Array(await good.arrayBuffer())).toEqual(jpeg);
  s.service.dismiss('web');
  expect(await status(image, { headers: { Cookie: s.cookie } })).toBe(404);
  expect(s.upstream).toHaveBeenCalledTimes(1);
});

it('binds Hub image capabilities to its credential and role, with origin checks on image/actions', async () => {
  const s = await setup();
  const show = { action: 'show', cameraId: 'entry' };
  expect((await s.hubAction(show, EVIL)).status).toBe(403);
  const shown = await s.hubAction(show);
  expect(shown.status).toBe(200);
  const { cameraDashboard } = (await shown.json()) as {
    cameraDashboard: { active: { imageUrl: string } };
  };
  const path = cameraDashboard.active.imageUrl;
  await s.expectBoundToHub(path);
  const good = await fetch(s.displayOrigin + path);
  expect(good.status).toBe(200);
  expect(new Uint8Array(await good.arrayBuffer())).toEqual(jpeg);
  expect((await s.hubAction({ action: 'hide' })).status).toBe(200);
  expect(await status(s.displayOrigin + path)).toBe(404);
});

it('opens a Hub camera grid under a lease: images only while it is open, bound to the Hub', async () => {
  const s = await setup();
  // Nothing is readable before a grid is opened.
  const early = `/k/${hubToken}/display-api/camera-grid/entry/image`;
  expect(await status(s.displayOrigin + early)).toBe(404);
  // Actions keep the origin check.
  expect((await s.hubAction({ action: 'grid' }, EVIL)).status).toBe(403);
  const opened = await s.hubAction({ action: 'grid' });
  expect(opened.status).toBe(200);
  const { cameraGrid } = (await opened.json()) as {
    cameraGrid: { cameras: { id: string; name: string; imageUrl: string }[] };
  };
  expect(cameraGrid.cameras).toEqual([
    { id: 'entry', name: 'Entré', imageUrl: early },
  ]);
  const path = cameraGrid.cameras[0]!.imageUrl;
  // Bound to this Hub's credential and role; checked for origin.
  await s.expectBoundToHub(path);
  const good = await fetch(s.displayOrigin + path);
  expect(good.status).toBe(200);
  expect(good.headers.get('cache-control')).toBe('private, no-store');
  expect(good.headers.get('content-security-policy')).toBe(
    "default-src 'none'; sandbox",
  );
  expect(new Uint8Array(await good.arrayBuffer())).toEqual(jpeg);
  // An unknown camera is not found; the other Hub still has no grid.
  expect(await status(s.displayOrigin + path.replace('entry', 'other'))).toBe(
    404,
  );
  const deskPath = `/k/${deskToken}/display-api/camera-grid/entry/image`;
  expect(await status(s.displayOrigin + deskPath)).toBe(404);
  // Closing ends it.
  expect((await s.hubAction({ action: 'grid-close' })).status).toBe(200);
  expect(await status(s.displayOrigin + path)).toBe(404);
});

it('refuses a Hub camera grid while previews are off', async () => {
  const s = await setup();
  await s.service.updateSettings(
    { ...s.store.snapshot().settings, enabled: false },
    s.store.snapshot().generation,
  );
  expect((await s.hubAction({ action: 'grid' })).status).toBe(409);
});
