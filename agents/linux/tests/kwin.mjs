// Exercise the actual bundled script with a tiny KWin signal harness.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
function signal() {
  const listeners = new Set();
  return {
    connect(fn) {
      listeners.add(fn);
    },
    disconnect(fn) {
      listeners.delete(fn);
    },
    emit(...args) {
      for (const fn of [...listeners]) fn(...args);
    },
    get size() {
      return listeners.size;
    },
  };
}
for (const modern of [true, false]) {
  const activation = signal();
  const window = {
    desktopFileName: 'org.kde.konsole',
    resourceClass: 'konsole',
    fullScreen: false,
    fullScreenChanged: signal(),
    desktopFileNameChanged: signal(),
    windowClassChanged: signal(),
  };
  const workspace = modern
    ? { activeWindow: window, windowActivated: activation }
    : { activeClient: window, clientActivated: activation };
  const reports = [];
  vm.runInNewContext(
    fs.readFileSync(
      path.join(import.meta.dirname, '../kwin/observe.js'),
      'utf8',
    ),
    { workspace, callDBus: (...args) => reports.push(args.slice(4)) },
  );
  assert.deepEqual(reports.at(-1), [true, 'org.kde.konsole', 'konsole', false]);
  for (let i = 0; i < 100; i++) activation.emit();
  assert.equal(window.fullScreenChanged.size, 1);
  window.fullScreen = true;
  window.fullScreenChanged.emit();
  assert.equal(reports.at(-1)[3], true);
  window.desktopFileName = 'example';
  window.desktopFileNameChanged.emit();
  assert.equal(reports.at(-1)[1], 'example');
  if (modern) workspace.activeWindow = null;
  else workspace.activeClient = null;
  activation.emit();
  assert.deepEqual(reports.at(-1), [false, '', '', false]);
  assert.equal(window.fullScreenChanged.size, 0);
  const count = reports.length;
  window.fullScreenChanged.emit();
  assert.equal(reports.length, count);
}

// Visible applications: only when the agent prepends the flag.
function geometry(x, y, width, height) {
  return { x, y, width, height };
}
function fakeWindow(name, frame, extra = {}) {
  return {
    desktopFileName: name,
    resourceClass: name,
    fullScreen: false,
    normalWindow: true,
    minimized: false,
    desktops: [],
    activities: [],
    frameGeometry: frame,
    minimizedChanged: signal(),
    frameGeometryChanged: signal(),
    fullScreenChanged: signal(),
    desktopsChanged: signal(),
    desktopFileNameChanged: signal(),
    windowClassChanged: signal(),
    ...extra,
  };
}
function visibleHarness(flag) {
  const output = { geometry: geometry(0, 0, 1920, 1080) };
  const game = fakeWindow('steam_app_620', geometry(0, 0, 1920, 1080), {
    output,
  });
  const zen = fakeWindow('zen', geometry(960, 0, 960, 1080), { output });
  const hidden = fakeWindow('hidden', geometry(0, 0, 400, 400), {
    output,
    minimized: true,
  });
  const panel = fakeWindow('plasmashell', geometry(0, 0, 1920, 40), {
    output,
    normalWindow: false,
  });
  const other = fakeWindow('elsewhere', geometry(0, 0, 800, 800), {
    output,
    desktops: [{ id: 'two' }],
  });
  const workspace = {
    activeWindow: zen,
    currentDesktop: { id: 'one' },
    windowList: () => [game, zen, hidden, panel, other],
    stackingOrder: [game, other, hidden, panel, zen],
    windowActivated: signal(),
    windowAdded: signal(),
    windowRemoved: signal(),
    stackingOrderChanged: signal(),
    currentDesktopChanged: signal(),
  };
  const calls = [];
  const prefix =
    flag === undefined ? '' : `var LUGN_VISIBLE_WINDOWS = ${flag};\n`;
  vm.runInNewContext(
    prefix +
      fs.readFileSync(
        path.join(import.meta.dirname, '../kwin/observe.js'),
        'utf8',
      ),
    {
      workspace,
      callDBus: (...args) => calls.push(args.slice(3)),
    },
  );
  return { workspace, calls, game, zen, output };
}
for (const flag of [undefined, false]) {
  const { calls, workspace, zen } = visibleHarness(flag);
  assert.equal(calls.filter((c) => c[0] === 'ObserveWindows').length, 0);
  assert.equal(workspace.stackingOrderChanged.size, 0);
  assert.equal(zen.frameGeometryChanged.size, 0);
}
{
  const { calls, workspace, game, zen } = visibleHarness(true);
  const sent = () => calls.filter((c) => c[0] === 'ObserveWindows');
  const last = () => JSON.parse(sent().at(-1)[1]);
  // Top of the stack first; minimized, non-normal and other-desktop windows are left out.
  assert.deepEqual(last(), [
    {
      app_id: 'zen',
      resource_class: 'zen',
      fullscreen: false,
      active: true,
      share_pct: 50,
      output: 0,
    },
    {
      app_id: 'steam_app_620',
      resource_class: 'steam_app_620',
      fullscreen: false,
      active: false,
      share_pct: 50,
      output: 0,
    },
  ]);
  const count = sent().length;
  // Nothing moved visibly: no further D-Bus call, however many signals fire.
  for (let i = 0; i < 50; i++) zen.frameGeometryChanged.emit();
  workspace.stackingOrderChanged.emit();
  assert.equal(sent().length, count);
  // The browser window grows to full width: the game is fully covered and drops out.
  zen.frameGeometry = geometry(0, 0, 1920, 1080);
  zen.frameGeometryChanged.emit();
  assert.deepEqual(
    last().map((w) => [w.app_id, w.share_pct]),
    [['zen', 100]],
  );
  // Minimizing the browser brings the game back at 100 %.
  zen.minimized = true;
  zen.minimizedChanged.emit();
  assert.deepEqual(
    last().map((w) => [w.app_id, w.share_pct]),
    [['steam_app_620', 100]],
  );
  // A removed window is forgotten and its signals disconnected.
  assert.equal(zen.frameGeometryChanged.size, 1);
  workspace.windowRemoved.emit(zen);
  assert.equal(zen.frameGeometryChanged.size, 0);
  assert.equal(game.frameGeometryChanged.size, 1);
}
console.log(
  'KWin bridge fixtures passed (Plasma 5 and 6 names, visible windows)',
);
