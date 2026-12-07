import { createServer, type AddressInfo } from 'node:net';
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
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import { LugnHttpServer } from '../src/runtime/http-server.js';

describe('local capability HTTP API', () => {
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

  it('authenticates and narrows lighting ownership reads without serializing unrelated state', async () => {
    const port = await findAvailablePort();
    engine = new LugnEngine(new FakeClock(), {
      deviceIds: ['lighting.ceiling', 'lighting.table'],
      scenes: [],
    });
    server = new LugnHttpServer({
      host: '127.0.0.1',
      port,
      bearerToken: 'state-test',
      engine,
      capabilities: new CapabilityRegistry(engine),
      integrations: () => ({}),
    });
    await server.start();
    const url = `http://127.0.0.1:${port}/state`;
    const headers = { Authorization: 'Bearer state-test' };
    expect(
      (await fetch(`${url}?lightingOnly=1&lightingTarget=lighting.ceiling`))
        .status,
    ).toBe(401);
    const full = await (await fetch(url, { headers })).json();
    expect(full).toHaveProperty('commands');
    expect(
      await (await fetch(`${url}?lightingOnly=1`, { headers })).json(),
    ).toEqual({ lighting: engine.state.lighting });
    const narrowed = {
      lighting: {
        devices: {
          'lighting.ceiling': engine.state.lighting.devices['lighting.ceiling'],
        },
      },
    };
    expect(
      await (
        await fetch(`${url}?lightingOnly=1&lightingTarget=lighting.ceiling`, {
          headers,
        })
      ).json(),
    ).toEqual(narrowed);
    expect(
      await (
        await fetch(`${url}?lightingTarget=lighting.ceiling`, { headers })
      ).json(),
    ).toEqual(narrowed);
    expect(
      (
        await fetch(`${url}?lightingOnly=1&lightingTarget=lighting.missing`, {
          headers,
        })
      ).status,
    ).toBe(404);
    expect(
      (await fetch(`${url}?lightingTarget=__proto__`, { headers })).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${url}?lightingTarget=lighting.ceiling&lightingTarget=lighting.table`,
          { headers },
        )
      ).status,
    ).toBe(400);
  });

  it('protects routes and sends validated capability requests to the engine', async () => {
    const port = await findAvailablePort();
    const clock = new FakeClock();
    const adapter = new SimulatedLightingAdapter(clock);
    engine = new LugnEngine(clock, {
      deviceIds: ['lighting.ceiling'],
      scenes: [],
      adapter,
    });
    server = new LugnHttpServer({
      host: '127.0.0.1',
      port,
      bearerToken: 'local-test-token',
      engine,
      capabilities: new CapabilityRegistry(engine),
      integrations: () => ({
        home_assistant: 'connected',
        mqtt: 'not_configured',
      }),
    });
    await server.start();

    const baseUrl = `http://127.0.0.1:${port}`;
    const unauthorized = await fetch(`${baseUrl}/health`);
    expect(unauthorized.status).toBe(401);

    const authorization = { Authorization: 'Bearer local-test-token' };
    const health = await fetch(`${baseUrl}/health`, {
      headers: authorization,
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: 'ok',
      integrations: {
        home_assistant: 'connected',
        mqtt: 'not_configured',
      },
    });

    const response = await fetch(`${baseUrl}/capabilities/lighting.set`, {
      method: 'POST',
      headers: {
        ...authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        input: {
          target: 'lighting.ceiling',
          values: { power: true, brightness: 42 },
        },
        requestId: 'http-test-1',
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: true });
    expect(adapter.dispatched).toHaveLength(1);
    expect(adapter.dispatched[0]).toMatchObject({
      target: 'lighting.ceiling',
      values: { power: true, brightness: 42 },
    });

    const invalid = await fetch(`${baseUrl}/capabilities/music.setVolume`, {
      method: 'POST',
      headers: {
        ...authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        input: { target: 'music.room', volume: 2 },
      }),
    });
    expect(invalid.status).toBe(400);

    const unconfiguredTarget = await fetch(
      `${baseUrl}/capabilities/music.play`,
      {
        method: 'POST',
        headers: {
          ...authorization,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ input: { target: 'music.room' } }),
      },
    );
    expect(unconfiguredTarget.status).toBe(400);
    expect(await unconfiguredTarget.json()).toEqual({
      error: 'target_not_configured',
    });
  });

  it('routes button.press only through the configured Home Assistant mapping', async () => {
    const port = await findAvailablePort();
    const clock = new FakeClock();
    const lightingAdapter = new SimulatedLightingAdapter(clock);
    engine = new LugnEngine(clock, {
      deviceIds: ['lighting.ceiling'],
      scenes: [],
      adapter: lightingAdapter,
    });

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

    server = new LugnHttpServer({
      host: '127.0.0.1',
      port,
      bearerToken: 'local-test-token',
      engine,
      capabilities: new CapabilityRegistry(engine, { buttonAdapter }),
      integrations: () => ({ home_assistant: 'connected' }),
    });
    await server.start();

    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: 'Bearer local-test-token',
      'Content-Type': 'application/json',
    };
    const mapped = await fetch(`${baseUrl}/capabilities/button.press`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        input: { target: 'button.office_pc_lock' },
        requestId: 'button-http-test-1',
      }),
    });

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

    const unmapped = await fetch(`${baseUrl}/capabilities/button.press`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input: { target: 'button.unmapped' } }),
    });
    expect(unmapped.status).toBe(400);
    expect(await unmapped.json()).toEqual({ error: 'target_not_configured' });

    const malformed = await fetch(`${baseUrl}/capabilities/button.press`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input: { target: 'light.office_pc_lock' } }),
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({
      error: 'invalid_capability_input',
    });

    const extraInput = await fetch(`${baseUrl}/capabilities/button.press`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        input: {
          target: 'button.office_pc_lock',
          service: 'homeassistant.turn_off',
        },
      }),
    });
    expect(extraInput.status).toBe(400);
    expect(await extraInput.json()).toMatchObject({
      error: 'invalid_capability_input',
    });
    expect(buttonRequests).toHaveLength(1);
  });

  it('serves a same-origin UI session without exposing its bearer token to API calls', async () => {
    const port = await findAvailablePort();
    const clock = new FakeClock();
    const adapter = new SimulatedLightingAdapter(clock);
    engine = new LugnEngine(clock, {
      deviceIds: ['lighting.ceiling'],
      scenes: [],
      adapter,
    });
    server = new LugnHttpServer({
      host: '127.0.0.1',
      port,
      bearerToken: 'local-test-token',
      engine,
      capabilities: new CapabilityRegistry(engine),
      integrations: () => ({ home_assistant: 'connected' }),
    });
    await server.start();

    const baseUrl = `http://127.0.0.1:${port}`;
    const origin = baseUrl;
    const page = await fetch(`${baseUrl}/ui/`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain(
      "script-src 'self'",
    );
    expect(await page.text()).toContain('<title>Lugn · Rumskontroll</title>');
    const frontend = await fetch(`${baseUrl}/ui/app.js`);
    expect(frontend.status).toBe(200);
    const frontendCode = await frontend.text();
    expect(frontendCode).not.toContain('local-test-token');
    expect(frontendCode).toContain('const lightingFeedbackMatches =');
    const font = await fetch(`${baseUrl}/ui/fonts/familjen-grotesk.woff2`);
    expect(font.status).toBe(200);
    expect(font.headers.get('content-type')).toBe('font/woff2');
    expect((await font.arrayBuffer()).byteLength).toBeGreaterThan(0);
    const serif = await fetch(`${baseUrl}/ui/fonts/newsreader.woff2`);
    expect(serif.status).toBe(200);
    expect(serif.headers.get('content-type')).toBe('font/woff2');
    await serif.arrayBuffer();
    const manifest = await fetch(`${baseUrl}/ui/manifest.webmanifest`);
    expect(manifest.headers.get('content-type')).toBe(
      'application/manifest+json; charset=utf-8',
    );
    const app = (await manifest.json()) as {
      icons: { src: string; type: string }[];
    };
    expect(app).toMatchObject({ start_url: '/ui/', scope: '/ui/' });
    for (const icon of app.icons) {
      const image = await fetch(`${baseUrl}${icon.src}`);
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
      const asset = await fetch(`${baseUrl}${path}`);
      expect(asset.status).toBe(200);
      await asset.arrayBuffer();
    }

    const sessionStatus = await fetch(`${baseUrl}/ui/api/session`);
    expect(await sessionStatus.json()).toEqual({
      tokenRequired: true,
      authenticated: false,
      provider: 'token',
    });

    const dnsRebindingAttempt = await fetch(`${baseUrl}/ui/api/session`, {
      method: 'POST',
      headers: {
        Host: `attacker.example:${port}`,
        Origin: `http://attacker.example:${port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: '' }),
    });
    expect(dnsRebindingAttempt.status).toBe(403);

    const crossOriginLogin = await fetch(`${baseUrl}/ui/api/session`, {
      method: 'POST',
      headers: {
        Origin: 'http://attacker.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: 'local-test-token' }),
    });
    expect(crossOriginLogin.status).toBe(403);

    const invalidLogin = await fetch(`${baseUrl}/ui/api/session`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token' }),
    });
    expect(invalidLogin.status).toBe(401);

    const login = await fetch(`${baseUrl}/ui/api/session`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'local-test-token' }),
    });
    expect(login.status).toBe(200);
    const loginBody = (await login.json()) as { csrfToken: string };
    const sessionCookie = login.headers
      .get('set-cookie')
      ?.match(/lugn_ui_session=([^;]+)/)?.[1];
    expect(sessionCookie).toBeTruthy();
    expect(login.headers.get('set-cookie')).toContain('HttpOnly');
    expect(login.headers.get('set-cookie')).toContain('SameSite=Strict');

    const overview = await fetch(`${baseUrl}/ui/api/overview`, {
      headers: { Cookie: `lugn_ui_session=${sessionCookie}` },
    });
    expect(overview.status).toBe(200);
    const overviewBody = (await overview.json()) as {
      state: { presence: { state: string } };
    };
    expect(overviewBody.state.presence.state).toBe('unknown');

    const missingCsrf = await fetch(
      `${baseUrl}/ui/api/capabilities/lighting.set`,
      {
        method: 'POST',
        headers: {
          Origin: origin,
          Cookie: `lugn_ui_session=${sessionCookie}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          input: { target: 'lighting.ceiling', values: { power: true } },
        }),
      },
    );
    expect(missingCsrf.status).toBe(403);
    expect(adapter.dispatched).toHaveLength(0);

    const nullInput = await fetch(
      `${baseUrl}/ui/api/capabilities/lighting.reapplyScene`,
      {
        method: 'POST',
        headers: {
          Origin: origin,
          Cookie: `lugn_ui_session=${sessionCookie}`,
          'X-Lugn-CSRF': loginBody.csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ input: null }),
      },
    );
    expect(nullInput.status).toBe(400);
    expect(adapter.dispatched).toHaveLength(0);

    const setLight = await fetch(
      `${baseUrl}/ui/api/capabilities/lighting.set`,
      {
        method: 'POST',
        headers: {
          Origin: origin,
          Cookie: `lugn_ui_session=${sessionCookie}`,
          'X-Lugn-CSRF': loginBody.csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          input: { target: 'lighting.ceiling', values: { power: true } },
        }),
      },
    );
    expect(setLight.status).toBe(200);
    expect(adapter.dispatched).toHaveLength(1);

    const logout = await fetch(`${baseUrl}/ui/api/session`, {
      method: 'DELETE',
      headers: {
        Origin: origin,
        Cookie: `lugn_ui_session=${sessionCookie}`,
      },
    });
    expect(logout.status).toBe(204);
    const expired = await fetch(`${baseUrl}/ui/api/overview`, {
      headers: { Cookie: `lugn_ui_session=${sessionCookie}` },
    });
    expect(expired.status).toBe(401);
  });

  it('supports token login through the exact trusted HTTPS proxy origin without weakening API or CSRF checks', async () => {
    const port = await findAvailablePort();
    const clock = new FakeClock();
    const adapter = new SimulatedLightingAdapter(clock);
    engine = new LugnEngine(clock, {
      deviceIds: ['lighting.ceiling'],
      scenes: [],
      adapter,
    });
    server = new LugnHttpServer({
      host: '127.0.0.1',
      port,
      bearerToken: 'proxy-api-test-token',
      trustedOrigins: ['https://brunocam.local:8443'],
      engine,
      capabilities: new CapabilityRegistry(engine),
      integrations: () => ({ home_assistant: 'connected' }),
    });
    await server.start();

    const baseUrl = await startTestProxy(port, (testProxy) => {
      proxy = testProxy;
    });
    const proxyOrigin = 'https://brunocam.local:8443';
    const proxyHeaders = {};
    const page = await fetch(`${baseUrl}/ui/`, { headers: proxyHeaders });
    expect(page.status).toBe(200);

    const untrustedHost = await sendRawRequest(port, '/ui/api/session', {
      host: 'attacker.example:8443',
      origin: proxyOrigin,
    });
    expect(untrustedHost).toBe(403);
    const wrongScheme = await fetch(`${baseUrl}/ui/api/session`, {
      headers: { 'X-Test-Proxy-Origin': 'http://brunocam.local:8443' },
    });
    expect(wrongScheme.status).toBe(403);
    const wrongOrigin = await fetch(`${baseUrl}/ui/api/session`, {
      headers: {
        'X-Test-Proxy-Origin': 'https://brunocam.local.evil:8443',
      },
    });
    expect(wrongOrigin.status).toBe(403);

    const unauthenticatedApi = await fetch(`${baseUrl}/state`, {
      headers: proxyHeaders,
    });
    expect(unauthenticatedApi.status).toBe(401);
    const authenticatedApi = await fetch(`${baseUrl}/state`, {
      headers: {
        ...proxyHeaders,
        Authorization: 'Bearer proxy-api-test-token',
      },
    });
    expect(authenticatedApi.status).toBe(200);

    const login = await fetch(`${baseUrl}/ui/api/session`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        'X-Test-Proxy-Origin': proxyOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: 'proxy-api-test-token' }),
    });
    expect(login.status, await login.clone().text()).toBe(200);
    expect(login.headers.get('set-cookie')).toContain('Secure');
    const loginBody = (await login.json()) as { csrfToken: string };
    const sessionCookie = login.headers
      .get('set-cookie')
      ?.match(/lugn_ui_session=([^;]+)/)?.[1];
    expect(sessionCookie).toBeTruthy();

    const missingCsrf = await fetch(
      `${baseUrl}/ui/api/capabilities/lighting.set`,
      {
        method: 'POST',
        headers: {
          ...proxyHeaders,
          'X-Test-Proxy-Origin': proxyOrigin,
          Cookie: `lugn_ui_session=${sessionCookie}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          input: { target: 'lighting.ceiling', values: { power: true } },
        }),
      },
    );
    expect(missingCsrf.status).toBe(403);
    expect(adapter.dispatched).toHaveLength(0);

    const setLight = await fetch(
      `${baseUrl}/ui/api/capabilities/lighting.set`,
      {
        method: 'POST',
        headers: {
          ...proxyHeaders,
          'X-Test-Proxy-Origin': proxyOrigin,
          Cookie: `lugn_ui_session=${sessionCookie}`,
          'X-Lugn-CSRF': loginBody.csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          input: { target: 'lighting.ceiling', values: { power: true } },
        }),
      },
    );
    expect(setLight.status).toBe(200);
    expect(adapter.dispatched).toHaveLength(1);

    const abort = new AbortController();
    const events = await fetch(`${baseUrl}/ui/api/events`, {
      headers: {
        ...proxyHeaders,
        'X-Test-Proxy-Origin': proxyOrigin,
        Cookie: `lugn_ui_session=${sessionCookie}`,
      },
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
    const port = await findAvailablePort();
    const clock = new FakeClock();
    const adapter = new SimulatedLightingAdapter(clock);
    engine = new LugnEngine(clock, {
      deviceIds: ['lighting.ceiling'],
      scenes: [],
      adapter,
    });
    const publishableKey = `pk_test_${Buffer.from('clerk.example$').toString('base64url')}`;
    server = new LugnHttpServer({
      host: '127.0.0.1',
      port,
      bearerToken: 'clerk-proxy-api-token',
      trustedOrigins: ['https://brunocam.local:8443'],
      clerk: {
        publishableKey,
        secretKey: 'clerk-test-secret',
        allowedUserIds: ['user_lugn_test'],
        allowAnyUser: false,
      },
      engine,
      capabilities: new CapabilityRegistry(engine),
      integrations: () => ({ home_assistant: 'connected' }),
    });
    await server.start();

    const baseUrl = await startTestProxy(port, (testProxy) => {
      proxy = testProxy;
    });
    const proxyOrigin = 'https://brunocam.local:8443';
    const proxyHeaders = {};
    const authConfig = await fetch(`${baseUrl}/ui/api/auth-config`, {
      headers: proxyHeaders,
    });
    expect(authConfig.status).toBe(200);
    expect(await authConfig.json()).toEqual({
      provider: 'clerk',
      publishableKey,
    });

    const badOrigin = await fetch(`${baseUrl}/ui/api/session`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        'X-Test-Proxy-Origin': 'https://brunocam.local.attacker:8443',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sessionToken: 'valid-clerk-test-session' }),
    });
    expect(badOrigin.status).toBe(403);
    expect(clerkBackend.verifyToken).not.toHaveBeenCalled();

    const login = await fetch(`${baseUrl}/ui/api/session`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        'X-Test-Proxy-Origin': proxyOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sessionToken: 'valid-clerk-test-session' }),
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

    const unauthenticatedApi = await fetch(`${baseUrl}/state`, {
      headers: proxyHeaders,
    });
    expect(unauthenticatedApi.status).toBe(401);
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
    const port = await findAvailablePort();
    server = new LugnHttpServer({
      host: '127.0.0.1',
      port,
      bearerToken: 'panel-scene-token',
      engine,
      capabilities: new CapabilityRegistry(engine),
      integrations: () => ({}),
    });
    await server.start();
    const base = `http://127.0.0.1:${port}`;
    const login = await fetch(`${base}/ui/api/session`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'panel-scene-token' }),
    });
    const { csrfToken } = (await login.json()) as { csrfToken: string };
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const invoke = async (capability: string, input: unknown) => {
      const answer = fetch(`${base}/ui/api/capabilities/${capability}`, {
        method: 'POST',
        headers: {
          Origin: base,
          Cookie: cookie,
          'X-Lugn-CSRF': csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ input }),
      });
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
    const port = await findAvailablePort();
    const clock = new FakeClock(1_800_000_000_000);
    const adapter = new SimulatedLightingAdapter(clock);
    engine = new LugnEngine(clock, {
      deviceIds: ['lighting.ceiling'],
      scenes: [],
      adapter,
    });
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
    server = new LugnHttpServer({
      host: '127.0.0.1',
      port,
      bearerToken: 'panel-stream-token',
      engine,
      capabilities: new CapabilityRegistry(engine),
      integrations: () => ({ home_assistant: 'connected' }),
    });
    await server.start();
    const base = `http://127.0.0.1:${port}`;
    const login = await fetch(`${base}/ui/api/session`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'panel-stream-token' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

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
        headers: { Authorization: 'Bearer panel-stream-token' },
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
    expect(
      overview.state.computer.devices.desktop.observed.media[0],
    ).not.toHaveProperty('artwork');
    expect(
      overview.state.computer.devices.desktop.observed.media[0].title,
    ).toBe('A track');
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
    const port = await findAvailablePort();
    engine = new LugnEngine(new FakeClock(), { deviceIds: [], scenes: [] });
    server = new LugnHttpServer({
      host: '127.0.0.1',
      port,
      bearerToken: 'asset-test',
      engine,
      capabilities: new CapabilityRegistry(engine),
      integrations: () => ({}),
    });
    await server.start();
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

async function findAvailablePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    probe.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

async function startTestProxy(
  backendPort: number,
  onStarted: (proxy: HttpServer) => void,
): Promise<string> {
  const proxy = createHttpServer((incoming, outgoing) => {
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
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  onStarted(proxy);
  return `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
}

async function sendRawRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<number> {
  return await new Promise((resolve, reject) => {
    const request = httpRequest(
      { hostname: '127.0.0.1', port, path, headers },
      (response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode ?? 0));
      },
    );
    request.once('error', reject);
    request.end();
  });
}

async function closeServer(server?: HttpServer): Promise<void> {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
