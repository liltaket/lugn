// Read-only KWin bridge: no shortcuts, timers, window mutations or input capture.
// Plasma 6 names with Plasma 5 compatibility for Kubuntu 22.04/24.04.
(function () {
  var modern = typeof workspace.activeWindow !== 'undefined';
  var active = null;
  function report() {
    var w = modern ? workspace.activeWindow : workspace.activeClient;
    callDBus(
      'org.lugn.LinuxAgent',
      '/org/lugn/LinuxAgent',
      'org.lugn.LinuxAgent',
      'ObserveWindow',
      !!w,
      w ? String(w.desktopFileName || '') : '',
      w ? String(w.resourceClass || '') : '',
      w ? !!w.fullScreen : false,
    );
  }
  function observe() {
    if (active) {
      try {
        active.fullScreenChanged.disconnect(report);
      } catch (error) {
        void error;
      }
      try {
        active.desktopFileNameChanged.disconnect(report);
      } catch (error) {
        void error;
      }
      try {
        active.windowClassChanged.disconnect(report);
      } catch (error) {
        void error;
      }
    }
    active = modern ? workspace.activeWindow : workspace.activeClient;
    if (active) {
      active.fullScreenChanged.connect(report);
      if (active.desktopFileNameChanged)
        active.desktopFileNameChanged.connect(report);
      if (active.windowClassChanged) active.windowClassChanged.connect(report);
    }
    report();
  }
  if (modern) workspace.windowActivated.connect(observe);
  else workspace.clientActivated.connect(observe);
  observe();

  // Visible applications: which windows are on screen and how much of its
  // output each one still shows. Only application IDs and percentages leave
  // this script, never captions. The agent adds the line below when it is
  // configured for it; without it this part does nothing at all.
  if (
    typeof LUGN_VISIBLE_WINDOWS === 'undefined' ||
    LUGN_VISIBLE_WINDOWS !== true
  )
    return;
  var COLUMNS = 16;
  var ROWS = 9;
  var MAXIMUM = 16;
  var SIGNALS = [
    'minimizedChanged',
    'frameGeometryChanged',
    'fullScreenChanged',
    'desktopsChanged',
    'desktopChanged',
    'activitiesChanged',
    'outputChanged',
    'screenChanged',
    'desktopFileNameChanged',
    'windowClassChanged',
  ];
  var tracked = [];
  var lastPayload = null;
  function all() {
    var list = modern ? workspace.windowList() : workspace.clientList();
    var out = [];
    for (var i = 0; list && i < list.length; i++) out.push(list[i]);
    return out;
  }
  function onCurrentDesktop(w) {
    if (!modern)
      return !!w.onAllDesktops || w.desktop === workspace.currentDesktop;
    var desktops = w.desktops;
    if (!desktops || desktops.length === 0) return true;
    var current = workspace.currentDesktop;
    for (var i = 0; i < desktops.length; i++) {
      var d = desktops[i];
      if (
        d === current ||
        (d && current && d.id !== undefined && d.id === current.id)
      )
        return true;
    }
    return false;
  }
  function onCurrentActivity(w) {
    var activities = w.activities;
    if (!activities || activities.length === 0 || !workspace.currentActivity)
      return true;
    for (var i = 0; i < activities.length; i++)
      if (String(activities[i]) === String(workspace.currentActivity))
        return true;
    return false;
  }
  function eligible(w) {
    return (
      !!w &&
      !!w.normalWindow &&
      !w.minimized &&
      onCurrentDesktop(w) &&
      onCurrentActivity(w)
    );
  }
  function outputArea(w) {
    if (modern && w.output && w.output.geometry) return w.output.geometry;
    try {
      return workspace.clientArea(KWin.FullScreenArea, w);
    } catch (error) {
      void error;
    }
    return workspace.virtualScreenGeometry || null;
  }
  function inside(g, x, y) {
    return x >= g.x && x < g.x + g.width && y >= g.y && y < g.y + g.height;
  }
  // A small opaque number per output, so the consumer can tell which windows
  // share a screen: the order outputs were first seen in, keyed by their
  // geometry (mirrored outputs are one screen). Meaningful only within one
  // list; it is dropped whenever the monitors change.
  var outputIds = {};
  var outputIdCount = 0;
  function outputIndex(area) {
    var key = area.x + ',' + area.y + ',' + area.width + ',' + area.height;
    if (outputIds[key] === undefined) {
      if (outputIdCount >= 64) {
        outputIds = {};
        outputIdCount = 0;
      }
      outputIds[key] = outputIdCount++;
    }
    return outputIds[key];
  }
  function monitorsChanged() {
    outputIds = {};
    outputIdCount = 0;
    refreshWindows();
  }
  // The share of the window's output that is still visible: sample a coarse
  // grid and count cells inside this window that no window above it covers.
  function visibleShare(w, area, above) {
    var g = w.frameGeometry;
    if (!area || !g || area.width <= 0 || area.height <= 0) return 0;
    var seen = 0;
    for (var row = 0; row < ROWS; row++) {
      for (var column = 0; column < COLUMNS; column++) {
        var x = area.x + ((column + 0.5) * area.width) / COLUMNS;
        var y = area.y + ((row + 0.5) * area.height) / ROWS;
        if (!inside(g, x, y)) continue;
        var covered = false;
        for (var i = 0; i < above.length && !covered; i++)
          covered = inside(above[i].frameGeometry, x, y);
        if (!covered) seen++;
      }
    }
    return Math.round(((seen / (COLUMNS * ROWS)) * 100) / 5) * 5;
  }
  function refreshWindows() {
    var order = [];
    var stacked = workspace.stackingOrder;
    if (stacked && stacked.length) {
      for (var i = stacked.length - 1; i >= 0; i--) order.push(stacked[i]);
    } else {
      order = all();
    }
    var visible = [];
    for (var j = 0; j < order.length; j++)
      if (eligible(order[j])) visible.push(order[j]);
    var active = modern ? workspace.activeWindow : workspace.activeClient;
    var entries = [];
    for (var k = 0; k < visible.length && entries.length < MAXIMUM; k++) {
      var w = visible[k];
      var area = outputArea(w);
      var share = area ? visibleShare(w, area, visible.slice(0, k)) : 0;
      if (share < 5) continue;
      entries.push({
        app_id: String(w.desktopFileName || ''),
        resource_class: String(w.resourceClass || ''),
        fullscreen: !!w.fullScreen,
        active: w === active,
        share_pct: Math.min(100, share),
        output: outputIndex(area),
      });
    }
    var payload = JSON.stringify(entries);
    // Dragging a window fires geometry changes constantly; a percentage that
    // did not move is not worth a D-Bus call.
    if (payload === lastPayload) return;
    lastPayload = payload;
    callDBus(
      'org.lugn.LinuxAgent',
      '/org/lugn/LinuxAgent',
      'org.lugn.LinuxAgent',
      'ObserveWindows',
      payload,
    );
  }
  function track(w) {
    if (!w) return;
    for (var i = 0; i < tracked.length; i++)
      if (tracked[i].window === w) return;
    var names = [];
    for (var s = 0; s < SIGNALS.length; s++) {
      var signal = w[SIGNALS[s]];
      if (signal && signal.connect) {
        signal.connect(refreshWindows);
        names.push(SIGNALS[s]);
      }
    }
    tracked.push({ window: w, names: names });
  }
  function untrack(w) {
    for (var i = 0; i < tracked.length; i++) {
      if (tracked[i].window !== w) continue;
      for (var s = 0; s < tracked[i].names.length; s++) {
        try {
          w[tracked[i].names[s]].disconnect(refreshWindows);
        } catch (error) {
          void error;
        }
      }
      tracked.splice(i, 1);
      return;
    }
  }
  function added(w) {
    track(w);
    refreshWindows();
  }
  function removed(w) {
    untrack(w);
    refreshWindows();
  }
  var workspaceSignals = [
    [modern ? 'windowAdded' : 'clientAdded', added],
    [modern ? 'windowRemoved' : 'clientRemoved', removed],
    [modern ? 'windowActivated' : 'clientActivated', refreshWindows],
    ['stackingOrderChanged', refreshWindows],
    ['currentDesktopChanged', refreshWindows],
    ['currentActivityChanged', refreshWindows],
    ['screensChanged', monitorsChanged],
  ];
  for (var n = 0; n < workspaceSignals.length; n++) {
    var hook = workspace[workspaceSignals[n][0]];
    if (hook && hook.connect) hook.connect(workspaceSignals[n][1]);
  }
  var existing = all();
  for (var e = 0; e < existing.length; e++) track(existing[e]);
  refreshWindows();
})();
