import { type AddressInfo } from 'node:net';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type OutgoingHttpHeaders,
  type Server as HttpServer,
} from 'node:http';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';

const clerkBackend = vi.hoisted(() => ({
  verifyToken: vi.fn(
    async (
      sessionToken: string,
      options: {
        secretKey: string;
        authorizedParties: string[];
        headerType: string;
      },
    ) => {
      void options;
      if (sessionToken !== 'valid-clerk-test-session')
        throw new Error('invalid test session');
      return {
        sub: 'user_lugn_test',
        sid: 'session_lugn_test',
        exp: 4_102_444_800,
        sts: 'active',
      };
    },
  ),
}));

vi.mock('@clerk/backend', () => clerkBackend);

import { HomeAssistantButtonAdapter } from '../src/adapters/home-assistant-button.js';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import {
  ExperienceRequestError,
  experienceRoutes,
  type ExperienceApi,
} from '../src/application/experience-api.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import type { ArtworkProvider } from '../src/core/artwork.js';
import { FakeClock } from '../src/core/clock.js';
import {
  LugnHttpServer,
  type LugnHttpServerOptions,
} from '../src/runtime/http-server.js';
import { freePort } from './support/net.js';

const token = 'local-test-token';
const proxyOrigin = 'https://brunocam.local:8443';
const json = { 'Content-Type': 'application/json' };
let server: LugnHttpServer | undefined;
let proxy: HttpServer | undefined;
let engine: LugnEngine | undefined;

afterEach(async () => {
  await closeServer(proxy);
  proxy = undefined;
  await server?.stop();
  engine?.dispose();
  server = undefined;
  engine = undefined;
});

/**
 * Serves `engine` (by default one ceiling light on a simulated adapter)
 * on a free loopback port with bearer token `token`.
 */
async function serve(
  options: Partial<LugnHttpServerOptions> = {},
  clock = new FakeClock(),
) {
  const port = await freePort();
  const adapter = new SimulatedLightingAdapter(clock);
  engine =
    options.engine ??
    new LugnEngine(clock, {
      deviceIds: ['lighting.ceiling'],
      scenes: [],
      adapter,
    });
  server = new LugnHttpServer({
    host: '127.0.0.1',
    port,
    bearerToken: token,
    capabilities: new CapabilityRegistry(engine),
    integrations: () => ({ home_assistant: 'connected' }),
    ...options,
    engine,
  });
  await server.start();
  return { port, base: `http://127.0.0.1:${port}`, adapter, engine };
}

function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return fetch(url, {
    method: 'POST',
    headers: { ...headers, ...json },
    body: JSON.stringify(body),
  });
}

/** Logs the panel in and returns the cookie and CSRF token of its session. */
async function session(
  base: string,
  headers: Record<string, string> = { Origin: base },
) {
  const login = await post(`${base}/ui/api/session`, { token }, headers);
  const { csrfToken } = (await login.json()) as { csrfToken: string };
  return { cookie: login.headers.get('set-cookie')!.split(';')[0]!, csrfToken };
}

