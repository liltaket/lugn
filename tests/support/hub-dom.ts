import { vi } from 'vitest';

/**
 * The small DOM surface `src/ui/display.js` needs, for tests that run the
 * real, unmodified script in a vm context.
 */
export type HubListener = (event?: {
  target?: HubElement;
  pointerId?: number;
  key?: string;
  shiftKey?: boolean;
  preventDefault?: () => void;
}) => void;

export class HubElement {
  textContent = '';
  innerHTML = '';
  className = '';
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  checked = false;
  value = '';
  children: HubElement[] = [];
  parentElement: HubElement | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, HubListener>();
  classList = {
    contains: (name: string) => this.className.split(' ').includes(name),
    add: (...names: string[]) => {
      for (const name of names)
        if (!this.classList.contains(name))
          this.className = `${this.className} ${name}`.trim();
    },
    remove: (...names: string[]) => {
      this.className = this.className
        .split(' ')
        .filter((name) => name && !names.includes(name))
        .join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const on = force ?? !this.classList.contains(name);
      if (on) this.classList.add(name);
      else this.classList.remove(name);
      return on;
    },
  };
  /** A style declaration that remembers custom properties (set per test). */
  withStyle(): this {
    const values = new Map<string, string>();
    (this as unknown as { style: unknown }).style = {
      values,
      setProperty: (name: string, value: string) => values.set(name, value),
      removeProperty: (name: string) => values.delete(name),
    };
    return this;
  }
  prepend(...children: HubElement[]): void {
    for (const child of children) child.remove();
    this.children.unshift(...children);
    for (const child of children) child.parentElement = this;
  }
  get firstElementChild(): HubElement | undefined {
    return this.children[0];
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  getAttribute(name: string): string | undefined {
    return this.attributes.get(name);
  }
  append(...children: HubElement[]): void {
    for (const child of children) {
      child.remove();
      child.parentElement = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children: HubElement[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.append(...children);
  }
  remove(): void {
    if (this.parentElement)
      this.parentElement.children = this.parentElement.children.filter(
        (item) => item !== this,
      );
    this.parentElement = null;
  }
  contains(element: HubElement): boolean {
    return (
      this === element || this.children.some((item) => item.contains(element))
    );
  }
  closest(selector: string): HubElement | undefined {
    return selector === 'button[data-scene]' && this.dataset['scene']
      ? this
      : this.parentElement?.closest(selector);
  }
  /** Finds a descendant by class name (`.name`). */
  querySelector(selector: string): HubElement | undefined {
    return (
      this.children.find(
        (item) => item.className === selector.replace(/^\./, ''),
      ) ??
      this.children.map((item) => item.querySelector(selector)).find(Boolean)
    );
  }
  addEventListener(name: string, fn: HubListener): void {
    this.listeners.set(name, fn);
  }
  focus = vi.fn();
  click(): void {
    if (!this.disabled) this.bubble({ target: this });
  }
  private bubble(event: { target: HubElement }): void {
    this.listeners.get('click')?.(event);
    this.parentElement?.bubble(event);
  }
}

/**
 * The Hub page's elements by selector, created on first use, with the
 * music preset row laid out as in display.html.
 */
export function hubElements(create: () => HubElement = () => new HubElement()) {
  const elements = new Map<string, HubElement>();
  const get = (selector: string): HubElement => {
    let element = elements.get(selector);
    if (!element) elements.set(selector, (element = create()));
    return element;
  };
  get('#music-presets').append(
    get('#music-preset-dj'),
    get('#music-preset-optical'),
    get('#music-details-button'),
  );
  return get;
}

/** An EventSource stand-in; every opened stream lands in `streams`. */
export function hubEventSources() {
  const streams: FakeEventSource[] = [];
  class FakeEventSource {
    onmessage?:
      ((event: { data: string; lastEventId?: string }) => void) | null;
    onerror?: (() => void) | null;
    closed = false;
    constructor(readonly url: string) {
      streams.push(this);
    }
    // Named events (the dial's); the tests here send none.
    addEventListener() {}
    close() {
      this.closed = true;
    }
    emit(value: unknown, lastEventId = '') {
      this.onmessage?.({ data: JSON.stringify(value), lastEventId });
    }
    fail() {
      this.onerror?.();
    }
  }
  return { streams, EventSource: FakeEventSource };
}
