import type { Category, PageKind } from './sites.js';

/** The wire contract of `agents/linux/protocol/BROWSER.md`, browser to agent. */
export type WindowState = 'normal' | 'maximized' | 'fullscreen' | 'minimized';
export type MediaState =
  'loading' | 'playing' | 'paused' | 'buffering' | 'ended';

export type MediaWire = {
  state: MediaState;
  state_at_ms: number | null;
  changed_at_ms: number | null;
  fullscreen: boolean;
  ad: boolean;
  live: boolean;
  interaction_at_ms: number | null;
};

export type TabWire = {
  category: Category;
  site: string | null;
  page: PageKind | null;
  page_at_ms: number | null;
  activated_at_ms: number | null;
  audible: boolean;
  visible: boolean;
  media: MediaWire | null;
};

export type WindowWire = {
  focused: boolean;
  focused_at_ms: number | null;
  state: WindowState;
  tab: TabWire | null;
};

export type BackgroundWire = {
  category: Category;
  site: string | null;
  state: MediaState | null;
  audible: boolean;
};

export type SnapshotWire = {
  type: 'snapshot';
  protocol: 1;
  seq: number;
  at_ms: number;
  focused: boolean;
  windows: WindowWire[];
  background: BackgroundWire[];
};

export type HelloWire = {
  type: 'hello';
  protocol: 1;
  extension_version: string;
  browser: string;
};

export const MAX_WINDOWS = 8;
export const MAX_BACKGROUND = 6;
/** A snapshot is resent at least this often so the agent sees the browser is alive. */
export const KEEPALIVE_MS = 15_000;
/** Changes closer together than this are sent as one snapshot. */
export const COALESCE_MS = 250;
/** In-page interaction is reported at most this often; it is a coarse "still here". */
export const INTERACTION_REPORT_MS = 30_000;
