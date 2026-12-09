import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PanelElement } from './support/panel-dom.js';

function computerPanel() {
  const source = readFileSync(
    new URL('../web/app.js', import.meta.url),
    'utf8',
  );
  const functions = [
    ...source.matchAll(/^(?:async )?function \w+\([\s\S]*?^\}/gm),
  ]
    .map(([fn]) => fn)
    .join('\n');
  const elements = new Map<string, PanelElement>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new PanelElement());
    return elements.get(id)!;
  };
  const context = createContext({
    document: { createElement: (tag: string) => new PanelElement(tag) },
    computerSection: get('computer-section'),
    computerList: get('computer-list'),
  });
  runInContext(
    `function node(tag, className, text) {
       const result = document.createElement(tag);
       if (className) result.className = className;
       if (text !== undefined) result.textContent = text;
       return result;
     }
     ${functions}`,
    context,
  );
  return {
    section: get('computer-section'),
    list: get('computer-list'),
    render: (devices: Record<string, unknown>, unavailable?: boolean) =>
      (context['renderComputers'] as (...args: unknown[]) => void)(
        devices,
        unavailable,
      ),
    /** The first computer row. */
    row: () => get('computer-list').children[0]!,
  };
}

function observation(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: 'desktop-main',
    availability: 'online',
    freshness: 'fresh',
    reason: 'live',
    observedAt: 1_800_000_000_000,
    receivedAt: 1_800_000_000_000,
    sessionId: 'session-1',
    sequence: 2,
    observed: {
      networkOnline: true,
      locked: false,
      idle: false,
      activeApplication: {
        id: 'org.mozilla.firefox',
        resourceClass: 'browser',
      },
      fullscreen: false,
      audio: { playing: false, applications: [], roles: [] },
      media: [
        {
          player: 'mpv',
          identity: null,
          desktopEntry: 'mpv.desktop',
          playback: 'paused',
          title: 'Film',
          artists: ['Artist'],
          album: 'Soundtrack',
          contentType: 'video',
        },
      ],
    },
    activity: {
      classification: 'video',
      source: 'desktop-agent',
      basis: 'media playback',
    },
    lastEvent: null,
    ...overrides,
  };
}

const unknownReadings = {
  networkOnline: null,
  locked: null,
  idle: null,
  activeApplication: null,
  fullscreen: null,
  audio: null,
  media: null,
};

describe('computer dashboard observations', () => {
  it('hides and clears the panel when no computers are configured', () => {
    const ui = computerPanel();
    ui.render({ 'desktop-main': observation() });
    expect(ui.section.hidden).toBe(false);
    expect(ui.list.children).toHaveLength(1);

    ui.render({});
    expect(ui.section.hidden).toBe(true);
    expect(ui.list.children).toHaveLength(0);
  });

  it('shows physical readings separately from assessed activity and detail', () => {
    const ui = computerPanel();
    ui.render({ 'desktop-main': observation() });
    expect(ui.row().texts()).toEqual(
      expect.arrayContaining([
        'Online',
        'Aktuell',
        'Olåst',
        'Aktiv',
        'Ljud spelas inte',
        'Bedömd aktivitet',
        'Video',
        'org.mozilla.firefox',
        'Film',
        'Artist',
        'Pausad',
      ]),
    );
  });

  it('keeps unknown readings distinct from false readings', () => {
    const ui = computerPanel();
    ui.render({
      'desktop-main': observation({
        availability: 'unknown',
        freshness: 'unknown',
        observed: unknownReadings,
        activity: {
          classification: 'unknown',
          source: 'desktop-agent',
          basis: null,
        },
      }),
    });

    const content = ui.row().texts();
    expect(content).toEqual(
      expect.arrayContaining(['Anslutning okänd', 'Aktualitet okänd', 'Okänd']),
    );
    const primaryReadings = ui
      .row()
      .descendants()
      .find((element) => element.className === 'computer-readings')!;
    expect(
      primaryReadings.children.map((reading) => [
        reading.children[0]?.textContent,
        reading.children[1]?.textContent,
      ]),
    ).toEqual([
      ['Låsning', 'Okänt'],
      ['Datoraktivitet', 'Okänt'],
      ['Helskärm', 'Okänt'],
      ['Ljud', 'Okänt'],
    ]);
    for (const known of ['Olåst', 'Aktiv', 'Nej', 'Ljud spelas inte'])
      expect(content).not.toContain(known);
  });

  it('shows Swedish stale and disconnect reasons with unavailable fields cleared', () => {
    const ui = computerPanel();
    ui.render({
      'desktop-main': observation({
        availability: 'offline',
        freshness: 'stale',
        reason: 'offline',
        observed: unknownReadings,
      }),
    });

    const content = ui.row().texts();
    expect(content).toEqual(
      expect.arrayContaining([
        'Offline',
        'Föråldrad',
        'Datoragenten är offline.',
      ]),
    );
    for (const cleared of ['Olåst', 'Film', 'org.mozilla.firefox'])
      expect(content).not.toContain(cleared);
  });

  it('keeps expanded details open when a new overview rerenders the row', () => {
    const ui = computerPanel();
    ui.render({ 'desktop-main': observation() });
    const details = ui
      .row()
      .descendants()
      .find((element) => element.className === 'computer-details')!;
    details.open = true;

    ui.render({ 'desktop-main': observation({ sequence: 3 }) });
    const rerendered = ui.row().descendants();
    const nextDetails = rerendered.find(
      (element) => element.className === 'computer-details',
    )!;
    const summary = rerendered.find(
      (element) => element.tagName === 'summary',
    )!;
    expect(nextDetails.open).toBe(true);
    expect(summary.dataset['focusKey']).toBe('computer:desktop-main:details');
  });

  it('marks computer readings unknown while the dashboard has no live contact', () => {
    const ui = computerPanel();
    ui.render({ 'desktop-main': observation() }, true);

    const content = ui.row().texts();
    expect(content).toEqual(
      expect.arrayContaining([
        'Anslutning okänd',
        'Aktualitet okänd',
        'Ingen livekontakt med Lugn.',
        'Okänd',
      ]),
    );
    for (const live of ['Online', 'Aktuell', 'Olåst', 'Aktiv', 'Video'])
      expect(content).not.toContain(live);
  });

  it('renders untrusted application and media strings as text', () => {
    const ui = computerPanel();
    const attack = '<img src=x onerror=alert(1)>';
    const data = observation();
    data.observed.activeApplication.id = attack;
    data.observed.media[0]!.title = attack;
    ui.render({ 'desktop-main': data });

    expect(ui.row().texts()).toContain(attack);
    expect(
      ui
        .row()
        .descendants()
        .some((element) => element.tagName === 'img'),
    ).toBe(false);
  });

  it.each([
    ['awaiting_state', 'Väntar på datorns första statusrapport.'],
    ['retained', 'Sparad rapport mottagen; väntar på en aktuell rapport.'],
    ['stale', 'Ingen ny rapport har kommit in i tid.'],
    ['offline', 'Datoragenten är offline.'],
    ['malformed', 'Datorns senaste rapport kunde inte läsas.'],
    ['stopped', 'Mottagningen av datorstatus har stoppats.'],
  ])('translates the %s status reason', (reason, label) => {
    const ui = computerPanel();
    ui.render({ 'desktop-main': observation({ reason }) });
    expect(ui.row().texts()).toContain(label);
  });
});
