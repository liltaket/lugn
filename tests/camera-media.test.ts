import { afterEach, expect, it } from 'vitest';
import type { CameraDashboardConfig } from '../src/core/cameras.js';
import { CameraMediaProvider } from '../src/runtime/camera-media.js';
import { deferred } from './support/async.js';
import {
  cameraImage as image,
  cameraJpeg as jpeg,
  cameraStack,
  type CameraSettingsOverride,
} from './support/photo-camera.js';

const cameras = (...names: Array<[string, string]>) =>
  names.map(([id, name]) => ({ id, name, entityId: `camera.private_${id}` }));
const config: CameraDashboardConfig = {
  cameras: cameras(['entry', 'Entré'], ['front', 'Framsida']),
  triggers: [],
};
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
/** The stack with the bed screen showing the entrance. */
async function setup(upstream?: typeof fetch) {
  const s = await cameraStack(cleanups, config, upstream ? { upstream } : {});
  const view = s.service.show('bed', 'entry').active!;
  return { ...s, view, read: () => s.media.read('bed', view.id, 'entry') };
}
/** An upstream whose answers the test releases one by one. */
function held() {
  const answers: Array<(response: Response) => void> = [];
  const upstream = () => {
    const answer = deferred<Response>();
    answers.push(answer.resolve);
    return answer.promise;
  };
  return { upstream, finish: () => answers.shift()!(image()) };
}
it('requests only the configured HA endpoint and exposes no private metadata', async () => {
  const s = await setup();
  const result = await s.read();
  expect(result.body).toEqual(jpeg);
  expect(s.upstream.mock.calls[0]?.[0]).toBe(
    'http://ha.test/api/camera_proxy/camera.private_entry?width=640&height=360',
  );
  expect(s.upstream.mock.calls[0]?.[1]).toMatchObject({
    method: 'GET',
    redirect: 'manual',
    headers: { Authorization: 'Bearer private-ha-token', Accept: 'image/jpeg' },
  });
  const snapshot = s.media.snapshot('bed', '/protected/cameras/');
  expect(snapshot.active?.imageUrl).toBe(
    `/protected/cameras/${s.view.id}/entry/image`,
  );
  expect(JSON.stringify(snapshot)).not.toMatch(
    /private_entry|private-ha-token|ha\.test/,
  );
  await expect(
    s.media.read('bed', s.view.id, 'http://evil.test'),
  ).rejects.toMatchObject({ status: 404 });
  expect(s.upstream).toHaveBeenCalledTimes(1);
});
it.each([
  'http://bad.test/',
  '//bad.test/',
  '/safe/?url=',
  '/safe/../',
  '/safe/#',
  '/safe/%2f/',
])('rejects unsafe public prefix %s', async (prefix) => {
  const s = await setup();
  expect(() => s.media.snapshot('bed', prefix)).toThrow('Invalid camera route');
});
it.each([
  'file:///tmp/x',
  'http://user:password@ha.test',
  'http://ha.test?secret=x',
  'http://ha.test#secret',
])('rejects unsafe HA base %s', async (base) => {
  const s = await setup();
  expect(
    () =>
      new CameraMediaProvider(
        s.service,
        config,
        base,
        'token',
        s.upstream,
        s.clock,
      ),
  ).toThrow();
});
it('deduplicates concurrent reads, briefly caches, and returns independent byte copies', async () => {
  const { upstream, finish } = held();
  const s = await setup(upstream);
  const first = s.read();
  const second = s.read();
  expect(s.upstream).toHaveBeenCalledTimes(1);
  finish();
  const [a, b] = await Promise.all([first, second]);
  a.body[0] = 0;
  expect(b.body[0]).toBe(255);
  expect((await s.read()).body[0]).toBe(255);
  expect(s.upstream).toHaveBeenCalledTimes(1);
  s.clock.advanceBy(750);
  const next = s.read();
  expect(s.upstream).toHaveBeenCalledTimes(2);
  finish();
  await next;
});
it.each([
  [
    'redirect',
    () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://evil.test/private' },
      }),
  ],
  [
    'wrong MIME',
    () => new Response(jpeg, { headers: { 'content-type': 'image/svg+xml' } }),
  ],
  [
    'invalid JPEG',
    () =>
      new Response('<script>bad</script>', {
        headers: { 'content-type': 'image/jpeg' },
      }),
  ],
  [
    'oversize declared',
    () =>
      new Response(jpeg, {
        headers: { 'content-type': 'image/jpeg', 'content-length': '1048577' },
      }),
  ],
  [
    'invalid length',
    () =>
      new Response(jpeg, {
        headers: { 'content-type': 'image/jpeg', 'content-length': '-1' },
      }),
  ],
  [
    'oversize streamed',
    () =>
      new Response(new Uint8Array(1048577), {
        headers: { 'content-type': 'image/jpeg' },
      }),
  ],
  [
    'upstream error',
    () => new Response('private upstream failure', { status: 500 }),
  ],
] as const)(
  'rejects %s, conceals upstream errors, and negatively caches',
  async (_name, response) => {
    const s = await setup(async () => response());
    await expect(s.read()).rejects.toMatchObject({
      status: 503,
      message: 'camera_image_unavailable',
    });
    await expect(s.read()).rejects.toMatchObject({ status: 503 });
    expect(s.upstream).toHaveBeenCalledTimes(1);
    s.clock.advanceBy(1000);
    await expect(s.read()).rejects.toMatchObject({ status: 503 });
    expect(s.upstream).toHaveBeenCalledTimes(2);
  },
);
it('bounds a transport that ignores AbortSignal to four seconds', async () => {
  const s = await setup(() => new Promise(() => {}));
  const read = s.read();
  const rejected = expect(read).rejects.toMatchObject({ status: 503 });
  s.clock.advanceBy(4000);
  await rejected;
  expect((s.upstream.mock.calls[0]?.[1]?.signal as AbortSignal).aborted).toBe(
    true,
  );
  expect(s.clock.pendingTimers()).toBe(1); // only the presentation expiry remains
});
it.each(['dismiss', 'expiry', 'disconnect', 'disabled', 'dispose'] as const)(
  'revokes an in-flight image on %s',
  async (reason) => {
    const { upstream, finish } = held();
    const s = await setup(upstream);
    const read = s.read();
    const rejected = expect(read).rejects.toMatchObject({ status: 503 });
    if (reason === 'dismiss') s.service.dismiss('bed');
    if (reason === 'expiry') s.clock.advanceBy(30_000);
    if (reason === 'disconnect') s.service.setConnected(false);
    if (reason === 'disabled')
      await s.service.updateSettings(
        { ...s.store.snapshot().settings, enabled: false },
        s.store.snapshot().generation,
      );
    if (reason === 'dispose') s.media.dispose();
    await rejected;
    finish();
    await expect(s.read()).rejects.toMatchObject({ status: 404 });
  },
);
it('requires the viewer-specific active view and rechecks it after a shared fetch', async () => {
  const { upstream, finish } = held();
  const s = await setup(upstream);
  const desk = s.service.show('desk', 'entry').active!;
  await expect(s.media.read('desk', s.view.id, 'entry')).rejects.toMatchObject(
    unavailable,
  );
  const bedRead = s.read();
  const rejected = expect(bedRead).rejects.toMatchObject({ status: 404 });
  const deskRead = s.media.read('desk', desk.id, 'entry');
  s.service.dismiss('bed'); // desk still owns the transport, so it must not be aborted
  expect((s.upstream.mock.calls[0]?.[1]?.signal as AbortSignal).aborted).toBe(
    false,
  );
  finish();
  await rejected;
  expect((await deskRead).body).toEqual(jpeg);
  expect(s.upstream).toHaveBeenCalledTimes(1);
});

