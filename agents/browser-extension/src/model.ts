import {
  MAX_BACKGROUND,
  MAX_WINDOWS,
  type BackgroundWire,
  type MediaWire,
  type SnapshotWire,
  type TabWire,
  type WindowState,
  type WindowWire,
} from './protocol.js';
import { classifyUrl, type SiteClass } from './sites.js';

/** What the content script of a video page reports about its player. */
export type MediaReport = MediaWire & {
  /** `document.visibilityState === 'visible'` in that tab. */
  visible: boolean;
};

export type TabInput = {
  id: number;
  windowId: number;
  active: boolean;
  audible: boolean;
  /** Parsed and discarded by `classifyUrl`; never forwarded. */
  url: string | undefined;
  /** When the page address last changed (single-page navigations included). */
  pageAt: number | null;
  /** When this tab last became the active tab of its window. */
  activatedAt: number | null;
  media: MediaReport | null;
};

export type WindowInput = {
  id: number;
  focused: boolean;
  focusedAt: number | null;
  state: WindowState;
};

export type ModelInput = {
  now: number;
  seq: number;
  windows: readonly WindowInput[];
  tabs: readonly TabInput[];
};

const MEDIA_ORDER = {
  playing: 0,
  buffering: 1,
  loading: 2,
  paused: 3,
  ended: 4,
};

function tabWire(tab: TabInput, site: SiteClass): TabWire {
  return {
    category: site.category,
    site: site.site,
    page: site.page,
    page_at_ms: tab.pageAt,
    activated_at_ms: tab.activatedAt,
    audible: tab.audible,
    visible: tab.media ? tab.media.visible : true,
    media: tab.media ? mediaWire(tab.media) : null,
  };
}

function mediaWire(report: MediaReport): MediaWire {
  const { visible: _visible, ...wire } = report;
  void _visible;
  return wire;
}

/**
 * Builds the complete snapshot from what the browser knows. Active tabs of at
 * most eight windows are described in full; other tabs are reduced to category,
 * site, player state and whether they make sound.
 */
export function buildSnapshot(input: ModelInput): SnapshotWire {
  const windows: WindowWire[] = [];
  const shownTabs = new Set<number>();
  const sorted = [...input.windows].sort(
    (a, b) => Number(b.focused) - Number(a.focused) || a.id - b.id,
  );
  for (const window of sorted.slice(0, MAX_WINDOWS)) {
    const tab = input.tabs.find(
      (candidate) => candidate.windowId === window.id && candidate.active,
    );
    if (tab) shownTabs.add(tab.id);
    windows.push({
      focused: window.focused,
      focused_at_ms: window.focusedAt,
      state: window.state,
      tab: tab ? tabWire(tab, classifyUrl(tab.url)) : null,
    });
  }
  const background: BackgroundWire[] = [];
  for (const tab of input.tabs) {
    if (shownTabs.has(tab.id)) continue;
    const state = tab.media?.state ?? null;
    if (!tab.audible && state !== 'playing' && state !== 'buffering') continue;
    const site = classifyUrl(tab.url);
    background.push({
      category: site.category,
      site: site.site,
      state,
      audible: tab.audible,
    });
  }
  background.sort(
    (a, b) =>
      (a.state ? MEDIA_ORDER[a.state] : 9) -
      (b.state ? MEDIA_ORDER[b.state] : 9),
  );
  return {
    type: 'snapshot',
    protocol: 1,
    seq: input.seq,
    at_ms: input.now,
    focused: input.windows.some((window) => window.focused),
    windows,
    background: background.slice(0, MAX_BACKGROUND),
  };
}

/** The snapshot without the fields that change on every send, to detect real change. */
export function snapshotKey(snapshot: SnapshotWire): string {
  return JSON.stringify({ ...snapshot, seq: 0, at_ms: 0 });
}