describe('local capability HTTP API', () => {
  it('authenticates and narrows lighting ownership reads without serializing unrelated state', async () => {
    const { base } = await serve({
      engine: new LugnEngine(new FakeClock(), {
        deviceIds: ['lighting.ceiling', 'lighting.table'],
        scenes: [],
      }),
    });
    const url = `${base}/state`;
    const headers = { Authorization: `Bearer ${token}` };
    const read = (query: string, auth: Record<string, string> = headers) =>
      fetch(`${url}${query}`, { headers: auth });
    expect(
      (await read('?lightingOnly=1&lightingTarget=lighting.ceiling', {}))
        .status,
    ).toBe(401);
    expect(await (await read('')).json()).toHaveProperty('commands');
    expect(await (await read('?lightingOnly=1')).json()).toEqual({
      lighting: engine!.state.lighting,
    });
    const narrowed = {
      lighting: {
        devices: {
          'lighting.ceiling':
            engine!.state.lighting.devices['lighting.ceiling'],
        },
      },
    };
    expect(
      await (
        await read('?lightingOnly=1&lightingTarget=lighting.ceiling')
      ).json(),
    ).toEqual(narrowed);
    expect(
      await (await read('?lightingTarget=lighting.ceiling')).json(),
    ).toEqual(narrowed);
    expect(
      (await read('?lightingOnly=1&lightingTarget=lighting.missing')).status,
    ).toBe(404);
    expect((await read('?lightingTarget=__proto__')).status).toBe(400);
    expect(
      (
        await read(
          '?lightingTarget=lighting.ceiling&lightingTarget=lighting.table',
        )
      ).status,
    ).toBe(400);
  });

  it('protects routes and sends validated capability requests to the engine', async () => {
    const { base, adapter } = await serve({
      integrations: () => ({
        home_assistant: 'connected',
        mqtt: 'not_configured',
      }),
    });
    expect((await fetch(`${base}/health`)).status).toBe(401);

    const authorization = { Authorization: `Bearer ${token}` };
    const health = await fetch(`${base}/health`, { headers: authorization });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: 'ok',
      integrations: { home_assistant: 'connected', mqtt: 'not_configured' },
    });

    const response = await post(
      `${base}/capabilities/lighting.set`,
      {
        input: {
          target: 'lighting.ceiling',
          values: { power: true, brightness: 42 },
        },
        requestId: 'http-test-1',
      },
      authorization,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: true });
    expect(adapter.dispatched).toHaveLength(1);
    expect(adapter.dispatched[0]).toMatchObject({
      target: 'lighting.ceiling',
      values: { power: true, brightness: 42 },
    });

    const invalid = await post(
      `${base}/capabilities/music.setVolume`,
      { input: { target: 'music.room', volume: 2 } },
      authorization,
    );
    expect(invalid.status).toBe(400);

    const unconfiguredTarget = await post(
      `${base}/capabilities/music.play`,
      { input: { target: 'music.room' } },
      authorization,
    );
    expect(unconfiguredTarget.status).toBe(400);
    expect(await unconfiguredTarget.json()).toEqual({
      error: 'target_not_configured',
    });
  });

  it('routes button.press only through the configured Home Assistant mapping', async () => {
    const buttonRequests: Array<{ url: string; init?: RequestInit }> = [];
    const buttonAdapter = new HomeAssistantButtonAdapter(
      {
        baseUrl: 'http://home-assistant.test:8123',
        token: 'ha-test-token',
        entities: { 'button.office_pc_lock': 'button.pc_lock' },
      },
      async (input, init) => {
        buttonRequests.push({
          url: String(input),
          ...(init === undefined ? {} : { init }),
        });
        return new Response(null, { status: 200 });
      },
    );
    const clock = new FakeClock();
    engine = new LugnEngine(clock, {
      deviceIds: ['lighting.ceiling'],
      scenes: [],
      adapter: new SimulatedLightingAdapter(clock),
    });
    const { base } = await serve({
      engine,
      capabilities: new CapabilityRegistry(engine, { buttonAdapter }),
    });
    const press = (input: unknown, requestId?: string) =>
      post(
        `${base}/capabilities/button.press`,
        { input, ...(requestId ? { requestId } : {}) },
        { Authorization: `Bearer ${token}` },
      );

    const mapped = await press(
      { target: 'button.office_pc_lock' },
      'button-http-test-1',
    );
    expect(mapped.status).toBe(200);
    expect(await mapped.json()).toEqual({ accepted: true });
    expect(buttonRequests).toHaveLength(1);
    expect(buttonRequests[0]?.url).toBe(
      'http://home-assistant.test:8123/api/services/button/press',
    );
    expect(buttonRequests[0]?.init?.method).toBe('POST');
    expect(buttonRequests[0]?.init?.headers).toMatchObject({
      Authorization: 'Bearer ha-test-token',
    });
    expect(buttonRequests[0]?.init?.body).toBe(
      JSON.stringify({ entity_id: 'button.pc_lock' }),
    );

    const unmapped = await press({ target: 'button.unmapped' });
    expect(unmapped.status).toBe(400);
    expect(await unmapped.json()).toEqual({ error: 'target_not_configured' });

    for (const input of [
      { target: 'light.office_pc_lock' },
      { target: 'button.office_pc_lock', service: 'homeassistant.turn_off' },
    ]) {
      const refused = await press(input);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: 'invalid_capability_input',
      });
    }
    expect(buttonRequests).toHaveLength(1);
  });

  it('serves a same-origin UI session without exposing its bearer token to API calls', async () => {
    const { base, port, adapter } = await serve();
    const origin = base;
    const page = await fetch(`${base}/ui/`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain(
      "script-src 'self'",
    );
    expect(await page.text()).toContain('<title>Lugn · Rumskontroll</title>');
    const frontend = await fetch(`${base}/ui/app.js`);
    expect(frontend.status).toBe(200);
    const frontendCode = await frontend.text();
    expect(frontendCode).not.toContain(token);
    expect(frontendCode).toContain('const lightingFeedbackMatches =');
    const font = await fetch(`${base}/ui/fonts/familjen-grotesk.woff2`);
    expect(font.status).toBe(200);
    expect(font.headers.get('content-type')).toBe('font/woff2');
    expect((await font.arrayBuffer()).byteLength).toBeGreaterThan(0);
    const serif = await fetch(`${base}/ui/fonts/newsreader.woff2`);
    expect(serif.status).toBe(200);
    expect(serif.headers.get('content-type')).toBe('font/woff2');
    await serif.arrayBuffer();
    const manifest = await fetch(`${base}/ui/manifest.webmanifest`);
    expect(manifest.headers.get('content-type')).toBe(
      'application/manifest+json; charset=utf-8',
    );
    const app = (await manifest.json()) as {
      icons: { src: string; type: string }[];
    };
    expect(app).toMatchObject({ start_url: '/ui/', scope: '/ui/' });
    for (const icon of app.icons) {
      const image = await fetch(`${base}${icon.src}`);
      expect(image.status).toBe(200);
      expect(image.headers.get('content-type')).toBe(icon.type);
      expect((await image.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }
    for (const path of [
      '/ui/sw.js',
      '/ui/offline.html',
      '/ui/icons/apple-touch-icon.png',
      '/ui/icons/favicon-32.png',
      '/ui/icons/mark-128.png',
    ]) {
      const asset = await fetch(`${base}${path}`);
      expect(asset.status).toBe(200);
      await asset.arrayBuffer();
    }

    const sessionUrl = `${base}/ui/api/session`;
    expect(await (await fetch(sessionUrl)).json()).toEqual({
      tokenRequired: true,
      authenticated: false,
      provider: 'token',
    });
    const dnsRebindingAttempt = await post(
      sessionUrl,
      { token: '' },
      {
        Host: `attacker.example:${port}`,
        Origin: `http://attacker.example:${port}`,
      },
    );
    expect(dnsRebindingAttempt.status).toBe(403);
    const crossOriginLogin = await post(
      sessionUrl,
      { token },
      { Origin: 'http://attacker.example' },
    );
    expect(crossOriginLogin.status).toBe(403);
    const invalidLogin = await post(
      sessionUrl,
      { token: 'wrong-token' },
      { Origin: origin },
    );
    expect(invalidLogin.status).toBe(401);

    const login = await post(sessionUrl, { token }, { Origin: origin });
    expect(login.status).toBe(200);
    const loginBody = (await login.json()) as { csrfToken: string };
    const sessionCookie = login.headers
      .get('set-cookie')
      ?.match(/lugn_ui_session=([^;]+)/)?.[1];
    expect(sessionCookie).toBeTruthy();
    expect(login.headers.get('set-cookie')).toContain('HttpOnly');
    expect(login.headers.get('set-cookie')).toContain('SameSite=Strict');
    const cookie = { Cookie: `lugn_ui_session=${sessionCookie}` };

    const overview = await fetch(`${base}/ui/api/overview`, {
      headers: cookie,
    });
    expect(overview.status).toBe(200);
    const overviewBody = (await overview.json()) as {
      state: { presence: { state: string } };
    };
    expect(overviewBody.state.presence.state).toBe('unknown');

    const missingCsrf = await post(
      `${base}/ui/api/capabilities/lighting.set`,
      { input: { target: 'lighting.ceiling', values: { power: true } } },
      { Origin: origin, ...cookie },
    );
    expect(missingCsrf.status).toBe(403);
    expect(adapter.dispatched).toHaveLength(0);

    const withCsrf = {
      Origin: origin,
      ...cookie,
      'X-Lugn-CSRF': loginBody.csrfToken,
    };
    const nullInput = await post(
      `${base}/ui/api/capabilities/lighting.reapplyScene`,
      { input: null },
      withCsrf,
    );
    expect(nullInput.status).toBe(400);
    expect(adapter.dispatched).toHaveLength(0);

    const setLight = await post(
      `${base}/ui/api/capabilities/lighting.set`,
      { input: { target: 'lighting.ceiling', values: { power: true } } },
      withCsrf,
    );
    expect(setLight.status).toBe(200);
    expect(adapter.dispatched).toHaveLength(1);

    const logout = await fetch(sessionUrl, {
      method: 'DELETE',
      headers: { Origin: origin, ...cookie },
    });
    expect(logout.status).toBe(204);
    const expired = await fetch(`${base}/ui/api/overview`, { headers: cookie });
    expect(expired.status).toBe(401);
  });

  it('supports token login through the exact trusted HTTPS proxy origin without weakening API or CSRF checks', async () => {
    const { port, adapter } = await serve({ trustedOrigins: [proxyOrigin] });
    const baseUrl = await startTestProxy(port);
    const viaProxy = { 'X-Test-Proxy-Origin': proxyOrigin };
    expect((await fetch(`${baseUrl}/ui/`)).status).toBe(200);

    const untrustedHost = await rawGet(port, '/ui/api/session', {
      host: 'attacker.example:8443',
      origin: proxyOrigin,
    });
    expect(untrustedHost.status).toBe(403);
    for (const wrong of [
      'http://brunocam.local:8443',
      'https://brunocam.local.evil:8443',
    ]) {
      const refused = await fetch(`${baseUrl}/ui/api/session`, {
        headers: { 'X-Test-Proxy-Origin': wrong },
      });
      expect(refused.status).toBe(403);
    }

    expect((await fetch(`${baseUrl}/state`)).status).toBe(401);
    const authenticatedApi = await fetch(`${baseUrl}/state`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authenticatedApi.status).toBe(200);

    const login = await post(`${baseUrl}/ui/api/session`, { token }, viaProxy);
    expect(login.status, await login.clone().text()).toBe(200);
    expect(login.headers.get('set-cookie')).toContain('Secure');
    const loginBody = (await login.json()) as { csrfToken: string };
    const sessionCookie = login.headers
      .get('set-cookie')
      ?.match(/lugn_ui_session=([^;]+)/)?.[1];
    expect(sessionCookie).toBeTruthy();
    const cookie = { ...viaProxy, Cookie: `lugn_ui_session=${sessionCookie}` };

    const set = {
      input: { target: 'lighting.ceiling', values: { power: true } },
    };
    const capability = `${baseUrl}/ui/api/capabilities/lighting.set`;
    expect((await post(capability, set, cookie)).status).toBe(403);
    expect(adapter.dispatched).toHaveLength(0);
    const setLight = await post(capability, set, {
      ...cookie,
      'X-Lugn-CSRF': loginBody.csrfToken,
    });
    expect(setLight.status).toBe(200);
    expect(adapter.dispatched).toHaveLength(1);

    const abort = new AbortController();
    const events = await fetch(`${baseUrl}/ui/api/events`, {
      headers: cookie,
      signal: abort.signal,
    });
    expect(events.status).toBe(200);
    expect(events.headers.get('content-type')).toContain('text/event-stream');
    const firstEvent = await events.body!.getReader().read();
    expect(new TextDecoder().decode(firstEvent.value)).toContain('data: {');
    abort.abort();
  });

  it('accepts Clerk sessions only for the exact trusted HTTPS proxy origin', async () => {
    clerkBackend.verifyToken.mockClear();
    const publishableKey = `pk_test_${Buffer.from('clerk.example$').toString('base64url')}`;
    const { port } = await serve({
      trustedOrigins: [proxyOrigin],
      clerk: {
        publishableKey,
        secretKey: 'clerk-test-secret',
        allowedUserIds: ['user_lugn_test'],
        allowAnyUser: false,
      },
    });
    const baseUrl = await startTestProxy(port);
    const authConfig = await fetch(`${baseUrl}/ui/api/auth-config`);
    expect(authConfig.status).toBe(200);
    expect(await authConfig.json()).toEqual({
      provider: 'clerk',
      publishableKey,
    });

    const sessionToken = { sessionToken: 'valid-clerk-test-session' };
    const badOrigin = await post(`${baseUrl}/ui/api/session`, sessionToken, {
      'X-Test-Proxy-Origin': 'https://brunocam.local.attacker:8443',
    });
    expect(badOrigin.status).toBe(403);
    expect(clerkBackend.verifyToken).not.toHaveBeenCalled();

    const login = await post(`${baseUrl}/ui/api/session`, sessionToken, {
      'X-Test-Proxy-Origin': proxyOrigin,
    });
    expect(login.status, await login.clone().text()).toBe(200);
    expect(login.headers.get('set-cookie')).toContain('Secure');
    expect(clerkBackend.verifyToken).toHaveBeenCalledWith(
      'valid-clerk-test-session',
      expect.objectContaining({
        authorizedParties: [proxyOrigin],
        headerType: 'JWT',
      }),
    );
    expect((await fetch(`${baseUrl}/state`)).status).toBe(401);
  });

  it('answers panel scene requests once every lamp has been sent, and still records lamp failures', async () => {
    const dispatched: string[] = [];
    let fail = false;
    const adapter = {
      dispatch: (command: { target: string }) => {
        dispatched.push(command.target);
        // A lamp that never answers, or one that fails.
        return fail
          ? Promise.reject(new Error('lamp unreachable'))
          : new Promise<void>(() => undefined);
      },
      subscribe: () => () => undefined,
    };
    engine = new LugnEngine(new FakeClock(1_000_000), { adapter });
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    });
    const { base } = await serve({ engine });
    const { cookie, csrfToken } = await session(base);
    const invoke = async (capability: string, input: unknown) => {
      const answer = post(
        `${base}/ui/api/capabilities/${capability}`,
        { input },
        { Origin: base, Cookie: cookie, 'X-Lugn-CSRF': csrfToken },
      );
      const response = await Promise.race([
        answer,
        new Promise<'waiting'>((resolve) =>
          setTimeout(() => resolve('waiting'), 2000),
        ),
      ]);
      expect(response, `${capability} waited for the lamps`).not.toBe(
        'waiting',
      );
      return response as Response;
    };

    const activated = await invoke('lighting.activateScene', {
      sceneId: 'scene.cozy',
    });
    expect(activated.status).toBe(200);
    const { sceneRevision } = (await activated.json()) as {
      sceneRevision: number;
    };
    expect(engine.state.lighting.currentScene).toBe('scene.cozy');
    expect(dispatched.length).toBeGreaterThan(0);
    expect(
      engine.state.commands.some(
        (command) =>
          command.revision === sceneRevision && command.status === 'pending',
      ),
    ).toBe(true);
    const reapplied = await invoke('lighting.reapplyScene', {});
    expect(reapplied.status).toBe(200);

    // A failing lamp never failed the request; it shows in the state instead.
    fail = true;
    const sent = dispatched.length;
    const failed = await invoke('lighting.activateScene', {
      sceneId: 'scene.movie',
    });
    expect(failed.status).toBe(200);
    expect(dispatched.length).toBeGreaterThan(sent);
    await vi.waitUntil(() =>
      engine!.state.commands.some((command) => command.status === 'failed'),
    );
    const lamp = dispatched.at(-1)!;
    expect(engine.state.lighting.devices[lamp]?.availability).toBe(
      'unavailable',
    );
    // Unknown scenes are still refused before anything is sent.
    const unknown = await invoke('lighting.activateScene', {
      sceneId: 'scene.missing',
    });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: 'scene_not_found' });
  });

  it('streams the panel a slim overview, and only when something it reads changed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const clock = new FakeClock(1_800_000_000_000);
    const { base, engine } = await serve({}, clock);
    const user = { type: 'user' as const, id: 'test' };
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    });
    await engine.setLighting(
      'lighting.ceiling',
      { power: true, brightness: 40 },
      { actor: user },
    );
    const cover = Buffer.alloc(3000, 7).toString('base64');
    engine.acceptComputerObservation(desktopObservation(cover));
    const { cookie } = await session(base);

    type Computer = {
      devices: {
        desktop: {
          observed: { media: [{ title: string; artwork?: unknown }] };
        };
      };
    };
    // The machine API keeps the whole state.
    const full = (await (
      await fetch(`${base}/state`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as {
      commands: unknown[];
      diagnostics: unknown[];
      session: unknown;
      computer: Computer;
    };
    expect(full.commands.length).toBeGreaterThan(0);
    expect(full.diagnostics.length).toBeGreaterThan(0);
    expect(full.session).not.toBeNull();
    expect(full.computer.devices.desktop.observed.media[0].artwork).toEqual({
      provider: 'inline',
      data: cover,
    });
    // The panel's read leaves out what it never reads.
    const overview = (await (
      await fetch(`${base}/ui/api/overview`, { headers: { Cookie: cookie } })
    ).json()) as {
      instanceId: string;
      deliveryRevision: number;
      state: {
        computer: Computer;
        lighting: {
          devices: { 'lighting.ceiling': { effectiveDesired: unknown } };
        };
      };
    };
    for (const unread of ['commands', 'diagnostics', 'timings', 'session'])
      expect(overview.state).not.toHaveProperty(unread);
    const media = overview.state.computer.devices.desktop.observed.media[0];
    expect(media).not.toHaveProperty('artwork');
    expect(media.title).toBe('A track');
    expect(
      overview.state.lighting.devices['lighting.ceiling'].effectiveDesired,
    ).toMatchObject({ power: true, brightness: 40 });

    const messages: string[] = [];
    const stream = httpRequest(`${base}/ui/api/events`, {
      headers: { Cookie: cookie },
    });
    let buffer = '';
    stream.on('response', (response) => {
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          messages.push(buffer.slice(0, end));
          buffer = buffer.slice(end + 2);
        }
      });
    });
    stream.end();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    try {
      await vi.waitUntil(() => messages.length === 1);
      expect(messages[0]).toMatch(/^data: \{/);
      expect(messages[0]).not.toContain('"diagnostics"');

      // More reports of the same room only touch the logs, the ledger, the
      // session and the counters: nothing is sent.
      for (let report = 0; report < 3; report += 1) {
        clock.advanceBy(1000);
        await engine.handlePresence({
          type: 'presence.changed',
          presence: 'occupied',
          personCount: 1,
        });
      }
      await settle();
      expect(messages).toHaveLength(1);

      // The heartbeat carries only the counters forward.
      vi.advanceTimersByTime(15_000);
      await vi.waitUntil(() => messages.length === 2);
      expect(messages[1]).toMatch(/^event: heartbeat\ndata: /);
      const beat = JSON.parse(messages[1]!.split('data: ')[1]!);
      expect(beat).toEqual({
        instanceId: overview.instanceId,
        deliveryRevision: expect.any(Number),
        generatedAt: expect.any(Number),
        state: {
          revision: engine.state.revision,
          updatedAt: engine.state.updatedAt,
        },
      });
      expect(beat.deliveryRevision).toBeGreaterThan(overview.deliveryRevision);

      // A change the panel shows is sent in full at once.
      await engine.setLighting(
        'lighting.ceiling',
        { brightness: 70 },
        { actor: user },
      );
      await vi.waitUntil(() => messages.length >= 3);
      const next = JSON.parse(messages[2]!.slice('data: '.length));
      expect(
        next.state.lighting.devices['lighting.ceiling'].effectiveDesired
          .brightness,
      ).toBe(70);
    } finally {
      stream.destroy();
      vi.useRealTimers();
    }
  });

  it('serves panel files compressed and answers an unchanged one without a body', async () => {
    const { port } = await serve({
      engine: new LugnEngine(new FakeClock(), { deviceIds: [], scenes: [] }),
    });
    const get = (path: string, headers: OutgoingHttpHeaders = {}) =>
      rawGet(port, path, headers);

    const plain = await get('/ui/app.js');
    expect(plain.status).toBe(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers['vary']).toBe('accept-encoding');
    expect(plain.headers['cache-control']).toBe('no-cache');
    const etag = plain.headers['etag'] as string;
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]{27}"$/);
    expect(plain.body.toString()).toContain('const lightingFeedbackMatches =');

    const packed = await get('/ui/app.js', { 'accept-encoding': 'gzip, br' });
    expect(packed.headers['content-encoding']).toBe('gzip');
    expect(packed.headers['etag']).toBe(etag);
    expect(Number(packed.headers['content-length'])).toBe(packed.body.length);
    expect(packed.body.length).toBeLessThan(plain.body.length / 2);
    expect(gunzipSync(packed.body).equals(plain.body)).toBe(true);
    // A client that refuses gzip gets the plain file.
    const refused = await get('/ui/app.js', { 'accept-encoding': 'gzip;q=0' });
    expect(refused.headers['content-encoding']).toBeUndefined();

    // Revalidation: an unchanged file is a bodyless 304 with the same headers.
    const unchanged = await get('/ui/app.js', {
      'accept-encoding': 'gzip',
      'if-none-match': `"other", ${etag}`,
    });
    expect(unchanged.status).toBe(304);
    expect(unchanged.body.length).toBe(0);
    expect(unchanged.headers['etag']).toBe(etag);
    expect(unchanged.headers['content-security-policy']).toContain(
      "script-src 'self'",
    );
    const changed = await get('/ui/app.js', { 'if-none-match': 'W/"old"' });
    expect(changed.status).toBe(200);

    // Fonts are compressed already and are sent as they are, still revalidated.
    const font = await get('/ui/fonts/newsreader.woff2', {
      'accept-encoding': 'gzip',
    });
    expect(font.headers['content-encoding']).toBeUndefined();
    expect(font.headers['content-type']).toBe('font/woff2');
    const fontAgain = await get('/ui/fonts/newsreader.woff2', {
      'if-none-match': font.headers['etag'] as string,
    });
    expect(fontAgain.status).toBe(304);

    // The service worker is revalidated like any other file.
    const worker = await get('/ui/sw.js', { 'accept-encoding': 'gzip' });
    expect(worker.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(worker.body).toString()).toContain('lugn-shell-v1');
    const html = await get('/ui/', { 'accept-encoding': 'gzip' });
    expect(html.headers['content-encoding']).toBe('gzip');
    expect(html.headers['content-type']).toBe('text/html; charset=utf-8');
  });
});

