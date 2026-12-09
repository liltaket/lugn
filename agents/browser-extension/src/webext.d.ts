/** The few WebExtension APIs this extension uses; no `@types` dependency needed. */
declare namespace browser {
  namespace runtime {
    type Port = {
      postMessage(message: unknown): void;
      onMessage: { addListener(listener: (message: unknown) => void): void };
      onDisconnect: { addListener(listener: () => void): void };
      disconnect(): void;
    };
    type MessageSender = { tab?: tabs.Tab };
    function connectNative(application: string): Port;
    function getManifest(): { version: string };
    function getBrowserInfo(): Promise<{ name: string; zen?: unknown }>;
    function sendMessage(message: unknown): Promise<unknown>;
    const onMessage: {
      addListener(
        listener: (message: unknown, sender: MessageSender) => void,
      ): void;
    };
  }
  namespace tabs {
    type Tab = {
      id?: number;
      active: boolean;
      audible?: boolean;
      incognito: boolean;
      windowId?: number;
      url?: string;
    };
    function query(query: Record<string, never>): Promise<Tab[]>;
    function sendMessage(tabId: number, message: unknown): Promise<unknown>;
    const onActivated: {
      addListener(l: (info: { tabId: number }) => void): void;
    };
    const onUpdated: {
      addListener(
        l: (tabId: number, change: { url?: string }) => void,
        filter?: { properties: string[] },
      ): void;
    };
    const onRemoved: { addListener(l: (tabId: number) => void): void };
    const onCreated: { addListener(l: () => void): void };
  }
  namespace windows {
    type Window = {
      id?: number;
      focused: boolean;
      incognito: boolean;
      state?: 'normal' | 'maximized' | 'fullscreen' | 'minimized';
      tabs?: tabs.Tab[];
    };
    function getAll(): Promise<Window[]>;
    const onFocusChanged: { addListener(l: (id: number) => void): void };
    const onCreated: { addListener(l: () => void): void };
    const onRemoved: { addListener(l: () => void): void };
  }
  namespace webNavigation {
    const onHistoryStateUpdated: {
      addListener(
        l: (details: { tabId: number; frameId: number }) => void,
      ): void;
    };
  }
}