// ── Camera grid: every allowed camera at once, under a lease ──
const gridConfig: CameraDashboardConfig = {
  cameras: cameras(
    ['entry', 'Entré'],
    ['front', 'Framsida'],
    ['north', 'Norr'],
    ['south', 'Syd'],
    ['back', 'Baksida'],
  ),
  triggers: [],
};
const gridSetup = (settings: CameraSettingsOverride = {}) =>
  cameraStack(cleanups, gridConfig, { settings });
const unavailable = { status: 404 };

it('opens a grid of every allowed camera and reads their frames at once', async () => {
  const s = await gridSetup();
  const lease = s.media.openGrid('bed', '/k/token/display-api/camera-grid/');
  expect(lease.cameras.map((c) => c.id)).toEqual([
    'entry',
    'front',
    'north',
    'south',
    'back',
  ]);
  expect(lease.cameras[2]).toEqual({
    id: 'north',
    name: 'Norr',
    imageUrl: '/k/token/display-api/camera-grid/north/image',
  });
  // No upstream address, entity or token reaches the screen.
  expect(JSON.stringify(lease)).not.toMatch(/private|ha\.test|token"/);
  const frames = await Promise.all(
    lease.cameras.map((camera) => s.media.readGrid('bed', camera.id)),
  );
  expect(frames.every((frame) => frame.body.length === jpeg.length)).toBe(true);
  expect(s.upstream).toHaveBeenCalledTimes(5);
});

it('refuses grid frames without a lease, after it lapses and for a disabled camera', async () => {
  const s = await gridSetup({
    cameras: {
      entry: true,
      front: true,
      north: false,
      south: true,
      back: true,
    },
  });
  await expect(s.media.readGrid('bed', 'entry')).rejects.toMatchObject(
    unavailable,
  );
  const lease = s.media.openGrid('bed', '/k/token/display-api/camera-grid/');
  // A camera switched off in settings is not offered and cannot be read.
  expect(lease.cameras.map((c) => c.id)).not.toContain('north');
  await expect(s.media.readGrid('bed', 'north')).rejects.toMatchObject(
    unavailable,
  );
  await expect(s.media.readGrid('bed', 'unknown')).rejects.toMatchObject(
    unavailable,
  );
  // Another screen has no lease of its own.
  await expect(s.media.readGrid('desk', 'entry')).rejects.toMatchObject(
    unavailable,
  );
  await s.media.readGrid('bed', 'entry');
  // The lease lapses by itself when it is not renewed, and renewing extends it.
  s.clock.advanceBy(40_000);
  s.media.openGrid('bed', '/k/token/display-api/camera-grid/');
  s.clock.advanceBy(40_000);
  await s.media.readGrid('bed', 'entry');
  s.clock.advanceBy(10_000);
  await expect(s.media.readGrid('bed', 'entry')).rejects.toMatchObject(
    unavailable,
  );
});

it('ends a grid when it is closed, settings change or Home Assistant disconnects', async () => {
  const s = await gridSetup();
  const open = () => s.media.openGrid('bed', '/k/t/display-api/camera-grid/');
  open();
  s.media.closeGrid('bed');
  await expect(s.media.readGrid('bed', 'entry')).rejects.toMatchObject(
    unavailable,
  );
  open();
  await s.service.updateSettings(
    { ...s.store.snapshot().settings, durationSeconds: 45 },
    s.store.snapshot().generation,
  );
  await expect(s.media.readGrid('bed', 'entry')).rejects.toMatchObject(
    unavailable,
  );
  open();
  s.service.setConnected(false);
  await expect(s.media.readGrid('bed', 'entry')).rejects.toMatchObject(
    unavailable,
  );
  expect(() => open()).toThrow('camera_unavailable_or_disabled');
});

it('refuses a grid while previews are off or the screen is not allowed', async () => {
  const off = await gridSetup({ enabled: false });
  expect(() =>
    off.media.openGrid('bed', '/k/t/display-api/camera-grid/'),
  ).toThrow('camera_unavailable_or_disabled');
  const desk = await gridSetup({ viewers: ['desk'] });
  expect(() =>
    desk.media.openGrid('bed', '/k/t/display-api/camera-grid/'),
  ).toThrow('camera_unavailable_or_disabled');
  expect(
    desk.media.openGrid('desk', '/k/t/display-api/camera-grid/').cameras,
  ).toHaveLength(5);
});

it('shares a frame between screens looking at the same camera', async () => {
  const s = await gridSetup();
  s.media.openGrid('bed', '/k/a/display-api/camera-grid/');
  s.media.openGrid('desk', '/k/b/display-api/camera-grid/');
  // Bed and desk both look at the entrance: one upstream fetch for both.
  await Promise.all([
    s.media.readGrid('bed', 'entry'),
    s.media.readGrid('desk', 'entry'),
  ]);
  expect(s.upstream).toHaveBeenCalledTimes(1);
  // A second look within the cache time is no new fetch either.
  await s.media.readGrid('desk', 'entry');
  expect(s.upstream).toHaveBeenCalledTimes(1);
  s.clock.advanceBy(1_000);
  await s.media.readGrid('desk', 'entry');
  expect(s.upstream).toHaveBeenCalledTimes(2);
});

it('limits a grid to six fetches at once and keeps it from crowding out a single view', async () => {
  const eight: CameraDashboardConfig = {
    cameras: Array.from({ length: 8 }, (_, i) => ({
      id: `cam${i + 1}`,
      name: `Kamera ${i + 1}`,
      entityId: `camera.private_${i + 1}`,
    })),
    triggers: [],
  };
  const releases: Array<() => void> = [];
  const { service, media, upstream } = await cameraStack(cleanups, eight, {
    upstream: () =>
      new Promise<Response>((resolve) => releases.push(() => resolve(image()))),
  });
  media.openGrid('bed', '/k/a/display-api/camera-grid/');
  const first = eight.cameras
    .slice(0, 6)
    .map((camera) => media.readGrid('bed', camera.id));
  await Promise.resolve();
  expect(upstream).toHaveBeenCalledTimes(6);
  // The seventh waits for a free fetch: busy, not queued.
  await expect(media.readGrid('bed', 'cam7')).rejects.toMatchObject({
    status: 503,
    code: 'camera_image_busy',
  });
  // A single view on another screen still gets its own fetch.
  const view = service.show('desk', 'cam7').active!;
  const single = media.read('desk', view.id, 'cam7');
  await Promise.resolve();
  expect(upstream).toHaveBeenCalledTimes(7);
  for (const release of releases.splice(0)) release();
  await Promise.all([...first, single]);
});