describe('room experience HTTP security and delivery', () => {
  async function fixture(artworkProvider?: ArtworkProvider) {
    let notify: (() => void) | undefined;
    const snapshot = {
      routines: {
        version: 1,
        generation: 'test-generation',
        definitions: [],
        runs: [],
        next: [],
      },
      intelligence: {
        suggestions: [],
        settings: { optical: { enabled: false } },
      },
    };
    const invoke = vi.fn<ExperienceApi['request']>(async () => ({
      accepted: true,
    }));
    const unsubscribe = vi.fn();
    const clock = new FakeClock();
    const adapter = new SimulatedLightingAdapter(clock);
    const { base: origin } = await serve({
      engine: new LugnEngine(clock, { deviceIds: [], scenes: [], adapter }),
      experience: {
        snapshot: () => snapshot,
        request: invoke,
        subscribe: (listener) => {
          notify = listener;
          return unsubscribe;
        },
      },
      ...(artworkProvider ? { artworkProvider } : {}),
    });
    const { cookie, csrfToken } = await session(origin);
    const headers = {
      Origin: origin,
      Cookie: cookie,
      ...json,
      'X-Lugn-CSRF': csrfToken,
    };
    return {
      origin,
      headers,
      invoke,
      adapter,
      snapshot,
      unsubscribe,
      notify: () => notify?.(),
    };
  }

  it('requires the existing web session for opaque artwork and serves safe image headers', async () => {
    const artwork = 'a'.repeat(32);
    const read = vi.fn<ArtworkProvider['read']>(async (id) =>
      id === artwork
        ? {
            body: new Uint8Array([137, 80, 78, 71]),
            contentType: 'image/png',
          }
        : null,
    );
    const f = await fixture({
      snapshot: (_state, prefix) => ({
        'music.room': {
          url: `${prefix}${artwork}`,
          status: 'available',
          source: 'home_assistant',
        },
      }),
      read,
    });
    const path = `${f.origin}/ui/api/artwork/${artwork}`;
    expect((await fetch(path)).status).toBe(401);
    expect(read).not.toHaveBeenCalled();
    const image = await fetch(path, { headers: f.headers });
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.headers.get('x-content-type-options')).toBe('nosniff');
    expect(image.headers.get('cross-origin-resource-policy')).toBe(
      'same-origin',
    );
    expect(image.headers.get('cache-control')).toContain('no-store');
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(
      new Uint8Array([137, 80, 78, 71]),
    );
    expect(
      (
        await fetch(`${f.origin}/ui/api/artwork/${'b'.repeat(32)}`, {
          headers: f.headers,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(path, {
          headers: { ...f.headers, Origin: 'https://untrusted.invalid' },
        })
      ).status,
    ).toBe(403);
  });

  it('requires a session, same origin and CSRF for every new mutation', async () => {
    const f = await fixture();
    for (const route of experienceRoutes) {
      const url = `${f.origin}/ui/api/${route}`;
      const send = (headers: Record<string, string>) =>
        fetch(url, { method: 'POST', headers, body: '{}' });
      expect((await send({ Origin: f.origin, ...json })).status).toBe(401);
      const withoutCsrf: Record<string, string> = { ...f.headers };
      delete withoutCsrf['X-Lugn-CSRF'];
      expect((await send(withoutCsrf)).status).toBe(403);
      expect(
        (await send({ ...f.headers, Origin: 'https://untrusted.invalid' }))
          .status,
      ).toBe(403);
    }
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.adapter.dispatched).toHaveLength(0);
  });

  it('delivers current snapshots and validated service errors without device commands', async () => {
    const f = await fixture();
    const overview = await fetch(`${f.origin}/ui/api/overview`, {
      headers: f.headers,
    });
    expect(await overview.json()).toMatchObject(f.snapshot);
    const routines = await fetch(`${f.origin}/ui/api/routines`, {
      headers: f.headers,
    });
    expect(await routines.json()).toEqual(f.snapshot.routines);
    const action = { id: 'good-night', action: 'start', requestId: 'unique' };
    const response = await post(
      `${f.origin}/ui/api/routines/action`,
      action,
      f.headers,
    );
    expect(response.status).toBe(200);
    expect(f.invoke).toHaveBeenCalledWith('routines/action', action, {
      actor: { type: 'user', id: 'ui' },
      source: 'lugn.ui',
    });
    f.invoke.mockRejectedValueOnce(
      new ExperienceRequestError(409, 'routine_definitions_changed'),
    );
    const stale = await post(`${f.origin}/ui/api/routines/save`, {}, f.headers);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: 'routine_definitions_changed',
    });
    expect(f.adapter.dispatched).toHaveLength(0);
  });

  it('publishes experience-only changes over the existing stream and cleans up subscribers', async () => {
    const f = await fixture();
    const response = await fetch(`${f.origin}/ui/api/events`, {
      headers: f.headers,
    });
    const reader = response.body!.getReader();
    const initial = await reader.read();
    expect(new TextDecoder().decode(initial.value)).toContain(
      'test-generation',
    );
    f.snapshot.routines.generation = 'changed-generation';
    f.notify();
    const updated = await reader.read();
    expect(new TextDecoder().decode(updated.value)).toContain(
      'changed-generation',
    );
    await reader.cancel();
    await vi.waitFor(() => expect(f.unsubscribe).toHaveBeenCalledOnce());
    expect(f.adapter.dispatched).toHaveLength(0);
  });
});

