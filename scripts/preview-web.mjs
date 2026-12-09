/** Loopback-only, in-memory UI fixture. Imports no runtime, config, adapters or device clients. */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { lightingFeedbackMatches } from '../src/core/lighting-feedback.ts';
import { defaultMusicVolumeSettings } from '../src/core/music-volume-settings.ts';

export function webFixtureSnapshot() {
  const now = Date.UTC(2026, 9, 21, 20, 15);
  return {
    instanceId: 'web-fixture-only',
    deliveryRevision: 1,
    presetsEnabled: true,
    musicSettingsEnabled: true,
    musicSettings: structuredClone(defaultMusicVolumeSettings),
    musicSettingsDefaults: structuredClone(defaultMusicVolumeSettings),
    musicVolumePolicies: {},
    cameraDashboard: {
      generation: 'c1',
      settings: {
        enabled: true,
        automaticEnabled: false,
        durationSeconds: 30,
        cameras: { entrance: true },
        triggers: { person: false },
        viewers: ['web'],
      },
      definitions: [
        { id: 'entrance', name: 'Entré', enabled: true, available: true },
      ],
      triggers: [
        {
          id: 'person',
          name: 'Person vid entrén',
          cameraId: 'entrance',
          kind: 'state',
          enabled: false,
        },
      ],
      active: null,
    },
    health: {
      status: 'ok',
      integrations: {
        home_assistant: 'not_configured',
        mqtt: 'not_configured',
      },
    },
    scenes: [
      {
        id: 'scene.soft_light',
        name: 'Mysljus',
        canEdit: true,
        lighting: {
          'lighting.bed': { power: true, brightness: 25 },
          'lighting.desk': { power: false },
        },
      },
      {
        id: 'scene.focus_light',
        name: 'Fokus',
        canEdit: true,
        lighting: { 'lighting.desk': { power: true, brightness: 70 } },
      },
      {
        id: 'scene.everyday_light',
        name: 'Vardagsljus',
        canEdit: true,
        lighting: {
          'lighting.bed': { power: true, brightness: 60 },
          'lighting.desk': { power: true, brightness: 60 },
        },
      },
      {
        id: 'scene.movie_light',
        name: 'Filmkväll',
        canEdit: true,
        lighting: {
          'lighting.bed': { power: true, brightness: 10 },
          'lighting.desk': { power: false },
        },
      },
      {
        id: 'scene.all_off',
        name: 'Helt släckt',
        canEdit: false,
        lighting: {
          'lighting.bed': { power: false },
          'lighting.desk': { power: false },
        },
      },
    ],
    state: {
      revision: 1,
      updatedAt: now,
      presence: { state: 'occupied', personCount: 1 },
      lighting: {
        currentScene: 'scene.soft_light',
        devices: Object.fromEntries(
          ['bed', 'desk'].map((name) => [
            `lighting.${name}`,
            {
              availability: 'available',
              observed: { power: true, brightness: 25, colorTemperature: 2400 },
              effectiveDesired: {
                power: true,
                brightness: 25,
                colorTemperature: 2400,
              },
              ownership: {},
            },
          ]),
        ),
      },
      music: {
        devices: {
          'music.room': {
            availability: 'available',
            observedAt: now,
            observed: {
              playback: 'paused',
              title: 'Kväll i rummet',
              source: 'Optical',
              volume: 0.3,
            },
            allowedSources: ['Optical', 'Spotify'],
            requested: {},
          },
        },
        commands: [],
        fades: {},
      },
      computer: {
        devices: {
          'computer.desk': {
            availability: 'unavailable',
            freshness: 'stale',
            observed: {},
          },
        },
        displays: {
          'computer.desk': {
            deviceId: 'computer.desk',
            enabled: true,
            control: 'available',
            desired: 'on',
            inhibited: null,
            lastRequest: {
              action: 'off',
              outcome: 'applied',
              at: Date.now() - 12 * 60000,
            },
            observed: { power: 'on', inputIdle: true, changedAt: null },
            idleSleep: {
              inactiveSince: Date.now() - 2 * 60000,
              dueAt: Date.now() + 28 * 60000,
              heldBy: null,
            },
            problem: null,
            nextAttemptAt: null,
            evidence: null,
          },
        },
      },
    },
    duolingo: {
      version: 1,
      enabled: true,
      source: 'duolingo',
      status: 'pending',
      streak: 312,
      checkedAt: now - 120_000,
      error: null,
      gate: 'ready',
      stage: 2,
      nudge: null,
      nextAt: now + 30 * 60_000,
      snoozedUntil: null,
      dismissedToday: false,
      window: { from: '20:00', until: '24:00' },
      light: {
        target: 'lighting.cleverio_bar',
        state: 'skipped',
        reason: 'adjusted',
      },
    },
    displayPower: {
      version: 1,
      generation: '11111111-1111-4111-8111-111111111111',
      computers: {
        'computer.desk': {
          settings: {
            enabled: true,
            offAfterEmptyMs: 120000,
            ensureOffWhenAway: true,
            wakeOnEntry: true,
            wakeInQuietHours: false,
            quietWakeMaxAbsenceMs: 1200000,
            inhibitOnActivity: true,
            activeInhibitMaxMs: 1800000,
            idleSleepAfterMs: 1800000,
            ignoreIdleBlockers: ['T3 Code'],
          },
          defaults: {
            enabled: true,
            offAfterEmptyMs: 120000,
            ensureOffWhenAway: true,
            wakeOnEntry: true,
            wakeInQuietHours: false,
            quietWakeMaxAbsenceMs: 1200000,
            inhibitOnActivity: true,
            activeInhibitMaxMs: 1800000,
            idleSleepAfterMs: 1800000,
            ignoreIdleBlockers: ['T3 Code'],
          },
          customized: false,
        },
      },
    },
    routines: {
      version: 1,
      generation: 'r1',
      definitions: [
        {
          id: 'night',
          name: 'God natt',
          kind: 'good_night',
          enabled: false,
          schedule: { time: '22:30', weekdays: [1, 2, 3, 4, 5, 6, 7] },
          steps: [
            { type: 'scene', sceneId: 'scene.soft_light' },
            {
              type: 'light',
              targets: ['lighting.bed', 'lighting.desk'],
              brightness: 0,
              durationMs: 600000,
            },
          ],
        },
      ],
      runs: [],
      next: [],
    },
    intelligence: {
      generation: 'i1',
      settings: {
        version: 1,
        optical: {
          enabled: false,
          mode: 'suggest',
          deviceId: 'computer.desk',
          target: 'music.room',
          source: 'Optical',
          stabilityMs: 30000,
          cooldownMs: 300000,
          allowedActivities: ['gaming', 'media'],
          respectManual: true,
        },
        suggestions: {
          enabled: false,
          cooldownMs: 600000,
          sceneMappings: { gaming: 'scene.focus_light' },
        },
      },
      suggestions: [],
      optical: [
        {
          deviceId: 'computer.desk',
          status: 'suppressed',
          reason: 'Optical är avstängt. Inga aktuella datorrapporter.',
          evidence: { fresh: false, audible: 'unknown' },
        },
      ],
    },
    artwork: { 'music.room': { status: 'missing', url: null, source: null } },
  };
}

