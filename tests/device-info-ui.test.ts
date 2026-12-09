import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

class Element {
  hidden = false;
  className = '';
  textContent = '';
  dataset: Record<string, string> = {};
  children: Element[] = [];
  constructor(readonly tag = 'div') {}
  append(...children: Element[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = [...children];
  }
  /** All text below this element, one entry per element with text. */
  texts(): string[] {
    return [
      ...(this.textContent ? [this.textContent] : []),
      ...this.children.flatMap((child) => child.texts()),
    ];
  }
}

function setup() {
  const section = new Element('section');
  section.hidden = true;
  const list = new Element();
  const elements: Record<string, Element> = {
    'device-info-section': section,
    'device-info-list': list,
  };
  let overview: unknown = null;
  const renderers: Array<() => void> = [];
  const context = createContext({
    window: { lugnPanel: { overview: () => overview } },
    document: {
      getElementById: (id: string) => elements[id] ?? null,
      createElement: (tag: string) => new Element(tag),
      addEventListener: (type: string, handler: () => void) => {
        if (type === 'lugn:render') renderers.push(handler);
      },
    },
    Date,
    Math,
    Object,
  });
  runInContext(
    readFileSync(new URL('../web/panel-kit.js', import.meta.url), 'utf8'),
    context,
  );
  runInContext(
    readFileSync(new URL('../web/device-info.js', import.meta.url), 'utf8'),
    context,
  );
  return {
    section,
    list,
    show(next: unknown) {
      overview = next;
      for (const render of renderers) render();
    },
  };
}

const info = {
  kind: 'lb100',
  deviceId: 'lighting.cleverio_bar',
  host: '192.0.2.137',
  reachable: true,
  lastSeenAt: Date.parse('2026-12-08T11:00:00Z'),
  firmware: '0.1.19',
  uptimeS: 90_061,
  bootId: 1,
  resetReason: 0,
  rssiDbm: -40,
  confirmed: true,
  temperatureC: 39.4,
  temperatureMaxC: 41.2,
  thermalState: 0,
  thermalScalePermille: 1000,
  infoAt: Date.parse('2026-12-08T11:00:00Z'),
};

describe('device info panel', () => {
  it('stays hidden without device details', () => {
    const ui = setup();
    ui.show({});
    expect(ui.section.hidden).toBe(true);
  });

  it('shows firmware, uptime, signal, temperature and the thermal state', () => {
    const ui = setup();
    ui.show({ deviceInfo: { [info.deviceId]: info } });
    expect(ui.section.hidden).toBe(false);
    const texts = ui.list.texts();
    expect(texts).toEqual(
      expect.arrayContaining([
        'Cleverio bar',
        'Svarar',
        'Normal temperatur',
        '0.1.19',
        '1 d 1 h',
        '-40 dBm (starkt)',
        '39.4 °C (högst 41.2 °C sedan start)',
        '192.0.2.137',
      ]),
    );
  });

  it('warns about heat and a lost strip, and skips what older firmware lacks', () => {
    const ui = setup();
    ui.show({
      deviceInfo: {
        [info.deviceId]: {
          ...info,
          reachable: false,
          thermalState: 1,
          temperatureMaxC: null,
          rssiDbm: null,
          uptimeS: null,
        },
      },
    });
    const texts = ui.list.texts();
    expect(texts).toEqual(
      expect.arrayContaining([
        'Svarar inte',
        'Varm: ljuset är dämpat',
        '39.4 °C',
      ]),
    );
    expect(texts.some((text) => text.includes('dBm'))).toBe(false);
    expect(texts).not.toContain('Igång');
  });
});
