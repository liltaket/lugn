import { createContext, type Context } from 'node:vm';
import { vi } from 'vitest';
import { runBrowserScript } from './browser-script.js';

type Listener = (event: { preventDefault(): void }) => void;

/** Just enough of a DOM element for the control panel scripts in `web/`. */
export class PanelElement {
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  open = false;
  type = '';
  className = '';
  textContent = '';
  dataset: Record<string, string> = {};
  style = {};
  children: PanelElement[] = [];
  parent: PanelElement | undefined;
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  constructor(readonly tagName = 'div') {}
  append(...children: PanelElement[]) {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children: PanelElement[]) {
    this.children = [];
    this.append(...children);
  }
  get options() {
    return this.children;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  /** Runs the listeners, whether or not the element could be used. */
  fire(type: string) {
    for (const listener of this.listeners.get(type) ?? [])
      listener({ preventDefault() {} });
  }
  /** This element and everything below it. */
  descendants(): PanelElement[] {
    return [this, ...this.children.flatMap((child) => child.descendants())];
  }
  /** All text below this element, one entry per element with text. */
  texts(): string[] {
    return this.descendants()
      .map((element) => element.textContent)
      .filter(Boolean);
  }
  /** All text below this element, for readable assertions. */
  text(): string {
    return this.texts().join(' | ');
  }
}

/** A fetch mock that answers every request with `status` and a JSON body. */
export const respond = (status: number, body: unknown) =>
  vi.fn<typeof globalThis.fetch>(
    async () =>
      ({ ok: status < 400, status, json: async () => body }) as Response,
  );

/**
 * Loads a settings panel script (`web/display-power.js`, ...) against a fake
 * page whose elements appear on first lookup, with the panel's overview,
 * session token, refresh and confirm dialog faked.
 */
export function loadSettingsPanel<Overview>(
  script: string,
  initial: Overview | null,
) {
  const elements = new Map<string, PanelElement>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new PanelElement());
    return elements.get(id)!;
  };
  let overview = initial;
  const refresh = vi.fn(async () => undefined);
  const fetch = vi.fn<typeof globalThis.fetch>();
  const renderHandlers: Array<() => void> = [];
  const confirm = vi.fn(() => true);
  const context: Context = createContext({
    window: {
      lugnPanel: {
        overview: () => overview,
        csrfToken: () => 'csrf-token',
        refresh,
      },
      addEventListener: vi.fn(),
      setTimeout,
      clearTimeout,
      confirm,
    },
    document: {
      getElementById: get,
      createElement: () => new PanelElement(),
      addEventListener: (type: string, handler: () => void) => {
        if (type === 'lugn:render') renderHandlers.push(handler);
      },
    },
    fetch,
    AbortController,
    JSON,
    Date,
    Math,
    Number,
    Object,
    Set,
    RegExp,
  });
  runBrowserScript(context, 'web/panel-kit.js');
  runBrowserScript(context, script);
  return {
    get,
    fetch,
    refresh,
    confirm,
    setOverview(next: Overview | null) {
      overview = next;
      for (const handler of renderHandlers) handler();
    },
  };
}
