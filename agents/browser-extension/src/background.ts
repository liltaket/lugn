import { BrowserContextPublisher, type WindowSnapshot } from './publisher.js';
import type { MediaReport } from './model.js';

/** Thin wiring of the browser's events to the publisher; the logic is in publisher.ts. */
const HOST = 'lugn_browser_host';

/** The name the desktop agent matches against the focused window: "zen", "firefox". */
async function browserName(): Promise<string> {
  try {
    const info = await browser.runtime.getBrowserInfo();
    // Zen reports itself as Firefox, with its own version next to it.
    const name = (info.zen ? 'zen' : info.name)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .slice(0, 24);
    return /^[a-z0-9_-]{1,24}$/.test(name) ? name : 'firefox';
  } catch {
    return 'firefox';
  }
}

let name = 'firefox';
const publisher = new BrowserContextPublisher({
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as number),
  connect: () => browser.runtime.connectNative(HOST),
  extensionVersion: browser.runtime.getManifest().version,
  get browserName() {
    return name;
  },
  queryWindows: async (): Promise<readonly WindowSnapshot[]> => {
    // Windows and tabs are asked for separately: Zen answers `populate: true`
    // with empty tab lists.
    const [windows, tabs] = await Promise.all([
      browser.windows.getAll(),
      browser.tabs.query({}),
    ]);
    return windows.flatMap((window) =>
      window.id === undefined || window.incognito
        ? []
        : [
            {
              id: window.id,
              focused: window.focused,
              state: window.state ?? 'normal',
              tabs: tabs.flatMap((tab) =>
                tab.id === undefined || tab.windowId !== window.id
                  ? []
                  : [
                      {
                        id: tab.id,
                        active: tab.active,
                        audible: tab.audible ?? false,
                        url: tab.url,
                      },
                    ],
              ),
            },
          ],
    );
  },
});

browser.tabs.onActivated.addListener(({ tabId }) =>
  publisher.noteTabActivated(tabId),
);
browser.tabs.onUpdated.addListener(
  (tabId, change) => {
    if (change.url !== undefined) publisher.noteUrl(tabId);
    else publisher.noteChange();
  },
  { properties: ['url', 'audible', 'status'] },
);
browser.tabs.onRemoved.addListener((tabId) => publisher.noteTabRemoved(tabId));
browser.tabs.onCreated.addListener(() => publisher.noteChange());
browser.windows.onFocusChanged.addListener((id) => publisher.noteFocus(id));
browser.windows.onCreated.addListener(() => publisher.noteChange());
browser.windows.onRemoved.addListener(() => publisher.noteChange());
// A single-page site (YouTube) changes address without loading a page.
browser.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId === 0) publisher.noteUrl(details.tabId);
});
browser.runtime.onMessage.addListener((message: unknown, sender) => {
  const tabId = sender.tab?.id;
  if (tabId === undefined || sender.tab?.incognito) return;
  const body = message as { t?: unknown; media?: MediaReport | null };
  if (body.t === 'lugn-media') publisher.noteMedia(tabId, body.media ?? null);
});

// Listeners above are registered synchronously, as an event page requires; the
// connection starts once the browser has said what it is called.
void browserName().then((resolved) => {
  name = resolved;
  publisher.start();
});
// A restarted background page asks the open video pages what their players do.
void browser.tabs.query({}).then((tabs) => {
  for (const tab of tabs)
    if (tab.id !== undefined)
      browser.tabs
        .sendMessage(tab.id, { t: 'lugn-resync' })
        .catch(() => undefined);
});