export function createWebFixture() {
  let snapshot = webFixtureSnapshot();
  let revision = 1;
  const requests = [];
  const events = new Set();
  const sendEvents = () => {
    snapshot.deliveryRevision += 1;
    snapshot.state.revision += 1;
    for (const stream of events)
      stream.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (value, status = 200) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(value));
    };
    if (req.method === 'GET' && url.pathname === '/ui/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
      });
      res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
      events.add(res);
      req.on('close', () => events.delete(res));
      return;
    }
    if (req.method === 'GET') {
      const data = {
        '/ui/api/auth-config': { provider: 'token' },
        // LUGN_FIXTURE_LOGIN=1 shows the sign-in screen instead.
        '/ui/api/session': {
          authenticated: process.env.LUGN_FIXTURE_LOGIN !== '1',
          tokenRequired: process.env.LUGN_FIXTURE_LOGIN === '1',
          csrfToken: 'fixture-csrf',
        },
        '/ui/api/overview': snapshot,
        '/ui/api/routines': snapshot.routines,
      }[url.pathname];
      if (data) return json(data);
      const asset = {
        '/': 'index.html',
        '/ui/': 'index.html',
        '/ui/index.html': 'index.html',
        '/ui/styles.css': 'styles.css',
        '/ui/app.js': 'app.js',
        '/ui/panel-kit.js': 'panel-kit.js',
        '/ui/display-power.js': 'display-power.js',
        '/ui/duolingo.js': 'duolingo.js',
        '/ui/fonts/familjen-grotesk.woff2': 'fonts/familjen-grotesk.woff2',
        '/ui/fonts/newsreader.woff2': 'fonts/newsreader.woff2',
        '/ui/manifest.webmanifest': 'manifest.webmanifest',
        '/ui/sw.js': 'sw.js',
        '/ui/offline.html': 'offline.html',
        '/ui/icons/mark-128.png': 'icons/mark-128.png',
        '/ui/icons/icon-192.png': 'icons/icon-192.png',
        '/ui/icons/icon-512.png': 'icons/icon-512.png',
        '/ui/icons/maskable-512.png': 'icons/maskable-512.png',
        '/ui/icons/apple-touch-icon.png': 'icons/apple-touch-icon.png',
        '/ui/icons/favicon-32.png': 'icons/favicon-32.png',
      }[url.pathname];
      const binary = {
        woff2: 'font/woff2',
        png: 'image/png',
        webmanifest: 'application/manifest+json',
      }[asset?.split('.').pop()];
      if (binary) {
        res.writeHead(200, {
          'content-type': binary,
          'cache-control': 'no-store',
        });
        res.end(await readFile(new URL(`../web/${asset}`, import.meta.url)));
        return;
      }
      if (asset) {
        res.writeHead(200, {
          'content-type': asset.endsWith('.css')
            ? 'text/css'
            : asset.endsWith('.js')
              ? 'text/javascript'
              : 'text/html',
          'cache-control': 'no-store',
        });
        const content = await readFile(
          new URL(`../web/${asset}`, import.meta.url),
          'utf8',
        );
        res.end(
          asset === 'app.js'
            ? `const lightingFeedbackMatches = ${lightingFeedbackMatches.toString()};\n${content}`
            : content,
        );
        return;
      }
      return json({ error: 'fixture_route_missing' }, 404);
    }
    if (req.method !== 'POST') return json({ error: 'fixture_method' }, 405);
    if (req.headers['x-lugn-csrf'] !== 'fixture-csrf')
      return json({ error: 'csrf_failed' }, 403);
    let body;
    try {
      let text = '';
      for await (const part of req) {
        text += part;
        if (text.length > 100000) throw new Error('size');
      }
      body = JSON.parse(text || '{}');
    } catch {
      return json({ error: 'invalid_json' }, 400);
    }
    requests.push({ path: url.pathname, body });
    // Test-only mutation stays in memory and broadcasts through the real UI SSE path.
    if (url.pathname === '/__fixture') {
      if (body.snapshot) snapshot = body.snapshot;
      if (body.suggestions)
        snapshot.intelligence.suggestions = body.suggestions;
      if (body.runs) snapshot.routines.runs = body.runs;
      if (body.staged) {
        delete snapshot.routines;
        delete snapshot.intelligence;
      }
      sendEvents();
      return json({ ok: true });
    }
    if (url.pathname === '/ui/api/routines/preview') {
      let atMs = 0;
      const timeline = body.definition.steps.map((step) => {
        const entry = {
          atMs,
          label: {
            scene: 'Välj ljusscen',
            light: 'Dimma lampor',
            volume: 'Ändra volym',
            delay: 'Vänta',
            playback: 'Ändra uppspelning',
            source: 'Välj källa',
            preset: 'Välj musikpreset',
            condition: 'Pröva villkor',
          }[step.type],
        };
        atMs += step.durationMs ?? 0;
        return entry;
      });
      return json({
        timeline,
        durationMs: atMs,
        warnings: body.definition.enabled ? [] : ['Rutinen är avstängd.'],
      });
    }
    if (
      url.pathname === '/ui/api/routines/save' ||
      url.pathname === '/ui/api/routines/delete'
    ) {
      if (body.expectedGeneration !== snapshot.routines.generation)
        return json({ error: 'generation_conflict' }, 409);
      if (body.definition)
        snapshot.routines.definitions = [
          ...snapshot.routines.definitions.filter(
            (item) => item.id !== body.definition.id,
          ),
          body.definition,
        ];
      else
        snapshot.routines.definitions = snapshot.routines.definitions.filter(
          (item) => item.id !== body.id,
        );
      snapshot.routines.generation = `r${++revision}`;
      snapshot.routines.next = snapshot.routines.definitions
        .filter((item) => item.enabled && item.schedule)
        .map((item) => ({
          routineId: item.id,
          at: Date.UTC(2026, 9, 21, 20, 30),
        }));
      sendEvents();
      return json(snapshot.routines);
    }
    if (url.pathname === '/ui/api/routines/action') {
      if (body.action === 'start') {
        const definition = snapshot.routines.definitions.find(
          (item) => item.id === body.id,
        );
        if (!definition?.enabled) return json({ error: 'disabled' }, 409);
        snapshot.routines.runs.push({
          id: `run-${++revision}`,
          routineId: body.id,
          status: 'running',
          stepIndex: 0,
          startedAt: 0,
          updatedAt: 0,
          reason: null,
        });
      } else if (body.action === 'cancel') {
        for (const run of snapshot.routines.runs)
          if (run.routineId === body.id && run.status === 'running')
            run.status = 'cancelled';
      } else if (body.action === 'skip')
        snapshot.routines.next = snapshot.routines.next.filter(
          (item) => item.routineId !== body.id,
        );
      sendEvents();
      return json(snapshot.routines);
    }
    if (url.pathname === '/ui/api/intelligence/settings') {
      if (body.expectedGeneration !== snapshot.intelligence.generation)
        return json({ error: 'generation_conflict' }, 409);
      snapshot.intelligence.settings = body.settings;
      snapshot.intelligence.generation = `i${++revision}`;
      sendEvents();
      return json(snapshot.intelligence);
    }
    if (url.pathname === '/ui/api/display/settings') {
      const display = snapshot.displayPower;
      const entry = display.computers[body.deviceId];
      if (!entry) return json({ error: 'display_computer_unknown' }, 404);
      if (body.expectedGeneration !== display.generation)
        return json({ error: 'display_settings_changed' }, 409);
      entry.settings = body.settings ?? structuredClone(entry.defaults);
      entry.customized =
        JSON.stringify(entry.settings) !== JSON.stringify(entry.defaults);
      display.generation = `${String(++revision).padStart(8, '0')}-1111-4111-8111-111111111111`;
      snapshot.state.computer.displays[body.deviceId].enabled =
        entry.settings.enabled;
      sendEvents();
      return json(display);
    }
    if (url.pathname === '/ui/api/duolingo/action') {
      const duo = snapshot.duolingo;
      const at = Date.now();
      if (body.action === 'enable') duo.enabled = body.value === true;
      else if (body.action === 'check') {
        duo.status = 'done';
        duo.checkedAt = at;
        duo.nudge = null;
      } else if (body.action === 'test')
        duo.nudge = {
          id: 1,
          stage: body.stage ?? 1,
          title: 'Duo undrar lite',
          message: 'Fem minuter. Kortare än att välja en film.',
          startedAt: at,
          until: at + 20_000,
          test: true,
        };
      else if (body.action === 'stop') duo.nudge = null;
      else if (body.action === 'resume') {
        duo.snoozedUntil = null;
        duo.dismissedToday = false;
      }
      sendEvents();
      return json({ duolingo: duo });
    }
    if (url.pathname === '/ui/api/intelligence/suggestion') {
      snapshot.intelligence.suggestions =
        snapshot.intelligence.suggestions.filter((item) => item.id !== body.id);
      sendEvents();
      return json(snapshot.intelligence);
    }
    // No capability/device routes: the fixture cannot forward or issue commands.
    return json(
      {
        error: 'fixture_route_missing',
        message: 'Den här kontrollen simuleras inte i webbfixturen.',
      },
      404,
    );
  });
  return {
    server,
    requests,
    snapshot: () => structuredClone(snapshot),
    close: async () => {
      for (const stream of events) stream.end();
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fixture = createWebFixture();
  fixture.server.listen(Number(process.argv[2] ?? 8799), '127.0.0.1', () =>
    console.log(
      `Simulated web UI only: http://127.0.0.1:${fixture.server.address().port}/ui/`,
    ),
  );
}
