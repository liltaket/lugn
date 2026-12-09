import { createContext, runInContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { PeopleError } from '../src/runtime/photo-intel/people.js';
import { runBrowserScript } from './support/browser-script.js';
import { signIn, startHttpServer } from './support/photo-camera.js';
import type {
  PhotoLibrary,
  PhotoPeopleApi,
} from '../src/runtime/photo-library.js';

const PHOTO = 'a'.repeat(24);
const FACE = `${PHOTO}.0`;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const REVIEW_PHOTO = {
  id: PHOTO,
  skipped: false,
  faces: [
    {
      id: FACE,
      photoId: PHOTO,
      x: 0.1,
      y: 0.1,
      w: 0.2,
      h: 0.2,
      state: 'open' as const,
      person: null,
      auto: false,
      moved: false,
    },
  ],
};

function fakeApi(calls: unknown[][]): PhotoPeopleApi {
  return {
    status: () => ({
      available: true,
      reason: null,
      brain: { intelAt: 1_763_900_000_000, analysed: 1, photos: 1, faces: 1 },
    }),
    summary: () => ({ people: 1, pending: 0 }),
    peopleView: () => ({
      people: [
        {
          id: 'p1',
          name: null,
          confirmed: false,
          hidden: false,
          faces: 1,
          photos: 1,
          samples: [
            { id: FACE, photoId: PHOTO, x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
          ],
        },
      ],
      unassigned: { count: 0, samples: [] },
      ignored: 0,
      skippedPhotos: [],
    }),
    rename: (...args) => {
      if (args[0] === 'p9')
        throw new PeopleError('not_found', 'No such person.');
      calls.push(['rename', ...args]);
    },
    confirm: (...args) => void calls.push(['confirm', ...args]),
    setHidden: (...args) => void calls.push(['hide', ...args]),
    moveFace: (...args) => void calls.push(['move', ...args]),
    merge: (...args) => void calls.push(['merge', ...args]),
    setFaceBox: (...args) => void calls.push(['box', ...args]),
    skipPhoto: (...args) => {
      if (args[0] === 'z'.repeat(24))
        throw new PeopleError('not_found', 'No such picture.');
      calls.push(['skip', ...args]);
    },
    review: () => ({ people: [], photos: [REVIEW_PHOTO] }),
    photoReview: (id) => {
      if (id !== PHOTO) throw new PeopleError('not_found', 'No such picture.');
      return { people: [], photo: REVIEW_PHOTO };
    },
    faceCrop: async (id) => (id === FACE ? JPEG : null),
    faceContext: () => ({ photoId: PHOTO }),
  };
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const ATTACKER = 'http://attacker.example';

describe('the photo people panel API', () => {
  async function start(withLibrary = true) {
    const calls: unknown[][] = [];
    const library = {
      peopleApi: () => fakeApi(calls),
      readMain: async (id: string) => (id === PHOTO ? JPEG : null),
    } as unknown as PhotoLibrary;
    const { base } = await startHttpServer(cleanups, {
      bearerToken: 'local-test-token',
      ...(withLibrary ? { photoLibrary: library } : {}),
    });
    const { cookie, csrf } = await signIn(base, 'local-test-token');
    const api = `${base}/ui/api/photo-people`;
    /** GET under the panel API, signed in unless `headers` say otherwise. */
    const get = (path: string, headers: Record<string, string> = {}) =>
      fetch(`${api}${path}`, { headers: { Cookie: cookie, ...headers } });
    const status = async (path: string, headers?: Record<string, string>) =>
      (await get(path, headers)).status;
    const post = (
      path: string,
      body: unknown,
      headers: Record<string, string> = {},
    ) =>
      fetch(`${api}${path}`, {
        method: 'POST',
        headers: {
          Origin: base,
          Cookie: cookie,
          'X-Lugn-CSRF': csrf,
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const posted = async (path: string, body: unknown) =>
      (await post(path, body)).status;
    return { base, api, cookie, calls, get, status, post, posted };
  }

  it('needs a signed-in session and tells the page when the frame is off', async () => {
    const { api, base } = await start();
    expect((await fetch(api)).status).toBe(401);
    expect((await fetch(`${base}/ui/photo-people.js`)).status).toBe(200);
    const off = await start(false);
    expect(await off.status('')).toBe(404);
    const overview = (await (
      await fetch(`${off.base}/ui/api/overview`, {
        headers: { Cookie: off.cookie },
      })
    ).json()) as { photoPeople?: unknown };
    expect(overview.photoPeople).toBeUndefined();
  });

  it('lists people, serves face crops and pictures, and announces itself in the overview', async () => {
    const { base, cookie, get, status } = await start();
    const list = (await (await get('')).json()) as {
      status: { brain: { photos: number } };
      people: Array<{ id: string }>;
    };
    expect(list.people[0]?.id).toBe('p1');
    expect(list.status.brain.photos).toBe(1);
    const crop = await get(`/faces/${FACE}.jpg`);
    expect(crop.status).toBe(200);
    expect(crop.headers.get('content-type')).toBe('image/jpeg');
    expect(crop.headers.get('cross-origin-resource-policy')).toBe(
      'same-origin',
    );
    expect(Array.from(new Uint8Array(await crop.arrayBuffer()))).toEqual(
      Array.from(JPEG),
    );
    // A crop is checked each time (its box can be moved); an unchanged one is not sent again.
    expect(crop.headers.get('cache-control')).toBe('private, no-cache');
    const etag = crop.headers.get('etag')!;
    expect(etag).toMatch(/^"[\w-]+"$/);
    expect(await status(`/faces/${FACE}.jpg`, { 'If-None-Match': etag })).toBe(
      304,
    );
    const picture = await get(`/photos/${PHOTO}.jpg`);
    expect(picture.status).toBe(200);
    expect(picture.headers.get('cache-control')).toBe('private, max-age=3600');
    for (const path of [
      `/faces/${'b'.repeat(24)}.0.jpg`,
      `/photos/${'c'.repeat(24)}.jpg`,
      '/photos/..%2F..%2Fetc.jpg',
    ])
      expect(await status(path)).toBe(404);
    const overview = (await (
      await fetch(`${base}/ui/api/overview`, { headers: { Cookie: cookie } })
    ).json()) as { photoPeople: { people: number } };
    expect(overview.photoPeople).toEqual({ people: 1, pending: 0 });
    // A page from another site cannot read faces.
    expect(await status('', { Origin: ATTACKER })).toBe(403);
  });

  it('hands a review the pictures waiting for somebody and any one picture, and answers each correction with its picture', async () => {
    const { api, get, status, post } = await start();
    const queue = (await (await get('/review')).json()) as {
      photos: Array<{ id: string }>;
    };
    expect(queue.photos.map((p) => p.id)).toEqual([PHOTO]);
    const one = await get(`/photos/${PHOTO}.json`);
    expect(one.status).toBe(200);
    expect(((await one.json()) as { photo: { id: string } }).photo.id).toBe(
      PHOTO,
    );
    expect(await status(`/photos/${'c'.repeat(24)}.json`)).toBe(404);
    // Not for another site, and not without signing in.
    expect((await fetch(`${api}/review`)).status).toBe(401);
    expect(await status('/review', { Origin: ATTACKER })).toBe(403);
    // A correction comes back with the picture it was made in.
    const moved = (await (
      await post(`/faces/${FACE}`, { none: true })
    ).json()) as { review: { photo: { id: string }; people: unknown[] } };
    expect(moved.review.photo.id).toBe(PHOTO);
    expect(moved.review.people).toEqual([]);
    const skipped = (await (
      await post(`/photos/${PHOTO}`, { skip: true })
    ).json()) as { review: { photo: { id: string } } };
    expect(skipped.review.photo.id).toBe(PHOTO);
    const named = (await (
      await post('/people/p1', { name: 'Anna' })
    ).json()) as { review?: unknown };
    expect(named.review).toBeUndefined();
  });

  it('makes each correction through the one door, with the same checks as the rest of the panel', async () => {
    const { calls, post, posted, api, base, cookie } = await start();
    const face = `/faces/${FACE}`;
    const photo = `/photos/${PHOTO}`;
    const accepted: Array<[string, unknown, unknown[]]> = [
      ['/people/p1', { name: 'Anna' }, ['rename', 'p1', 'Anna']],
      ['/people/p1', { confirm: true }, ['confirm', 'p1']],
      ['/people/p1', { hidden: true }, ['hide', 'p1', true]],
      ['/merge', { from: 'p2', into: 'p1' }, ['merge', 'p2', 'p1']],
      [face, { person: 'p1' }, ['move', FACE, { person: 'p1' }]],
      [face, { new: true }, ['move', FACE, 'new']],
      [face, { none: true }, ['move', FACE, 'none']],
      [face, { open: true }, ['move', FACE, 'open']],
      [face, { named: 'Anna' }, ['move', FACE, { named: 'Anna' }]],
      [
        face,
        { box: [0.2, 0.3, 0.1, 0.1] },
        ['box', FACE, [0.2, 0.3, 0.1, 0.1]],
      ],
      [face, { box: null }, ['box', FACE, null]],
      [photo, { skip: true }, ['skip', PHOTO, true]],
      [photo, { skip: false }, ['skip', PHOTO, false]],
    ];
    for (const [path, body] of accepted)
      expect(await posted(path, body)).toBe(200);
    expect(calls).toEqual(accepted.map(([, , call]) => call));
    // Unknown things and bad bodies are refused without touching anything.
    calls.length = 0;
    for (const [path, body, code] of [
      ['/people/p9', { name: 'X' }, 404],
      ['/people/p1', { name: 'x'.repeat(200) }, 400],
      ['/people/p1', { surprise: true }, 400],
      ['/merge', { from: 'p1', into: '../p2' }, 400],
      [face, { person: 'p1', none: true }, 400],
      ['/nothing', {}, 404],
      [face, { box: [0.1, 0.1, 0.2] }, 400],
      [face, { box: [0, 0, 'a', 1] }, 400],
      [face, { named: '' }, 400],
      [face, { open: true, none: true }, 400],
      [photo, { skip: 'yes' }, 400],
      [`/photos/${'z'.repeat(24)}`, { skip: true }, 404],
    ] as const)
      expect(await posted(path, body), path).toBe(code);
    expect(calls).toEqual([]);
    // CSRF, origin and content type.
    for (const headers of [{ 'X-Lugn-CSRF': 'wrong' }, { Origin: ATTACKER }])
      expect((await post('/people/p1', { name: 'A' }, headers)).status).toBe(
        403,
      );
    const form = await fetch(`${api}/people/p1`, {
      method: 'POST',
      headers: { Origin: base, Cookie: cookie, 'Content-Type': 'text/plain' },
      body: '{}',
    });
    expect([403, 415]).toContain(form.status);
    expect(calls).toEqual([]);
    const put = await fetch(`${api}/people/p1`, {
      method: 'PUT',
      headers: { Origin: base, Cookie: cookie },
    });
    expect(put.status).toBe(405);
  });
});

describe('the panel status chip', () => {
  type Status = {
    available: boolean;
    brain?: { intelAt: number | null; analysed: number; photos: number };
  } | null;
  function load(): (status: Status, now?: number) => [string, string] {
    const noop = () => undefined;
    const sandbox: Record<string, unknown> = {
      window: { addEventListener: noop, setTimeout: noop, clearTimeout: noop },
      document: { addEventListener: noop, getElementById: () => null },
      Intl,
      Date,
    };
    const context = createContext(sandbox);
    runBrowserScript(context, 'web/panel-kit.js');
    runBrowserScript(context, 'web/photo-people.js');
    runInContext('globalThis.statusText = statusText;', context);
    return sandbox['statusText'] as (s: Status, n?: number) => [string, string];
  }
  const statusText = load();
  const now = Date.UTC(2026, 10, 23, 12);

  it('says what Kuffe has done, that it is awaited, or that it has gone quiet', () => {
    expect(statusText(null)).toEqual(['Läser …', 'warn']);
    expect(statusText({ available: false })[0]).toBe('Bildanalysen är av');
    expect(
      statusText(
        { available: true, brain: { intelAt: null, analysed: 0, photos: 9 } },
        now,
      ),
    ).toEqual(['Väntar på Kuffe', 'warn']);
    expect(
      statusText(
        {
          available: true,
          brain: { intelAt: now - 60_000, analysed: 412, photos: 418 },
        },
        now,
      ),
    ).toEqual(['Kuffe: 412 av 418 bilder analyserade', 'warn']);
    expect(
      statusText(
        { available: true, brain: { intelAt: now, analysed: 1, photos: 1 } },
        now,
      ),
    ).toEqual(['Kuffe: 1 av 1 bild analyserad', 'ok']);
    const [quiet, tone] = statusText(
      {
        available: true,
        brain: { intelAt: now - 7 * 3_600_000, analysed: 1, photos: 1 },
      },
      now,
    );
    expect(quiet).toMatch(/^Kuffe har inte hörts av sedan \d/);
    expect(tone).toBe('warn');
  });
});