function desktopObservation(cover: string) {
  return {
    deviceId: 'desktop',
    availability: 'online' as const,
    freshness: 'fresh' as const,
    reason: 'live' as const,
    observedAt: 1_800_000_000_000,
    receivedAt: 1_800_000_000_000,
    sessionId: 'session-1',
    sequence: 1,
    observed: {
      networkOnline: true,
      locked: false,
      idle: false,
      activeApplication: null,
      fullscreen: false,
      audio: null,
      media: [
        {
          player: 'firefox',
          identity: 'Firefox',
          desktopEntry: null,
          playback: 'playing' as const,
          title: 'A track',
          artists: ['An artist'],
          album: null,
          contentType: 'music',
          artwork: { provider: 'inline' as const, data: cover },
        },
      ],
    },
    activity: {
      classification: 'music' as const,
      source: 'desktop-agent' as const,
      basis: null,
    },
    lastEvent: null,
  };
}

function rawGet(
  port: number,
  path: string,
  headers: OutgoingHttpHeaders,
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port, path, headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    request.on('error', reject);
    request.end();
  });
}

/**
 * A TLS-terminating proxy stand-in: it forwards to the backend as
 * brunocam.local:8443 over HTTPS, and sends the request's
 * `X-Test-Proxy-Origin` (if any) as its Origin.
 */
async function startTestProxy(backendPort: number): Promise<string> {
  const started = createHttpServer((incoming, outgoing) => {
    const headers: OutgoingHttpHeaders = {
      ...incoming.headers,
      host: 'brunocam.local:8443',
      'x-forwarded-host': 'brunocam.local:8443',
      'x-forwarded-proto': 'https',
    };
    const testOrigin = incoming.headers['x-test-proxy-origin'];
    delete headers['x-test-proxy-origin'];
    delete headers.origin;
    if (typeof testOrigin === 'string') headers.origin = testOrigin;

    const upstream = httpRequest(
      {
        hostname: '127.0.0.1',
        port: backendPort,
        path: incoming.url ?? '/',
        method: incoming.method,
        headers,
      },
      (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      },
    );
    upstream.on('error', () => outgoing.destroy());
    incoming.pipe(upstream);
  });

  await new Promise<void>((resolve, reject) => {
    started.once('error', reject);
    started.listen(0, '127.0.0.1', resolve);
  });
  proxy = started;
  return `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
}

async function closeServer(server?: HttpServer): Promise<void> {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
