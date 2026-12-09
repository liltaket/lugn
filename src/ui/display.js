const BASE_PATH = location.pathname.replace(/\/?$/, '/');
const STATE_URL = `${BASE_PATH}display-api/state`;
const EVENTS_URL = `${BASE_PATH}display-api/events`;
const SCENE_URL = `${BASE_PATH}display-api/scene`;
const MUSIC_URL = `${BASE_PATH}display-api/music`;
const VOLUME_AUTHORITY_URL = `${BASE_PATH}display-api/volume-authority`;
const MUSIC_PRESET_URL = `${BASE_PATH}display-api/music-preset`;
const PRESENCE_COUNT_URL = `${BASE_PATH}display-api/presence-count-one`;
const ROUTINE_URL = `${BASE_PATH}display-api/routine`;
const BEDTIME_URL = `${BASE_PATH}display-api/bedtime`;
const SUGGESTION_URL = `${BASE_PATH}display-api/suggestion`;
const PRINT_LIGHT_URL = `${BASE_PATH}display-api/printer/light`;
const PROBE_URL = `${BASE_PATH}display-api/probe`;
const POLL_MS = 2000;
const STREAM_CHECK_MS = 15000;
// A failed read is shown as a lost connection only once the page has had
// nothing fresh for this long. Lugn sends at least every five seconds, and a
// short network hiccup is over before this.
const OFFLINE_AFTER_MS = 20000;
const SENSOR_STALE_AFTER_MS = 15 * 60 * 1000;
// After a pause the music stays: for the first half minute as it was (just
// the title), then marked as last played, and it goes after two minutes.
const MEDIA_PAUSE_GRACE_MS = 120_000;
const MEDIA_PAUSE_PLAIN_MS = 30_000;

// Bolt optimization: Cache Intl instantiations to prevent O(N) object allocations during high-frequency render loops.
const timeFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm',
  hour: '2-digit',
  minute: '2-digit',
});

const dateFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm',
  weekday: 'long',
  day: 'numeric',
  month: 'long',
});

const datePartsFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const environmentNumberFormat = new Intl.NumberFormat('sv-SE', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const environmentNumberFormatWithFractions = new Intl.NumberFormat('sv-SE', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});

const root = document.querySelector('#app-root');
const refs = {
  musicMenu: document.querySelector('#music-menu'),
  contextPrevious: document.querySelector('#context-previous'),
  contextNext: document.querySelector('#context-next'),
  contextPageLabel: document.querySelector('#context-page-label'),
  cameraPagination: document.querySelector('#camera-pagination'),
  cameraPrevious: document.querySelector('#camera-previous'),
  cameraNext: document.querySelector('#camera-next'),
  cameraPageLabel: document.querySelector('#camera-page-label'),
  cameraMenu: document.querySelector('#camera-menu'),
  cameraChoices: document.querySelector('#camera-choices'),
  cameraPanel: document.querySelector('#camera-panel'),
  cameraName: document.querySelector('#camera-name'),
  cameraReason: document.querySelector('#camera-reason'),
  cameraClose: document.querySelector('#camera-close'),
  cameraCountdown: document.querySelector('#camera-countdown'),
  cameraImage: document.querySelector('#camera-image'),
  cameraPlaceholder: document.querySelector('#camera-placeholder'),
  cameraStatus: document.querySelector('#camera-status'),
  musicSection: document.querySelector('.music-section'),
  printActivity: document.querySelector('#print-activity'),
  printImage: document.querySelector('#print-image'),
  printName: document.querySelector('#print-name'),
  printTitle: document.querySelector('#print-title'),
  printProgress: document.querySelector('#print-progress'),
  printPercent: document.querySelector('#print-percent'),
  printTime: document.querySelector('#print-time'),
  printEta: document.querySelector('#print-eta'),
  printDetail: document.querySelector('#print-detail'),
  printLight: document.querySelector('#print-light'),
  activitySwap: document.querySelector('#activity-swap'),
  activitySwapLabel: document.querySelector('#activity-swap-label'),
  musicHeading: document.querySelector('#music-heading'),
  contextStrip: document.querySelector('#context-strip'),
  contextTitle: document.querySelector('#context-title'),
  contextDescription: document.querySelector('#context-description'),
  contextActions: document.querySelector('#context-actions'),
  contextDetailsButton: document.querySelector('#context-details-button'),
  contextPanel: document.querySelector('#context-panel'),
  contextList: document.querySelector('#context-list'),
  sceneOff: document.querySelector('#scene-off'),
  bedtimeDock: document.querySelector('#bedtime-dock'),
  bedtimeNight: document.querySelector('#bedtime-night'),
  bedtimeMorning: document.querySelector('#bedtime-morning'),
  bedtimePlan: document.querySelector('#bedtime-plan'),
  bedtimeEdit: document.querySelector('#bedtime-edit'),
  bedtimeClear: document.querySelector('#bedtime-clear'),
  bedtimeStatus: document.querySelector('#bedtime-status'),
  bedtimeDialog: document.querySelector('#bedtime-dialog'),
  bedtimeForm: document.querySelector('#bedtime-form'),
  bedtimeHeading: document.querySelector('#bedtime-heading'),
  bedtimeTime: document.querySelector('#bedtime-time'),
  bedtimeAuto: document.querySelector('#bedtime-mode-auto'),
  bedtimeButton: document.querySelector('#bedtime-mode-button'),
  bedtimeNone: document.querySelector('#bedtime-mode-none'),
  bedtimeMusic: document.querySelector('#bedtime-music'),
  bedtimeSummary: document.querySelector('#bedtime-summary'),
  bedtimeError: document.querySelector('#bedtime-error'),
  bedtimeConfirm: document.querySelector('#bedtime-confirm'),
  bedtimeCancel: document.querySelector('#bedtime-cancel'),
  bedtimeClose: document.querySelector('#bedtime-close'),
  scenePagination: document.querySelector('#scene-pagination'),
  scenePrevious: document.querySelector('#scene-previous'),
  sceneNext: document.querySelector('#scene-next'),
  scenePageLabel: document.querySelector('#scene-page-label'),
  musicArtwork: document.querySelector('#music-artwork'),
  musicArtworkImage: document.querySelector('#music-artwork-image'),
  musicArtist: document.querySelector('#music-artist'),
  clockTime: document.querySelector('#clock-time'),
  clockDate: document.querySelector('#clock-date'),
  roomPresence: document.querySelector('#room-presence'),
  presenceCountValue: document.querySelector('#presence-count-value'),
  presenceCountOne: document.querySelector('#presence-count-one'),
  presenceCountLabel: document.querySelector('#presence-count-label'),
  presenceRadar: document.querySelector('#presence-radar'),
  presenceRadarValue: document.querySelector('#presence-radar-value'),
  clockTop: document.querySelector('.clock-top'),
  connection: document.querySelector('#connection-notice'),
  connectionMessage: document.querySelector('#connection-message'),
  retry: document.querySelector('#retry-button'),
  sceneGrid: document.querySelector('#scene-grid'),
  sceneSection: document.querySelector('#scene-section'),
  musicDetails: document.querySelector('#music-details'),
  musicDetailsButton: document.querySelector('#music-details-button'),
  musicVolumeAuto: document.querySelector('#music-volume-auto'),
  musicVolumeManual: document.querySelector('#music-volume-manual'),
  musicAuthorityState: document.querySelector('#music-authority-state'),
  musicVolumeRequested: document.querySelector('#music-volume-requested'),
  musicVolumeAutomaticTarget: document.querySelector(
    '#music-volume-automatic-target',
  ),
  musicVolumeLastChange: document.querySelector('#music-volume-last-change'),
  musicVolumePolicyEnabled: document.querySelector(
    '#music-volume-policy-enabled',
  ),
  musicVolumePolicyActivity: document.querySelector(
    '#music-volume-policy-activity',
  ),
  musicPlaybackPolicy: document.querySelector('#music-playback-policy'),
  musicPlaybackEligibility: document.querySelector(
    '#music-playback-eligibility',
  ),
  musicPlaybackQuiet: document.querySelector('#music-playback-quiet'),
  musicPlaybackHold: document.querySelector('#music-playback-hold'),
  musicResumeWindow: document.querySelector('#music-resume-window'),
  musicCommandState: document.querySelector('#music-command-state'),
  musicAuthorityDetail: document.querySelector('#music-authority-detail'),
  musicCommandDetail: document.querySelector('#music-command-detail'),
  musicDecisionHistory: document.querySelector('#music-decision-history'),
  musicPlayerStatus: document.querySelector('#music-player-status'),
  musicTitle: document.querySelector('#music-title'),
  musicSource: document.querySelector('#music-source'),
  musicPresetDj: document.querySelector('#music-preset-dj'),
  musicPresets: document.querySelector('#music-presets'),
  musicPresetOptical: document.querySelector('#music-preset-optical'),
  musicPlayback: document.querySelector('#music-playback'),
  musicPlaybackIcon: document.querySelector('#music-playback-icon'),
  musicPlaybackLabel: document.querySelector('#music-playback-label'),
  musicVolumeDown: document.querySelector('#music-volume-down'),
  musicVolumeUp: document.querySelector('#music-volume-up'),
  musicVolumeValue: document.querySelector('#music-volume-value'),
  musicVolumeObservedLabel: document.querySelector(
    '#music-volume-observed-label',
  ),
  musicVolumePolicy: document.querySelector('#music-volume-policy'),
  musicVolumeController: document.querySelector('#music-volume-controller'),
  musicVolumeBaselineLabel: document.querySelector(
    '#music-volume-baseline-label',
  ),
  musicVolumeBaseline: document.querySelector('#music-volume-baseline'),
  musicVolumeTarget: document.querySelector('#music-volume-target'),
  musicVolumeTargetLabel: document.querySelector('#music-volume-target-label'),
  musicVolumeTargetState: document.querySelector('#music-volume-target-state'),
  musicVolumeAdjustments: document.querySelector('#music-volume-adjustments'),
  toast: document.querySelector('#toast'),
  feedback: document.querySelector('#feedback-slot'),
};

const sceneButtons = new Map();
const pending = new Set();
const metricRefs = new Map(
  ['temperature', 'co2', 'pm25', 'humidity'].map((name) => [
    name,
    {
      value: document.querySelector(`#metric-${name}`),
      state: document.querySelector(`#metric-${name}-state`),
      row: document.querySelector(`[data-metric="${name}"]`),
    },
  ]),
);

// The 3D print shown as a live activity, and which card the user put below a camera.
let printActivity = null;
let printSwapChoice = null;
let printImageKey = null;
// A tapped light shows its requested state until Home Assistant reports it.
let printLightRequest = null;
let cameraActive = null;
const cameraDismissedIds = new Set();
let cameraCloseHoldUntil = 0;
let cameraPendingShow = null;
let cameraChoicesOpen = false;
let cameraChoicesKey;
let cameraPage = 0;
let cameraControlsDeferred = false;
let cameraActionPending = false;
let cameraActionRequests = 0;
let cameraActionEpoch = 0;
let cameraMediaEpoch = 0;
let cameraMediaKey = null;
let cameraImageController;
let cameraImageTimer;
let cameraMediaTimeout;
let cameraObjectUrl;
let contextDetailsOpen = false;
let contextPage = 0;
let contextItems = [];
let musicMenuOpen = false;
// Latest playback position sample for the ring around play/pause.
let musicProgress = null;
let lastShownTitle = null;
// Colors drawn from the current artwork; the whole Hub takes them on while it plays.
let artTheme = null;
let lastPresenceValue = null;
let volumeAuthorityNotice = false;
let volumeCommandNotice = false;
const interactionPointers = new Set();
// Set whenever a render left something unchanged because a press or focus held
// the page still, so releasing only redraws when there is something to catch up.
let presentationDeferred = false;
let heldPlaybackAction;
let presentationTimer;
let presenceAcknowledgedKey = null;
let contextRenderKey;
let contextListKey;
let bedtimeDraft = null;
let bedtimeReturnFocus;
let artworkKey;
let artworkTarget;
let artworkContext;
let latestPayload;
let payloadReceivedAt = 0;
let musicDetailsOpen = false;
let historyRenderKey;
let lastFreshAt = 0;
let sceneOrderKey = null;
let scenePage = 0;
let presetRoleKey = null;
let musicTarget = '';
let polling = null;
let timer;
let clockTimer;
let toastTimer;
let stopped = false;
let eventSource;
let streamHealthy = false;
let reconnectTimer;
let reconnectDelay = 1000;
// When the page was last shown again: while hidden it takes no updates.
let shownAt = 0;
// The interruption in progress, reported to Lugn once the stream is back.
let linkLoss = null;
// The stream sent something the page could not use, and nothing good since.
let unusableStream = false;
let streamWatchdog;
let latestDeliveryRevision = -1;
let currentInstanceId;
let computerMediaDisplay = null;
let computerMediaPauseTimer;
let computerMediaLabelTimer;
let musicPauseTimer;
let musicPauseKey = null;
let musicPauseDeadline = null;
let musicPauseLabelTimer;
let musicWasPlaying = false;
let receiverMediaDisplay = null;
let instanceGeneration = 0;
const retiredInstances = new Set();

// A stream message that only differs in counters and clocks (delivery
// counters, state revision, update and evaluation times: the heartbeat, and a
// publish of nothing the page shows) has nothing new to draw. Its text is
// compared with the one last drawn from the stream, and only the clock
// reference is moved, so a Hub does not parse and render a whole dashboard
// for nothing in the middle of a click or a pointer move.
const UNSTABLE_FIELDS =
  /"(?:deliveryRevision|generatedAt|revision|updatedAt|evaluatedAt)":\d+/g;
let drawnStreamKey = '';
let reloadForNewInstance = 0;

function markFresh() {
  lastFreshAt = Date.now();
  unusableStream = false;
}

function acceptPayload(payload, streamKey = '') {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !payload.state ||
    !Number.isInteger(payload.state.revision) ||
    payload.state.revision < 0
  )
    throw new Error('invalid_state');
  if (
    typeof payload.instanceId === 'string' &&
    payload.instanceId !== currentInstanceId
  ) {
    if (retiredInstances.has(payload.instanceId)) return false;
    // A Lugn that has restarted may have newer pages than this one: load them.
    // The new page starts without an instance, so this cannot repeat.
    if (currentInstanceId && !reloadForNewInstance) {
      reloadForNewInstance = window.setTimeout(
        () => globalThis.location?.reload?.(),
        1500,
      );
    }
    if (currentInstanceId) retiredInstances.add(currentInstanceId);
    if (retiredInstances.size > 16)
      retiredInstances.delete(retiredInstances.values().next().value);
    currentInstanceId = payload.instanceId;
    instanceGeneration += 1;
    latestPayload = undefined;
    latestDeliveryRevision = -1;
  }
  const currentRevision = latestPayload?.state?.revision ?? -1;
  if (payload.state.revision < currentRevision) return false;
  if (
    payload.state.revision === currentRevision &&
    Number.isInteger(payload.deliveryRevision) &&
    payload.deliveryRevision < latestDeliveryRevision
  )
    return false;
  latestDeliveryRevision = Number.isInteger(payload.deliveryRevision)
    ? payload.deliveryRevision
    : latestDeliveryRevision;
  markFresh();
  setConnection('connected', 'Lugn ansluten');
  render(payload);
  drawnStreamKey = streamKey;
  return true;
}

function acceptCompactHeartbeat(data) {
  if (!latestPayload || refs.connection.dataset.state !== 'connected') {
    void refresh();
    return false;
  }
  const beat = JSON.parse(data);
  const revision = beat?.state?.revision;
  const delivery = beat?.deliveryRevision;
  const generatedAt = beat?.generatedAt;
  if (!Number.isFinite(generatedAt)) return false;
  if (
    Number.isInteger(revision) &&
    revision < (latestPayload.state?.revision ?? -1)
  )
    return false;
  if (Number.isInteger(delivery) && delivery < latestDeliveryRevision)
    return false;
  if (Number.isInteger(delivery)) latestDeliveryRevision = delivery;
  if (Number.isInteger(revision) && latestPayload.state)
    latestPayload.state.revision = revision;
  latestPayload.generatedAt = Number(generatedAt);
  payloadReceivedAt = monotonicNow();
  markFresh();
  return true;
}

function acceptUnchangedHeartbeat(data, key, eventId) {
  if (!key || key !== drawnStreamKey || !latestPayload) return false;
  // Anything but a settled connection takes the full path that restores it.
  if (refs.connection.dataset.state !== 'connected') return false;
  const generatedAt = /"generatedAt":(\d+)/.exec(data)?.[1];
  const delivery = /"deliveryRevision":(\d+)/.exec(data)?.[1];
  if (generatedAt === undefined) return false;
  // The stream's event id is the state revision, so the same ordering rules
  // hold as for a drawn message: a later, slower read cannot go back in time.
  const revision = /^\d+$/.test(eventId ?? '') ? Number(eventId) : undefined;
  if (
    revision !== undefined &&
    revision < (latestPayload.state?.revision ?? -1)
  )
    return false;
  if (delivery !== undefined && Number(delivery) < latestDeliveryRevision)
    return false;
  if (delivery !== undefined) latestDeliveryRevision = Number(delivery);
  if (revision !== undefined && latestPayload.state)
    latestPayload.state.revision = revision;
  latestPayload.generatedAt = Number(generatedAt);
  payloadReceivedAt = monotonicNow();
  markFresh();
  return true;
}

function disconnectStream() {
  streamHealthy = false;
  // Whatever arrives next is drawn in full: the page may have changed while
  // the stream was away (camera media stops when the page is hidden).
  drawnStreamKey = '';
  eventSource?.close();
  eventSource = undefined;
  window.clearTimeout(streamWatchdog);
}

function noteLinkLoss(cause) {
  linkLoss ??= {
    cause,
    startedAt: Date.now(),
    silentMs: lastFreshAt ? Date.now() - lastFreshAt : 0,
    drops: 0,
    shown: false,
    readError: '',
  };
  return linkLoss;
}

// Why the connection was interrupted is only known here, on the Hub: Lugn logs
// it from this report. Best effort, and never in the way of the page.
function reportLinkLoss() {
  if (!linkLoss) return;
  const { startedAt, ...data } = linkLoss;
  linkLoss = null;
  void postJson(PROBE_URL, {
    run: 'link',
    phase: 'link',
    data: {
      ...data,
      readError: data.readError.slice(0, 120),
      lostMs: Date.now() - startedAt,
    },
  }).catch(() => {});
}

function retryStream(cause = 'error') {
  disconnectStream();
  if (stopped || document.visibilityState === 'hidden') return;
  noteLinkLoss(cause).drops += 1;
  window.clearTimeout(reconnectTimer);
  reconnectTimer = window.setTimeout(connectStream, reconnectDelay);
  reconnectDelay = Math.min(30000, reconnectDelay * 2);
  void refresh();
}

function connectStream() {
  if (
    stopped ||
    eventSource ||
    document.visibilityState === 'hidden' ||
    typeof window.EventSource !== 'function'
  )
    return;
  let source;
  try {
    source = new window.EventSource(EVENTS_URL);
  } catch {
    retryStream('open');
    return;
  }
  eventSource = source;
  const silent = () => retryStream('silent');
  // Also bound a socket that opens but never supplies usable state.
  streamWatchdog = window.setTimeout(silent, STREAM_CHECK_MS);
  source.onmessage = (event) => {
    if (source !== eventSource || stopped) return;
    try {
      if (event.data.startsWith('{"heartbeat":true,')) {
        if (!acceptCompactHeartbeat(event.data)) return;
      } else {
        const key = event.data.replace(UNSTABLE_FIELDS, '');
        if (
          !acceptUnchangedHeartbeat(event.data, key, event.lastEventId) &&
          !acceptPayload(JSON.parse(event.data), key)
        )
          return;
      }
      const wasHealthy = streamHealthy;
      streamHealthy = true;
      reconnectDelay = 1000;
      window.clearTimeout(streamWatchdog);
      streamWatchdog = window.setTimeout(silent, STREAM_CHECK_MS);
      reportLinkLoss();
      if (!wasHealthy) {
        window.clearTimeout(timer);
        timer = window.setTimeout(refresh, STREAM_CHECK_MS);
      }
    } catch {
      unusableStream = true;
      retryStream('message');
    }
  };
  source.onerror = () => {
    if (source === eventSource) retryStream('error');
  };
  // The lamp15 dial (dial-overlay.js): small views pushed ahead of snapshots,
  // with the moment they arrived so the overlay can time its frame.
  source.addEventListener('dial', (event) => {
    if (source !== eventSource || stopped) return;
    window.dispatchEvent(
      new CustomEvent('lugn:dial', {
        detail: { data: event.data, arrivedAt: performance.now() },
      }),
    );
  });
}

function setText(element, value) {
  if (!element) return;
  const text = String(value);
  if (element.textContent !== text) element.textContent = text;
}

// The clock tick draws much of Hem again every second. Setting `hidden` to the
// value it already has still restyles the element, so only a change is written.
function setHidden(element, hidden) {
  if (element.hidden !== hidden) element.hidden = hidden;
}

// Restart a one-shot CSS animation class, so a change is felt, not just seen.
// The restart needs one style flush between removing and re-adding the class.
// Doing that inside the render that just dirtied the page forces the whole
// style/layout pass early, once per pulse, in the middle of the click. Pulses
// are collected and restarted together at the start of the next frame, which
// is before that frame paints, so the animation still begins on the same
// frame as the change and the page is flushed once.
const pendingPulses = new Map();
let pulseFrame = 0;
function flushPulses() {
  pulseFrame = 0;
  const batch = [...pendingPulses];
  pendingPulses.clear();
  for (const [element, names] of batch)
    for (const name of names) element.classList.remove(name);
  // Read from the dashboard, not a batched element: a detached one would not
  // flush style and layout.
  if (batch.length) void (root?.offsetWidth ?? batch[0][0].offsetWidth);
  for (const [element, names] of batch)
    for (const name of names) element.classList.add(name);
}
// Hem is the page on screen (or there are no pages at all).
function homeOnScreen() {
  const page = root?.closest?.('.hub-page');
  return !page || page.dataset?.state === 'active';
}
function pulse(element, name) {
  if (
    typeof element?.classList?.remove !== 'function' ||
    typeof element.classList.add !== 'function'
  )
    return;
  if (typeof globalThis.requestAnimationFrame !== 'function') {
    element.classList.remove(name);
    void element.offsetWidth;
    element.classList.add(name);
    return;
  }
  // A dashboard that is not the page on screen (the pager's other pages) plays
  // nothing anyone sees. Off screen an animation is not handed to the
  // compositor: it would tick on the main thread every frame, for nobody (and
  // a restart would force a style and layout flush for the whole document).
  // A class left from before is taken off, so showing the element again (an
  // image that was hidden) cannot replay it there either.
  if (!homeOnScreen()) {
    element.classList.remove(name);
    return;
  }
  let names = pendingPulses.get(element);
  if (!names) pendingPulses.set(element, (names = new Set()));
  names.add(name);
  if (!pulseFrame) pulseFrame = globalThis.requestAnimationFrame(flushPulses);
}

// A segmented control's sliding thumb follows its pressed button.
function syncSegment(container) {
  if (!container?.dataset || !container.children) return;
  const buttons = [...container.children];
  const index = buttons.findIndex(
    (button) => button.getAttribute?.('aria-pressed') === 'true',
  );
  container.dataset.selected = index < 0 ? 'none' : String(index);
}

function roleName(role) {
  return role === 'bed' ? 'bed' : role === 'desk' ? 'desk' : 'unknown';
}

// The layout is drawn 600 px tall and scaled to the Hub's viewport height; the
// canvas takes the viewport's own width, so the whole screen is used. A very
// narrow viewport is scaled by width instead, keeping the left column usable.
let lastFitWidth = 0;
let lastFitHeight = 0;
function fitScreen() {
  const width = globalThis.innerWidth;
  const height = globalThis.innerHeight;
  if (!root.style || !width || !height) return;
  if (width === lastFitWidth && height === lastFitHeight) return;
  lastFitWidth = width;
  lastFitHeight = height;
  const minimumWidth = 900;
  const zoom = Math.min(height / 600, width / minimumWidth);
  root.style.zoom = String(zoom);
  root.style.setProperty('--W', `${width / zoom}px`);
}
globalThis.addEventListener?.('resize', fitScreen);

function setRole(role) {
  const resolved = roleName(role);
  if (root.dataset.role !== resolved) root.dataset.role = resolved;
  fitScreen();
  if (refs.musicPresets && presetRoleKey !== resolved) {
    const presets =
      resolved === 'desk'
        ? [refs.musicPresetOptical, refs.musicPresetDj]
        : [refs.musicPresetDj, refs.musicPresetOptical];
    refs.musicPresets.replaceChildren(...presets);
    presetRoleKey = resolved;
  }
}

function setConnection(state, message, retry = false) {
  if (state === 'offline') noteLinkLoss('read').shown = true;
  if (
    refs.connection.dataset.state === state &&
    refs.connectionMessage.textContent === message &&
    refs.retry.hidden === !retry
  ) {
    return;
  }
  refs.connection.dataset.state = state;
  setText(refs.connectionMessage, message);
  refs.retry.hidden = !retry;
  refs.connection.hidden = state === 'connected' || state === 'loading';
  if (!refs.connection.hidden) {
    window.clearTimeout(toastTimer);
    refs.toast.hidden = true;
  }
  syncFeedback();
  renderContext(latestPayload);
  renderScenes(latestPayload);
  renderPresenceCorrection(latestPayload);
  renderRoomPresence(latestPayload);
  renderRadarPresence(latestPayload);
  renderEnvironment(latestPayload?.environment);
  renderMusic(latestPayload);
  renderCamera(latestPayload);
}

// The ring around play/pause shows how far into the track or video playback is.
// Samples come from the player (Home Assistant) or the computer agent (MPRIS);
// between samples the position advances with server time while playing.
function renderMusicProgress() {
  if (!root.style) return;
  const sample = musicProgress;
  let fraction = 0;
  if (sample) {
    const elapsed = sample.playing
      ? Math.max(0, (estimatedServerNow() - sample.at) / 1000)
      : 0;
    fraction = Math.max(
      0,
      Math.min(1, (sample.position + elapsed) / sample.duration),
    );
  }
  setRingTimings(fraction);
  refs.musicPlayback.style?.setProperty?.('--progress', fraction.toFixed(4));
  root.dataset.progress = String(!!sample);
}

// The ring is two half rings that each rotate for their own part of the arc.
// A move across the halfway point (a seek) is shared out over the one second
// in the order the arc travels, so the lit arc stays one continuous piece, as
// it was when the progress value itself was transitioned. A new target starts
// from where the ring is shown at that moment, as a retargeted transition
// does, so a tick or a second update during a seek never splits the arc.
const ring = { from: 0, to: 0, start: 0 };

function ringTimings(from, to) {
  const low = Math.min(from, to);
  const high = Math.max(from, to);
  const total = high - low;
  const first = Math.max(0, Math.min(high, 0.5) - Math.min(low, 0.5));
  const second = Math.max(0, Math.max(high, 0.5) - Math.max(low, 0.5));
  const share = (part) => (total > 1e-6 ? part / total : 0);
  const forward = to >= from;
  return {
    firstTime: share(first),
    firstDelay: forward ? 0 : share(second),
    secondTime: share(second),
    secondDelay: forward ? share(first) : 0,
  };
}

function setRingTimings(to) {
  const style = refs.musicPlayback.style;
  if (!style?.setProperty) return;
  // The same target again (a second draw in one turn, or a paused track)
  // changes nothing and must not disturb a move in progress.
  if (Math.abs(to - ring.to) < 1e-4) return;
  const now = monotonicNow();
  const done = Math.min(1, Math.max(0, (now - ring.start) / 1000));
  const from = ring.from + (ring.to - ring.from) * done;
  const timings = ringTimings(from, to);
  ring.from = from;
  ring.to = to;
  ring.start = now;
  const seconds = (value) => `${value.toFixed(3)}s`;
  style.setProperty('--ring-first-time', seconds(timings.firstTime));
  style.setProperty('--ring-first-delay', seconds(timings.firstDelay));
  style.setProperty('--ring-second-time', seconds(timings.secondTime));
  style.setProperty('--ring-second-delay', seconds(timings.secondDelay));
}

function progressSample(values) {
  return values &&
    typeof values.positionSeconds === 'number' &&
    typeof values.durationSeconds === 'number' &&
    typeof values.positionUpdatedAt === 'number' &&
    Number.isFinite(values.positionSeconds) &&
    Number.isFinite(values.durationSeconds) &&
    Number.isFinite(values.positionUpdatedAt) &&
    values.durationSeconds > 0
    ? {
        position: values.positionSeconds,
        duration: values.durationSeconds,
        at: values.positionUpdatedAt,
      }
    : null;
}

let cachedDateMinute = -1;
let cachedDateText = '';
let cachedDateTime = '';

function setClock(afterRender = false) {
  if (
    lastFreshAt &&
    document.visibilityState !== 'hidden' &&
    Date.now() - Math.max(lastFreshAt, shownAt) > STREAM_CHECK_MS * 2
  ) {
    noteLinkLoss('stale');
    setConnection('offline', 'Inga färska uppdateringar från Lugn.');
  }
  const nowMs = latestPayload ? estimatedServerNow() : Date.now();
  const now = new Date(nowMs);
  const time = timeFormat.format(now);
  const hour = Number(time.split(':')[0]);
  const period = hour >= 23 || hour < 6 ? 'night' : 'day';
  if (root.dataset.time !== period) root.dataset.time = period;
  setText(refs.clockTime, time);
  const minuteKey = Math.floor(nowMs / 60_000);
  if (minuteKey !== cachedDateMinute) {
    cachedDateMinute = minuteKey;
    cachedDateText = dateFormat.format(now);
    const dateParts = datePartsFormat.formatToParts(now);
    const dateValue = {};
    for (const part of dateParts) {
      if (part.type !== 'literal') {
        dateValue[part.type] = part.value;
      }
    }
    cachedDateTime = `${dateValue.year}-${dateValue.month}-${dateValue.day}`;
  }
  setText(refs.clockDate, cachedDateText);
  if (refs.clockDate.dateTime !== cachedDateTime)
    refs.clockDate.dateTime = cachedDateTime;
  // Past here is work nobody sees while another page is on screen; returning to
  // Hem runs setClock() again. The clock above stays current, because Hem
  // slides into view during a swipe before it is the page on screen.
  if (!afterRender && !homeOnScreen()) return;
  renderMusicProgress();
  updateCameraCountdown();
  renderPrintTime();
  renderPrintLight();
  // render() has just drawn all of these from the same payload.
  if (latestPayload && !afterRender && !pagerMoving()) {
    renderEnvironment(latestPayload.environment);
    renderContext(latestPayload);
    renderScenes(latestPayload);
    renderMusicVolumePolicy(latestPayload, musicTarget);
    renderMusicExplanations(latestPayload, musicTarget);
    renderCamera(latestPayload);
  }
}

function getSceneList(payload) {
  if (!Array.isArray(payload?.scenes)) return [];
  const unique = new Map();
  for (const scene of payload.scenes) {
    if (
      scene &&
      typeof scene.id === 'string' &&
      typeof scene.name === 'string' &&
      !unique.has(scene.id)
    ) {
      unique.set(scene.id, { id: scene.id, name: scene.name });
    }
  }
  const neutralOrder = [
    'scene.all_off',
    'scene.soft_light',
    'scene.everyday_light',
    'scene.movie_light',
    'scene.focus_light',
    'scene.music',
    'scene.dynamic',
  ];
  const role = roleName(payload?.role);
  const sceneOrder =
    role === 'bed'
      ? ['scene.all_off', 'scene.soft_light', 'scene.sleep', ...neutralOrder]
      : role === 'desk'
        ? ['scene.focus_light', 'scene.everyday_light', ...neutralOrder]
        : neutralOrder;
  return [...unique.values()].sort((a, b) => {
    const rank = (id) => {
      const index = sceneOrder.indexOf(id);
      return index < 0 ? sceneOrder.length : index;
    };
    const difference = rank(a.id) - rank(b.id);
    return difference || a.name.localeCompare(b.name, 'sv');
  });
}

// Only these established scene IDs have an unambiguous visual meaning. User
// presets keep their names; user-controlled strings never enter SVG markup.
function sceneIconFor(sceneId) {
  const icons = {
    'scene.all_off': {
      name: 'power',
      paths: '<path d="M12 3v9"/><path d="M6.3 5.7a8 8 0 1 0 11.4 0"/>',
    },
    'scene.soft_light': {
      name: 'moon',
      paths:
        '<path d="M20.2 15.6A8.6 8.6 0 0 1 8.4 3.8 8.6 8.6 0 1 0 20.2 15.6Z"/>',
    },
    'scene.everyday_light': {
      name: 'sun',
      paths:
        '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    },
    'scene.focus_light': {
      name: 'desk-lamp',
      paths:
        '<path d="M7 21h11M12.5 21v-4L7 11l4-5"/><circle cx="7" cy="11" r="1.5"/><path d="m11 6 4-3 6 6-3 4Z"/><path d="m15 10 2 2"/>',
    },
    'scene.music': {
      name: 'music',
      paths:
        '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
    },
    'scene.dynamic': {
      name: 'sparkles',
      paths:
        '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8Z"/>',
    },
    'scene.movie_light': {
      name: 'film',
      paths:
        '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/><path d="m10 8 5 2.5-5 2.5Z"/>',
    },
  };
  return Object.prototype.hasOwnProperty.call(icons, sceneId)
    ? icons[sceneId]
    : null;
}

function sceneButtonFor(scene) {
  let button = sceneButtons.get(scene.id);
  if (button) return button;
  button =
    scene.id === 'scene.all_off'
      ? refs.sceneOff
      : document.createElement('button');
  if (scene.id === 'scene.all_off') button.replaceChildren();
  button.type = 'button';
  button.className =
    scene.id === 'scene.all_off' ? 'scene-button light-off' : 'scene-button';
  button.dataset.scene = scene.id;
  button.setAttribute('aria-pressed', 'false');
  const icon = sceneIconFor(scene.id);
  button.dataset.icon = String(!!icon);
  if (icon) {
    const symbol = document.createElement('span');
    symbol.className = 'scene-icon';
    symbol.dataset.symbol = icon.name;
    symbol.setAttribute('aria-hidden', 'true');
    symbol.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" focusable="false">${icon.paths}</svg>`;
    button.append(symbol);
  }
  const copy = document.createElement('span');
  copy.className = 'scene-copy';
  const name = document.createElement('span');
  name.className = 'scene-name';
  copy.append(name);
  const status = document.createElement('span');
  status.className = 'scene-status';
  copy.append(status);
  const mark = document.createElement('span');
  mark.className = 'scene-current-mark';
  mark.setAttribute('aria-hidden', 'true');
  button.append(copy, mark);
  sceneButtons.set(scene.id, button);
  return button;
}

function renderScenes(payload) {
  if (!refs.sceneGrid) return;
  const allScenes = getSceneList(payload);
  // The Hub shows the room's own scenes; custom (Govee) presets stay in the
  // control panel for now.
  const presets = allScenes.filter(
    (scene) =>
      scene.id !== 'scene.all_off' && !scene.id.startsWith('scene.custom_'),
  );
  const off = allScenes.find((scene) => scene.id === 'scene.all_off');
  refs.sceneOff.hidden = !off;
  refs.sceneOff.disabled =
    !off || isUnavailable() || pending.has('scene:scene.all_off');
  const pageSize = 6;
  const pages = Math.max(1, Math.ceil(presets.length / pageSize));
  scenePage = Math.min(scenePage, pages - 1);
  // Grid and pagination resize together, and never under a finger.
  if (interactionPointers.size) presentationDeferred = true;
  else {
    setHidden(
      refs.scenePagination,
      pages <= 1 || contextDetailsOpen || musicDetailsOpen,
    );
    refs.sceneGrid.dataset.paged = String(pages > 1);
    refs.sceneGrid.dataset.count = String(
      Math.min(presets.length - scenePage * pageSize, pageSize),
    );
    // Five scenes leave the sixth grid cell for Släck; other counts give it a row.
    root.dataset.sceneLayout =
      off && pages === 1 && presets.length === 5 ? 'six' : 'row';
  }
  refs.scenePrevious.disabled = scenePage === 0;
  refs.sceneNext.disabled = scenePage === pages - 1;
  setText(refs.scenePageLabel, `${scenePage + 1} / ${pages}`);
  const scenes = presets.slice(
    scenePage * pageSize,
    (scenePage + 1) * pageSize,
  );
  const current = payload?.state?.lighting?.currentScene;
  const ids = new Set(allScenes.map((scene) => scene.id));
  for (const [sceneId, button] of sceneButtons) {
    if (!ids.has(sceneId) && sceneId !== 'scene.all_off') {
      button.disabled = true;
      if (!presentationHeld(refs.sceneGrid)) {
        button.remove();
        sceneButtons.delete(sceneId);
      }
    }
  }
  if (scenes.length === 0 && !off) {
    if (!refs.sceneGrid.querySelector('.section-empty')) {
      const empty = document.createElement('p');
      empty.className = 'section-empty';
      empty.textContent = 'Ljuslägen visas när Lugn är anslutet.';
      refs.sceneGrid.replaceChildren(empty);
    }
    return;
  }
  const ordered = [];
  for (const [index, scene] of [...(off ? [off] : []), ...scenes].entries()) {
    const button = sceneButtonFor(scene);
    setText(
      button.querySelector('.scene-name'),
      scene.id === 'scene.all_off' ? 'Släck' : scene.name,
    );
    button.dataset.kind = scene.id === 'scene.all_off' ? 'off' : 'scene';
    button.dataset.featured = String(
      scenes.length % 2 === 1 && index === (off ? 1 : 0),
    );
    const isPending = pending.has(`scene:${scene.id}`);
    button.disabled = isUnavailable() || isPending;
    button.setAttribute('aria-busy', String(isPending));
    const selected = scene.id === current;
    const awaitingDevices =
      selected &&
      payload?.state?.commands?.some(
        (command) =>
          command.revision === payload.state.lighting.sceneRevision &&
          command.status === 'pending',
      );
    const confirmed =
      selected &&
      Object.values(payload?.state?.lighting?.devices ?? {}).some(
        (device) => Object.keys(device.effectiveDesired ?? {}).length > 0,
      ) &&
      Object.values(payload?.state?.lighting?.devices ?? {}).every((device) =>
        Object.entries(device.effectiveDesired ?? {}).every(
          ([property, value]) =>
            (device.effectiveDesired.power === false && property !== 'power') ||
            (device.availability === 'available' &&
              lightingFeedbackMatches(
                property,
                value,
                device.observed?.[property],
              )),
        ),
      );
    const status = isPending
      ? 'Skickar …'
      : !selected
        ? ''
        : awaitingDevices
          ? 'Valt · väntar på lampor'
          : confirmed
            ? 'Bekräftat'
            : 'Valt';
    const availability = isUnavailable()
      ? selected
        ? 'Frånkopplad. Senast valda ljusläge'
        : 'Frånkopplad'
      : status;
    button.setAttribute(
      'aria-label',
      `${scene.name}${availability ? `. ${availability}` : ''}`,
    );
    button.setAttribute(
      'title',
      `${scene.name}${availability ? ` · ${availability}` : ''}`,
    );
    button.dataset.state = isUnavailable()
      ? 'offline'
      : isPending
        ? 'pending'
        : !selected
          ? 'idle'
          : awaitingDevices
            ? 'awaiting'
            : confirmed
              ? 'confirmed'
              : 'selected';
    setText(button.querySelector('.scene-status'), status);
    setHidden(button.querySelector('.scene-status'), !status);
    if (button.getAttribute('aria-pressed') !== String(selected)) {
      button.setAttribute('aria-pressed', String(selected));
      if (selected) pulse(button, 'lit');
    }
    if (scene.id !== 'scene.all_off') ordered.push(button);
  }
  const orderKey = scenes.map((scene) => scene.id).join('\u0000');
  if (
    sceneOrderKey !== orderKey ||
    refs.sceneGrid.firstElementChild?.classList.contains('section-empty')
  ) {
    if (!presentationHeld(refs.sceneGrid)) {
      refs.sceneGrid.replaceChildren(...ordered);
      sceneOrderKey = orderKey;
    }
  }
}

function requestId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  // The Hub can run on HTTP, where randomUUID is not available.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (letter) => {
    const value = Math.floor(Math.random() * 16);
    return (letter === 'x' ? value : (value & 3) | 8).toString(16);
  });
}

function bedtimeData(payload) {
  const value = payload?.routines?.bedtime;
  return roleName(payload?.role) === 'bed' && value && typeof value === 'object'
    ? value
    : null;
}

function bedtimeOwnedPlan(payload) {
  return payload?.routines?.definitions?.find(
    (definition) =>
      definition.id === payload?.routines?.bedtime?.morningRoutineId &&
      definition.bedtime?.owner === 'bedtime',
  )?.bedtime?.plan;
}

function bedtimeActionButton(label, action, available = true) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'context-action';
  button.dataset.bedtimeAction = action;
  button.dataset.available = String(available);
  button.textContent = label;
  button.addEventListener('click', () => {
    if (action === 'morning' || action === 'clear') void postBedtime(action);
    else openBedtime(action, button);
  });
  return button;
}

function renderBedtime(payload) {
  const bedtime = bedtimeData(payload);
  const busy = pending.has('bedtime');
  const disabled =
    isUnavailable() ||
    busy ||
    !bedtime ||
    payload?.routines?.generation === undefined;
  const now = estimatedServerNow();
  const hour = Number(timeFormat.format(new Date(now)).split(':')[0]);
  const ownedPlan = bedtimeOwnedPlan(payload);
  const ready = bedtime?.ready;
  const scheduledWindow = Number.isFinite(ready?.until) && now < ready.until;
  const buttonPlan = ownedPlan ?? bedtime?.plan;
  const scheduledToday =
    buttonPlan?.mode === 'button' &&
    datePartsFormat.format(new Date(buttonPlan.at)) ===
      datePartsFormat.format(new Date(now));
  const plan = bedtime?.plan ?? (scheduledWindow ? ownedPlan : null);
  setHidden(
    refs.bedtimeDock,
    !bedtime ||
      contextDetailsOpen ||
      musicDetailsOpen ||
      !!refs.contextTitle.textContent,
  );
  setHidden(refs.bedtimeNight, !(hour >= 18 || hour < 4));
  setHidden(
    refs.bedtimeMorning,
    !(scheduledWindow || (!scheduledToday && hour >= 6 && hour < 11)),
  );
  refs.bedtimeNight.disabled = disabled || bedtime?.nightAvailable !== true;
  refs.bedtimeMorning.disabled = disabled || bedtime?.morningAvailable !== true;
  setHidden(refs.bedtimePlan, !plan);
  setText(
    refs.bedtimeEdit,
    plan
      ? `${plan.time} · ${plan.mode === 'auto' ? 'Ljus' : 'Knapp'}${plan.music ? ' + musik' : ''}`
      : '',
  );
  refs.bedtimeEdit.setAttribute(
    'aria-label',
    `Ändra morgonplan ${plan?.time ?? ''}`,
  );
  refs.bedtimeEdit.disabled = disabled;
  refs.bedtimeClear.disabled = disabled;
  const running = (payload?.routines?.runs ?? []).some(
    (run) => run.status === 'running',
  );
  if (running) {
    refs.bedtimeNight.disabled = true;
    refs.bedtimeMorning.disabled = true;
  }
  const skipped = bedtime?.skippedTargets?.length ?? 0;
  setText(
    refs.bedtimeStatus,
    isUnavailable()
      ? 'Frånkopplad'
      : busy
        ? 'Skickar …'
        : skipped
          ? `${skipped} ${skipped === 1 ? 'lampa saknar' : 'lampor saknar'} status`
          : '',
  );
  setHidden(refs.bedtimeStatus, !refs.bedtimeStatus.textContent);
  for (const button of [
    refs.bedtimeNight,
    refs.bedtimeMorning,
    refs.bedtimeClear,
  ])
    button.setAttribute('aria-busy', String(busy));
  syncBedtimeForm();
}

function openBedtime(action = 'start', trigger) {
  const bedtime = bedtimeData(latestPayload);
  if (!bedtime || isUnavailable() || pending.has('bedtime')) return;
  if (action === 'start' && !bedtime.nightAvailable) return;
  const plan =
    bedtime.plan ??
    (bedtime.ready?.until > estimatedServerNow()
      ? bedtimeOwnedPlan(latestPayload)
      : null);
  bedtimeReturnFocus = trigger ?? document.activeElement;
  bedtimeDraft = { action, generation: latestPayload.routines.generation };
  refs.bedtimeTime.value = plan?.time ?? '07:30';
  refs.bedtimeAuto.checked = !plan || plan.mode === 'auto';
  refs.bedtimeButton.checked = plan?.mode === 'button';
  refs.bedtimeNone.checked = false;
  refs.bedtimeMusic.checked =
    plan?.music ??
    (bedtime.settings?.music?.enabled === true &&
      bedtime.musicAvailable === true);
  refs.bedtimeError.hidden = true;
  refs.bedtimeDialog.hidden = false;
  root.inert = true;
  setText(
    refs.bedtimeHeading,
    action === 'start' ? 'När vill du vakna?' : 'Planera nästa morgon',
  );
  syncBedtimeForm();
  refs.bedtimeClose.focus?.();
}

function closeBedtime(confirmed = false) {
  if (pending.has('bedtime') && !confirmed) return;
  refs.bedtimeDialog.hidden = true;
  root.inert = false;
  bedtimeDraft = null;
  const focusTarget =
    confirmed ||
    bedtimeReturnFocus?.disabled ||
    bedtimeReturnFocus?.isConnected === false
      ? refs.contextDetailsButton
      : bedtimeReturnFocus;
  focusTarget?.focus?.();
}

function bedtimeFormValue() {
  const mode = refs.bedtimeNone.checked
    ? 'none'
    : refs.bedtimeButton.checked
      ? 'button'
      : 'auto';
  return {
    wakeTime:
      mode === 'none' &&
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(refs.bedtimeTime.value)
        ? '07:30'
        : refs.bedtimeTime.value,
    mode,
    music:
      mode !== 'none' &&
      bedtimeData(latestPayload)?.musicAvailable === true &&
      refs.bedtimeMusic.checked,
  };
}

/** Describes the next morning with the saved wake settings (Väckning). */
function bedtimeLightSummary(settings, wakeTime) {
  const light = settings?.light;
  const minutes = light?.sunriseMinutes ?? 20;
  const brightness = light?.brightness ?? 40;
  return light?.timing === 'reach' && minutes > 0
    ? `Nästa morgon börjar ljuset ${minutes} minuter före ${wakeTime} och når ${brightness} % kl. ${wakeTime}.`
    : `Nästa morgon kl. ${wakeTime} börjar ljuset öka mjukt${minutes ? ` i ${minutes} minuter` : ''} till ${brightness} %.`;
}

function bedtimeMusicSummary(settings) {
  const music = settings?.music;
  const when =
    !music || music.at === 'sunrise'
      ? ' när ljuset börjar'
      : music.offsetMinutes
        ? ` ${music.offsetMinutes} minuter efter väcktiden`
        : ' vid väcktiden';
  return ` Musik från vald källa${when}, ${
    typeof music?.volume === 'number'
      ? `på ${Math.round(music.volume * 100)} %.`
      : 'med oförändrad volym.'
  }`;
}

function syncBedtimeForm() {
  if (!bedtimeDraft) return;
  const bedtime = bedtimeData(latestPayload);
  const { wakeTime, mode, music } = bedtimeFormValue();
  const busy = pending.has('bedtime');
  const none = mode === 'none';
  const valid = none || /^([01]\d|2[0-3]):[0-5]\d$/.test(wakeTime);
  const unavailable = isUnavailable() || !bedtime;
  refs.bedtimeTime.disabled = busy || none;
  refs.bedtimeTime.required = !none;
  refs.bedtimeAuto.disabled = busy || bedtime?.morningAvailable !== true;
  refs.bedtimeButton.disabled = busy || bedtime?.morningAvailable !== true;
  refs.bedtimeNone.disabled = busy;
  const musicUnavailable =
    !none && refs.bedtimeMusic.checked && bedtime?.musicAvailable !== true;
  refs.bedtimeMusic.disabled =
    busy ||
    none ||
    (bedtime?.musicAvailable !== true && !refs.bedtimeMusic.checked);
  refs.bedtimeClose.disabled = busy;
  refs.bedtimeCancel.disabled = busy;
  for (const time of ['0700', '0730', '0800'])
    document.querySelector(`#bedtime-time-${time}`).disabled = busy || none;
  refs.bedtimeConfirm.disabled =
    busy ||
    unavailable ||
    musicUnavailable ||
    !valid ||
    bedtimeDraft.generation === undefined ||
    (!none && bedtime?.morningAvailable !== true) ||
    (bedtimeDraft.action === 'start' && bedtime?.nightAvailable !== true);
  refs.bedtimeConfirm.setAttribute('aria-busy', String(busy));
  setText(
    refs.bedtimeConfirm,
    busy
      ? 'Skickar …'
      : bedtimeDraft.action === 'plan'
        ? 'Spara morgonen'
        : none
          ? 'Godnatt utan väckning'
          : mode === 'auto'
            ? `Godnatt & väck ${wakeTime}`
            : `Godnatt · visa knapp ${wakeTime}`,
  );
  setText(
    refs.bedtimeSummary,
    unavailable
      ? 'Anslut till Lugn för att spara. Dina val finns kvar.'
      : musicUnavailable
        ? 'Musikspelaren saknar kontakt. Avmarkera musik eller vänta på anslutning.'
        : none
          ? bedtimeDraft.action === 'start'
            ? 'Bara kvällsrutinen. Ingen morgon planeras.'
            : 'Morgonplanen tas bort.'
          : !valid
            ? 'Välj en giltig väcktid.'
            : mode === 'auto'
              ? `${bedtimeLightSummary(bedtime?.settings, wakeTime)}${music ? bedtimeMusicSummary(bedtime?.settings) : ' Ingen musik.'}`
              : `Nästa morgon kl. ${wakeTime} visas God morgon i en timme. Ljuset väntar på ditt tryck.${music ? ' Musik startas först när du trycker.' : ' Ingen musik.'}`,
  );
}

async function postBedtime(action) {
  const bedtime = bedtimeData(latestPayload);
  if (!bedtime || isUnavailable() || pending.has('bedtime')) return;
  const draft = bedtimeDraft;
  const formAction = action === 'start' || action === 'plan';
  if (formAction && (!draft || refs.bedtimeConfirm.disabled)) return;
  if (action === 'morning' && !bedtime.morningAvailable) return;
  const expectedGeneration = formAction
    ? draft.generation
    : latestPayload.routines.generation;
  if (expectedGeneration === undefined) return;
  const body = {
    action,
    ...(formAction
      ? bedtimeFormValue()
      : action === 'morning'
        ? {
            music:
              bedtime.ready?.until > estimatedServerNow() &&
              bedtime.ready.music === true,
          }
        : {}),
    expectedGeneration,
    requestId: requestId(),
  };
  pending.add('bedtime');
  refs.bedtimeError.hidden = true;
  renderContext(latestPayload);
  let settledBySnapshot = false;
  try {
    const result = await postJson(BEDTIME_URL, body, true);
    if (formAction && bedtimeDraft === draft) closeBedtime(true);
    showToast(
      action === 'clear'
        ? 'Morgonplanen är borttagen.'
        : action === 'morning'
          ? 'God morgon är startad.'
          : action === 'start'
            ? 'Godnatt är startad. Morgonvalet är sparat.'
            : 'Morgonvalet är sparat.',
      'success',
    );
    if (result?.snapshot?.state) {
      pending.delete('bedtime');
      settledBySnapshot = acceptPayload(result.snapshot);
    } else {
      await refresh(true);
    }
  } catch (error) {
    const message =
      error?.status === 409
        ? 'Planen har ändrats. Stäng och öppna igen för att se den aktuella planen.'
        : error?.name === 'AbortError' ||
            error?.status === 502 ||
            error?.status === 504
          ? 'Kvittens saknas. Kontrollera status innan du försöker igen.'
          : error?.status === 400 || error?.status === 422
            ? 'Kontrollera väcktiden och dina val. Försök igen.'
            : 'Kunde inte spara. Dina val finns kvar. Försök igen.';
    if (error?.status === 401 || error?.status === 403)
      setConnection(
        'unauthorized',
        'Åtkomsten har gått ut. Öppna kontrollpanelen igen.',
        true,
      );
    if (formAction && bedtimeDraft === draft) {
      setText(refs.bedtimeError, message);
      refs.bedtimeError.hidden = false;
    } else showToast(message, 'error');
  } finally {
    const wasPending = pending.delete('bedtime');
    if (wasPending || !settledBySnapshot) renderContext(latestPayload);
  }
}

// Optional Lugn 2 projections are independent of room state. Older servers may
// omit them, and an empty/disabled template never creates a control implicitly.
function contextData(payload) {
  const routines = payload?.routines;
  const definitions = Array.isArray(routines?.definitions)
    ? routines.definitions.filter(
        (item) =>
          item && typeof item.id === 'string' && typeof item.name === 'string',
      )
    : [];
  const runs = Array.isArray(routines?.runs) ? routines.runs : [];
  const now = estimatedServerNow();
  const bedtime = bedtimeData(payload);
  const bedtimeOwnedIds = new Set(
    bedtime ? [bedtime.nightRoutineId, bedtime.morningRoutineId] : [],
  );
  const next = (Array.isArray(routines?.next) ? routines.next : [])
    .filter(
      (item) =>
        Number.isFinite(item?.at) &&
        item.at > now &&
        definitions.some(
          (definition) =>
            definition.id === item.routineId &&
            (bedtimeOwnedIds.has(definition.id) ||
              (definition.enabled === true && definition.schedule)),
        ),
    )
    .sort((a, b) => a.at - b.at);
  const scenes = getSceneList(payload);
  const suggestions = (
    Array.isArray(payload?.intelligence?.suggestions)
      ? payload.intelligence.suggestions
      : []
  ).filter(
    (item) =>
      item &&
      typeof item.id === 'string' &&
      typeof item.title === 'string' &&
      Number.isFinite(item.expiresAt) &&
      item.expiresAt > now &&
      (item.kind === 'scene'
        ? scenes.some((scene) => scene.id === item.sceneId)
        : item.kind === 'optical' &&
          !!payload?.state?.music?.devices?.[item.target]),
  );
  return { definitions, runs, next, suggestions };
}

function occurrenceLabel(at) {
  return `${dateFormat.format(new Date(at))} kl. ${timeFormat.format(new Date(at))}`;
}

function contextAction(kind, id, action, label, minutes) {
  // A server-observed run can be cancelled even if its Start response was lost.
  const pendingKey = `${kind}:${id}${kind === 'routine' && action === 'cancel' ? ':cancel' : ''}`;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'context-action';
  button.dataset.action = action;
  button.dataset.kind = kind;
  button.dataset.id = id;
  button.dataset.pendingKey = pendingKey;
  button.textContent = label;
  button.disabled = isUnavailable() || pending.has(pendingKey);
  button.setAttribute('aria-busy', String(pending.has(pendingKey)));
  button.addEventListener('click', () => {
    syncContextButtons(button.parentElement ?? refs.contextList);
    if (button.disabled) return;
    void runCommand(pendingKey, {
      id,
      action,
      ...(kind === 'routine' ? { requestId: requestId() } : {}),
      ...(minutes ? { minutes } : {}),
    });
  });
  return button;
}

function routineActions(definition, run, occurrence) {
  if (definition.enabled !== true && run?.status !== 'running') return [];
  // Start and Cancel have separate, permanent identities in a routine row.
  // A status update can enable Cancel without replacing a focused Start button.
  const actions = [
    contextAction('routine', definition.id, 'start', 'Starta'),
    contextAction('routine', definition.id, 'cancel', 'Avbryt'),
  ];
  if (
    occurrence ||
    definition.id === bedtimeData(latestPayload)?.morningRoutineId
  )
    actions.push(
      contextAction('routine', definition.id, 'snooze', 'Skjut upp 10 min', 10),
    );
  if (occurrence)
    actions.push(contextAction('routine', definition.id, 'skip', 'Hoppa över'));
  return actions;
}

// Structural changes wait until the current gesture or keyboard focus leaves.
// Sensor truth and camera permission/media revocation still update immediately.
function presentationHeld(container) {
  const held =
    interactionPointers.size > 0 ||
    (document.activeElement && container?.contains?.(document.activeElement));
  if (held) presentationDeferred = true;
  return held;
}

function setContextDetailsOpen(open) {
  if (open && musicDetailsOpen) setMusicDetailsOpen(false);
  if (open) {
    // Open directly on the active routine so its stop/snooze controls remain
    // one navigation away even while music or a camera occupies the window.
    const runningIds = new Set(
      contextData(latestPayload)
        .runs.filter((run) => run?.status === 'running')
        .map((run) => run.routineId),
    );
    const activePage = contextItems.findIndex((item) =>
      Array.from(item.children[2]?.children ?? []).some(
        (button) =>
          button.dataset.kind === 'routine' &&
          button.dataset.action === 'cancel' &&
          runningIds.has(button.dataset.id),
      ),
    );
    if (activePage >= 0) {
      contextPage = activePage;
      renderContextPage();
    }
  }
  contextDetailsOpen = open;
  refs.contextPanel.hidden = !open;
  refs.sceneGrid.hidden = open || musicDetailsOpen;
  refs.contextStrip.hidden =
    open || musicDetailsOpen || !refs.contextTitle.textContent;
  renderScenes(latestPayload);
  renderBedtime(latestPayload);
  refs.contextDetailsButton.setAttribute('aria-expanded', String(open));
  if (open) refs.contextPanel.focus?.();
}

function renderContextPage() {
  const pages = Math.max(1, contextItems.length);
  contextPage = Math.min(contextPage, pages - 1);
  for (const [index, item] of contextItems.entries())
    item.hidden = index !== contextPage;
  refs.contextPrevious.disabled = contextPage === 0;
  refs.contextNext.disabled = contextPage === pages - 1;
  setText(refs.contextPageLabel, `${contextPage + 1} / ${pages}`);
}

function renderContext(payload) {
  const data = contextData(payload);
  const { definitions, runs, next, suggestions } = data;
  const bedtimeProjection = bedtimeData(payload);
  refs.contextDetailsButton.hidden = false;
  const running = runs.find(
    (run) =>
      run?.status === 'running' &&
      (definitions.some((item) => item.id === run.routineId) ||
        [
          bedtimeProjection?.nightRoutineId,
          bedtimeProjection?.morningRoutineId,
        ].includes(run.routineId)),
  );
  const wake = next.find(
    (item) =>
      definitions.find((definition) => definition.id === item.routineId)
        ?.kind === 'good_morning',
  );
  const hour = Number(
    timeFormat.format(new Date(estimatedServerNow())).split(':')[0],
  );
  const bedtime =
    roleName(payload?.role) === 'bed' && (hour >= 18 || hour < 6)
      ? definitions.find(
          (item) => item.kind === 'good_night' && item.enabled === true,
        )
      : null;
  let title = '',
    description = '',
    actions = [];
  if (running) {
    const definition = definitions.find(
      (item) => item.id === running.routineId,
    ) ?? {
      id: running.routineId,
      name:
        running.routineId === bedtimeProjection?.nightRoutineId
          ? 'Godnatt'
          : 'God morgon',
    };
    title = definition.name;
    description = `Pågår · steg ${running.stepIndex + 1} av ${definition.steps?.length ?? '—'}`;
    actions = [['routine', definition.id, 'cancel', 'Avbryt']];
    if (
      bedtimeProjection &&
      running.routineId === bedtimeProjection.morningRoutineId
    )
      actions.push(['routine', definition.id, 'snooze', '10 min senare', 10]);
  } else if (bedtimeProjection) {
    // The compact dock owns evening/morning entry points on current servers.
  } else if (roleName(payload?.role) === 'bed' && bedtime) {
    title = bedtime.name;
    description = wake
      ? `Väckning ${occurrenceLabel(wake.at)}`
      : 'Din valda kvällsrutin';
    actions = [['routine', bedtime.id, 'start', 'Starta']];
  } else if (roleName(payload?.role) === 'bed' && wake) {
    title = definitions.find((item) => item.id === wake.routineId).name;
    description = `Planerad ${occurrenceLabel(wake.at)}`;
    actions = [
      ['routine', wake.routineId, 'snooze', '10 min senare', 10],
      ['routine', wake.routineId, 'skip', 'Hoppa över'],
    ];
  } else if (roleName(payload?.role) === 'desk' && suggestions.length) {
    const suggestion = suggestions[0];
    title = suggestion.title;
    description = suggestion.reason;
    actions = [
      ['suggestion', suggestion.id, 'accept', 'Välj'],
      ['suggestion', suggestion.id, 'dismiss', 'Inte nu'],
    ];
  }
  if (title && isUnavailable())
    description = `Senast rapporterat · ${description}`;
  setText(refs.contextTitle, title);
  setText(refs.contextDescription, description);
  const summary = running
    ? 'Pågår'
    : bedtimeProjection?.ready?.until > estimatedServerNow()
      ? 'Morgon redo'
      : next[0]
        ? `Nästa ${timeFormat.format(new Date(next[0].at))}`
        : '';
  setText(
    refs.contextDetailsButton,
    `Rutiner${summary ? ` · ${summary}` : ''}`,
  );
  const key = JSON.stringify(actions);
  if (key !== contextRenderKey && !presentationHeld(refs.contextActions)) {
    refs.contextActions.replaceChildren(
      ...actions.map((args) => contextAction(...args)),
    );
    contextRenderKey = key;
  }
  setHidden(refs.contextStrip, contextDetailsOpen || !title);
  syncContextButtons(refs.contextActions, data);
  renderBedtime(payload);
  const listKey = JSON.stringify([data, bedtimeProjection, isUnavailable()]);
  if (listKey === contextListKey) {
    syncContextButtons(refs.contextList, data);
    return;
  }
  const items = [];
  if (bedtimeProjection) {
    const projectedPlan = Object.hasOwn(bedtimeProjection, 'plan')
      ? bedtimeProjection.plan
      : bedtimeOwnedPlan(payload);
    const ready =
      Number.isFinite(bedtimeProjection.ready?.until) &&
      bedtimeProjection.ready.until > estimatedServerNow()
        ? bedtimeProjection.ready
        : null;
    const morningRun = runs.find(
      (item) =>
        item?.routineId === bedtimeProjection.morningRoutineId &&
        item.status === 'running',
    );
    const nightRun = runs.find(
      (item) =>
        item?.routineId === bedtimeProjection.nightRoutineId &&
        item.status === 'running',
    );
    const snoozed = next.find(
      (item) => item.routineId === bedtimeProjection.morningRoutineId,
    );
    const plan =
      projectedPlan ?? (ready || snoozed ? bedtimeOwnedPlan(payload) : null);
    const wakeChoice = plan
      ? `${plan.time} · ${plan.mode === 'auto' ? 'Ljus' : 'Knapp'}${plan.music ? ' + musik' : ''}`
      : '';
    const planStatus = morningRun
      ? `Pågår · steg ${morningRun.stepIndex + 1}.`
      : ready
        ? `Redo · knapp kl. ${plan?.time ?? timeFormat.format(new Date(ready.until - 3600000))}${ready.music ? ' + musik' : ''}, till ${timeFormat.format(new Date(ready.until))}.`
        : projectedPlan
          ? `Planerad ${occurrenceLabel(plan.at)} · ${wakeChoice}.`
          : snoozed
            ? `Uppskjuten till ${occurrenceLabel(snoozed.at)}${wakeChoice ? ` · ${wakeChoice}` : ''}.`
            : 'Ingen morgon planerad.';
    const lastMorningRun = runs
      .filter((item) => item?.routineId === bedtimeProjection.morningRoutineId)
      .at(-1);
    const history =
      lastMorningRun && lastMorningRun.status !== 'running'
        ? [
            {
              failed: 'Senast misslyckades',
              cancelled: 'Senast avbröts',
              completed: 'Senast avslutades',
            }[lastMorningRun.status] ?? '',
            lastMorningRun.reason ?? '',
            ...(Array.isArray(lastMorningRun.warnings)
              ? lastMorningRun.warnings
              : []),
          ]
            .filter(Boolean)
            .join(' · ')
        : '';
    const planActions = morningRun
      ? [
          contextAction(
            'routine',
            bedtimeProjection.morningRoutineId,
            'cancel',
            'Avbryt',
          ),
          contextAction(
            'routine',
            bedtimeProjection.morningRoutineId,
            'snooze',
            'Skjut upp 10 min',
            10,
          ),
        ]
      : ready
        ? routineActions(
            definitions.find(
              (item) => item.id === bedtimeProjection.morningRoutineId,
            ) ?? { id: bedtimeProjection.morningRoutineId, enabled: true },
            null,
            {
              routineId: bedtimeProjection.morningRoutineId,
              at: ready.until - 3600000,
            },
          )
        : [];
    items.push(
      contextItem(
        'Morgonplan',
        `${isUnavailable() ? 'Frånkopplad · ' : ''}${planStatus}${history ? ` Senaste körning: ${history}.` : ''}`,
        planActions,
      ),
    );
    if (nightRun)
      items.push(
        contextItem('Kvällsrutin', `Pågår · steg ${nightRun.stepIndex + 1}.`, [
          contextAction(
            'routine',
            bedtimeProjection.nightRoutineId,
            'cancel',
            'Avbryt',
          ),
        ]),
      );
    items.push(
      contextItem(
        'Kväll och morgon',
        'Starta när du vill eller ändra morgonplanen.',
        [
          bedtimeActionButton(
            'Godnatt',
            'start',
            bedtimeProjection.nightAvailable === true && !running,
          ),
          bedtimeActionButton(
            'God morgon',
            'morning',
            bedtimeProjection.morningAvailable === true && !running,
          ),
          bedtimeActionButton(
            'Planera morgonen',
            'plan',
            bedtimeProjection.morningAvailable === true,
          ),
          ...(plan ? [bedtimeActionButton('Ta bort plan', 'clear')] : []),
        ],
      ),
    );
  }
  for (const definition of definitions) {
    if (
      bedtimeProjection &&
      definition.enabled !== true &&
      ['good-night', 'good-morning'].includes(definition.id) &&
      ['good_night', 'good_morning'].includes(definition.kind)
    )
      continue;
    const run = runs.find(
      (item) => item?.routineId === definition.id && item.status === 'running',
    );
    const last = runs
      .filter((item) => item?.routineId === definition.id)
      .at(-1);
    const occurrence = next.find((item) => item.routineId === definition.id);
    const status = run
      ? 'Pågår. Avbryt stoppar kommande steg.'
      : definition.enabled !== true
        ? 'Avstängd. Aktivera i webbpanelen.'
        : occurrence
          ? `Nästa: ${occurrenceLabel(occurrence.at)}`
          : 'Ingen kommande tid planerad. Starta när du vill.';
    const result =
      !run && last
        ? ({
            failed: 'Senaste körningen misslyckades.',
            cancelled: 'Senaste körningen avbröts.',
            completed: 'Senaste körningen avslutades.',
          }[last.status] ?? '')
        : '';
    if (
      bedtimeProjection &&
      [
        bedtimeProjection.nightRoutineId,
        bedtimeProjection.morningRoutineId,
      ].includes(definition.id)
    )
      continue;
    items.push(
      contextItem(
        definition.name,
        `${status} ${result} ${last?.reason ?? ''}`.trim(),
        routineActions(definition, run, occurrence),
        `routine:${definition.id}`,
      ),
    );
  }
  for (const suggestion of suggestions) {
    items.push(
      contextItem(
        suggestion.title,
        suggestion.reason,
        [
          contextAction('suggestion', suggestion.id, 'accept', 'Välj'),
          contextAction('suggestion', suggestion.id, 'reject', 'Avvisa'),
          contextAction('suggestion', suggestion.id, 'dismiss', 'Inte nu'),
        ],
        `suggestion:${suggestion.id}`,
      ),
    );
  }
  if (!items.length)
    items.push(
      contextItem(
        'Inga rutiner eller förslag',
        'Konfigurera rutiner och förslag i webbpanelen.',
        [],
      ),
    );
  if (presentationHeld(refs.contextList)) {
    // Keep the action nodes under the hand/focus, but never freeze factual text.
    for (const current of contextItems) {
      const fresh = items.find(
        (item) => item.dataset.contextKey === current.dataset.contextKey,
      );
      if (fresh) {
        setText(
          current.querySelector('.context-item-title'),
          fresh.querySelector('.context-item-title').textContent,
        );
        setText(
          current.querySelector('.context-item-copy'),
          fresh.querySelector('.context-item-copy').textContent,
        );
      }
    }
    syncContextButtons(refs.contextList, data);
    return;
  }
  contextListKey = listKey;
  contextItems = items;
  refs.contextList.replaceChildren(...items);
  renderContextPage();
  syncContextButtons(refs.contextList, data);
}

function syncContextButtons(container, data = contextData(latestPayload)) {
  for (const child of container.children) {
    if (child.className === 'context-action') {
      if (child.dataset.bedtimeAction) {
        const busy = pending.has('bedtime');
        child.disabled =
          isUnavailable() || busy || child.dataset.available !== 'true';
        child.setAttribute('aria-busy', String(busy));
        continue;
      }
      const busy = pending.has(child.dataset.pendingKey);
      const definition = data.definitions.find(
        (item) => item.id === child.dataset.id,
      );
      const running = data.runs.some(
        (item) =>
          item.routineId === child.dataset.id && item.status === 'running',
      );
      const occurrence = data.next.some(
        (item) => item.routineId === child.dataset.id,
      );
      const morning =
        child.dataset.id === bedtimeData(latestPayload)?.morningRoutineId;
      const ready =
        morning &&
        bedtimeData(latestPayload)?.ready?.until > estimatedServerNow();
      const available =
        child.dataset.kind === 'suggestion'
          ? data.suggestions.some((item) => item.id === child.dataset.id)
          : child.dataset.action === 'cancel'
            ? running
            : child.dataset.action === 'start'
              ? definition?.enabled === true && !running
              : child.dataset.action === 'snooze'
                ? running
                  ? morning
                  : occurrence || ready
                : !running && (occurrence || ready);
      child.disabled = isUnavailable() || busy || !available;
      child.setAttribute('aria-busy', String(busy));
    } else syncContextButtons(child, data);
  }
}

function contextItem(title, description, actions, key = title) {
  const item = document.createElement('article');
  item.className = 'context-item';
  item.dataset.contextKey = key;
  const heading = document.createElement('h3');
  heading.className = 'context-item-title';
  heading.textContent = title;
  const copy = document.createElement('p');
  copy.className = 'context-item-copy';
  copy.textContent = description;
  const controls = document.createElement('div');
  controls.className = 'context-actions';
  controls.append(...actions);
  item.append(heading, copy, controls);
  return item;
}

function renderArtwork(payload, target) {
  const art = payload?.artwork?.[target];
  // Keep artwork local. Never load arbitrary external metadata URLs in a Hub.
  const safePath =
    typeof art?.url === 'string' &&
    /^\/(?!\/)/.test(art.url) &&
    !/[\\\x00-\x20]/.test(art.url);
  const url =
    target && art?.status === 'available' && safePath ? art.url : null;
  // The server may withdraw its artwork as soon as playback pauses. Keep the
  // already loaded image only while this same player's pause grace is active.
  if (
    !url &&
    art?.status !== 'available' &&
    target === artworkTarget &&
    artworkContext === musicPauseKey &&
    (musicPauseDeadline !== null ||
      ((musicMenuOpen || musicDetailsOpen) &&
        !isUnavailable() &&
        musicObservationTrusted(payload, target) &&
        payload?.state?.music?.devices?.[target]?.availability ===
          'available' &&
        ['paused', 'idle'].includes(
          payload?.state?.music?.devices?.[target]?.observed?.playback,
        ))) &&
    refs.musicArtwork.dataset.state === 'available' &&
    !refs.musicArtworkImage.hidden
  )
    return;
  const key = JSON.stringify([target, url, art?.status]);
  if (key === artworkKey) {
    if (url) artworkContext = musicPauseKey;
    return;
  }
  artworkKey = key;
  artworkTarget = target;
  artworkContext = musicPauseKey;
  root.dataset.artColor = 'false';
  refs.musicArtworkImage.hidden = true;
  refs.musicArtwork.dataset.state = url ? 'loading' : 'missing';
  if (refs.musicArtworkImage.dataset)
    refs.musicArtworkImage.dataset.trimming = 'false';
  if (url) refs.musicArtworkImage.setAttribute('src', url);
}

// Sample only the local, server-authorized artwork, once per image load. Keep
// the colors dark enough for the existing light text and night-time palette.
function updateArtworkColor(image) {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return;
    context.drawImage(image, 0, 0, 16, 16);
    const pixels = context.getImageData(0, 0, 16, 16).data;
    const sum = [0, 0, 0];
    let weight = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const a = pixels[i + 3];
      if (a < 128) continue;
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      const brightness = (r + g + b) / 3;
      if (brightness < 12 || brightness > 245) continue;
      const w = 1 + (Math.max(r, g, b) - Math.min(r, g, b)) / 128;
      sum[0] += r * w;
      sum[1] += g * w;
      sum[2] += b * w;
      weight += w;
    }
    if (!weight) return;
    const colors = sum.map((value) => value / weight);
    artTheme = artPalette(colors);
    root.dataset.artColor = 'true';
    syncArtTheme();
  } catch {
    // Missing canvas support or inaccessible image: retain the neutral palette.
    root.dataset.artColor = 'false';
  }
}

// A light, saturated accent and dark, tinted grounds from one average color.
function artPalette([r, g, b]) {
  const [rr, gg, bb] = [r / 255, g / 255, b / 255];
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const lightness = (max + min) / 2;
  const delta = max - min;
  let hue = 0;
  if (delta) {
    hue =
      max === rr
        ? ((gg - bb) / delta + 6) % 6
        : max === gg
          ? (bb - rr) / delta + 2
          : (rr - gg) / delta + 4;
    hue *= 60;
  }
  const saturation = delta ? delta / (1 - Math.abs(2 * lightness - 1)) : 0;
  const hsl = (s, l, a = 1) => {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = l - c / 2;
    const [r1, g1, b1] =
      hue < 60
        ? [c, x, 0]
        : hue < 120
          ? [x, c, 0]
          : hue < 180
            ? [0, c, x]
            : hue < 240
              ? [0, x, c]
              : hue < 300
                ? [x, 0, c]
                : [c, 0, x];
    const channel = (value) => Math.round((value + m) * 255);
    return `rgba(${channel(r1)}, ${channel(g1)}, ${channel(b1)}, ${a})`;
  };
  // Grey artwork keeps a quiet, nearly neutral theme instead of an invented hue.
  const s =
    saturation < 0.08 ? 0.04 : Math.min(0.72, Math.max(0.38, saturation));
  return {
    accent: hsl(s, 0.7),
    deep: hsl(s * 0.55, 0.095),
    panel: hsl(s * 0.5, 0.15),
    glow: hsl(s, 0.5, 0.34),
    glowSoft: hsl(s, 0.45, 0.16),
    tint: hsl(s * 0.6, 0.85, 0.07),
    tint2: hsl(s * 0.6, 0.85, 0.11),
  };
}

// The cover colors never go on the root: a custom property changed there
// restyles the whole page (60 to 120 ms on a Hub, at every play/pause and track
// change). They are set on the two places that use them (the music column and
// the print card) and on two background layers. The background cross-fades:
// the layer that is not showing is given the new colors and fades in over the
// one that is, by opacity, so the compositor does it. The cards that carry a
// theme color fade it themselves in CSS. A change that arrives during a fade
// waits for it, so the visible blend is never cut short.
const themeLayers = [0, 1].map((index) => {
  const layer = document.createElement('div');
  layer.className = index === 0 ? 'theme-bg on' : 'theme-bg';
  layer.setAttribute?.('aria-hidden', 'true');
  return layer;
});
root.prepend?.(...themeLayers);
let themeLive = 0;
let themeFadeTimer;
let themeFading = false;

function endThemeFade() {
  window.clearTimeout(themeFadeTimer);
  if (!themeFading) return;
  themeFading = false;
  const done = themeLayers[themeLive ^ 1];
  done.classList.remove('on', 'fading');
  // Picks up a change that came in meanwhile.
  syncArtTheme();
}
for (const layer of themeLayers)
  layer.addEventListener?.('transitionend', (event) => {
    if (
      themeFading &&
      event.target === layer &&
      event.propertyName === 'opacity' &&
      layer === themeLayers[themeLive]
    )
      endThemeFade();
  });

// Gives a layer the cover colors, or the room's own when there are none.
function paintThemeLayer(layer, theme) {
  const style = layer.style;
  if (!style) return;
  for (const [key, property] of [
    ['deep', '--tb-deep'],
    ['glow', '--tb-glow'],
    ['glowSoft', '--tb-glow-soft'],
  ]) {
    if (theme) style.setProperty(property, theme[key]);
    else style.removeProperty?.(property);
  }
  layer.classList.toggle('themed', !!theme);
}

// Fades the background to `theme` (or to the room's own palette for null).
function fadeThemeBackground(theme) {
  const next = themeLayers[themeLive ^ 1];
  paintThemeLayer(next, theme);
  // Off screen the fade would run on the main thread for 1.4 s (a hidden
  // layer is not composited) and nobody would see it: the layers swap at once.
  if (!homeOnScreen()) {
    next.classList.add('on');
    themeLayers[themeLive].classList.remove('on', 'fading');
    themeLive ^= 1;
    return;
  }
  themeFading = true;
  // The one showing steps under the incoming one.
  themeLayers[themeLive].classList.remove('fading');
  next.classList.add('fading', 'on');
  themeLive ^= 1;
  // Only a safety net: a hidden page never finishes its transition.
  window.clearTimeout(themeFadeTimer);
  themeFadeTimer = window.setTimeout(endThemeFade, 4000);
}

function themeHosts() {
  return [
    document.querySelector('.music-section'),
    document.getElementById?.('print-activity'),
  ].filter((host) => host?.style);
}

// The artwork theme applies only while music plays with known artwork.
let themeSignature = null;
function syncArtTheme() {
  if (!root.style) return;
  const names = {
    accent: '--art-accent',
    deep: '--art-deep',
    panel: '--art-panel',
    glow: '--art-glow',
    glowSoft: '--art-glow-soft',
  };
  const active =
    !!artTheme &&
    root.dataset.artColor === 'true' &&
    root.dataset.musicPlaying === 'true';
  const signature = active ? JSON.stringify(artTheme) : '';
  const theme = active ? artTheme : null;
  const apply = () => {
    for (const host of themeHosts())
      for (const [key, property] of Object.entries(names)) {
        if (theme) host.style.setProperty(property, theme[key]);
        else host.style.removeProperty?.(property);
      }
    root.dataset.themed = String(active);
  };
  if (themeSignature === null || signature === themeSignature) {
    // The first sync, or nothing new: set the colors, no fade.
    apply();
    if (themeSignature === null) {
      paintThemeLayer(themeLayers[themeLive], theme);
    }
    themeSignature = signature;
  } else if (!themeFading) {
    apply();
    fadeThemeBackground(theme);
    themeSignature = signature;
  }
}

function renderEnvironment(environment) {
  const metrics =
    environment && typeof environment === 'object' ? environment : {};
  for (const [name, elements] of metricRefs) {
    const metric = metrics[name];
    const value = metric?.value;
    const observedAt = metric?.observedAt;
    const unit = typeof metric?.unit === 'string' ? metric.unit : '';
    const valid = typeof value === 'number' && Number.isFinite(value);
    elements.row.dataset.state = valid ? 'available' : 'missing';
    if (!valid) {
      setText(elements.value, '—');
      delete elements.value.dataset.value;
      setText(elements.state, 'Ingen sensordata');
      continue;
    }
    const formatter =
      name === 'temperature' || name === 'pm25'
        ? environmentNumberFormatWithFractions
        : environmentNumberFormat;
    const formatted = formatter.format(value);
    const displayKey = `${formatted} ${unit}`;
    if (elements.value.dataset.value !== displayKey) {
      const unitLabel = document.createElement('span');
      unitLabel.className = 'metric-unit';
      unitLabel.textContent = unit ? ` ${unit}` : '';
      elements.value.replaceChildren(
        document.createTextNode(formatted),
        unitLabel,
      );
      elements.value.dataset.value = displayKey;
    }
    const freshTime =
      typeof observedAt === 'number' && Number.isFinite(observedAt)
        ? observedAt
        : 0;
    const stale =
      freshTime > 0 && Date.now() - freshTime > SENSOR_STALE_AFTER_MS;
    elements.row.dataset.state =
      isUnavailable() || stale ? 'stale' : 'available';
    setText(
      elements.state,
      isUnavailable()
        ? 'Senast känt'
        : stale
          ? 'Gammalt värde'
          : freshTime > 0
            ? ''
            : 'Mättid saknas',
    );
    if (freshTime === 0 && !isUnavailable())
      elements.row.dataset.state = 'unknown';
  }
}

// The doorway sensor's own reading. Lugn acts on the engine's presence, which
// is the radar's while the radar is in charge, so then it is read from here.
function doorwayPresence(payload) {
  const sources = payload?.presenceSources;
  if (sources?.selected === 'shelly')
    return {
      state: sources.stl27.state,
      personCount: sources.stl27.count,
    };
  return payload?.state?.presence;
}

function renderRoomPresence(payload) {
  const presence = doorwayPresence(payload);
  if (presence?.exitPending) {
    setText(refs.roomPresence, 'Rummet verkar tomt · släcker snart');
    return;
  }
  if (presence?.state === 'confirmed_empty') {
    setText(refs.roomPresence, 'Rummet är tomt');
    return;
  }
  if (presence?.state !== 'occupied') {
    setText(refs.roomPresence, 'Närvaro okänd');
    return;
  }
  const count = presence.personCount;
  if (!Number.isInteger(count) || count < 1) {
    setText(refs.roomPresence, 'Antal okänt');
    return;
  }
  setText(refs.roomPresence, `${count} ${count === 1 ? 'person' : 'personer'}`);
}

function musicDevices(payload) {
  const devices = payload?.state?.music?.devices;
  if (!devices || typeof devices !== 'object') return [];
  return Object.entries(devices).filter(
    ([target, device]) =>
      target.startsWith('music.') && device && typeof device === 'object',
  );
}

function volumeFraction(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : null;
}

function formatVolume(value) {
  return value === null ? '—' : `${Math.round(value * 100)}%`;
}

function formatVolumeOffset(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const percentagePoints = Math.round(Math.abs(value) * 100);
  if (percentagePoints === 0) return '0 pp';
  return `${value < 0 ? '−' : '+'}${percentagePoints} pp`;
}

function renderVolumeAuthority(payload, target) {
  const policy = payload?.musicVolumePolicies?.[target];
  const busy = pending.has(`volume-authority:${target}`);
  const blocked = policy?.authorityControlBlocked;
  const observationsUntrusted = !musicObservationTrusted(payload, target);
  const unavailable = isUnavailable() || observationsUntrusted;
  const disabled =
    unavailable ||
    !policy ||
    blocked !== null ||
    busy ||
    pending.has(`music:${target}`) ||
    pending.has(`music-preset:${target}`);
  for (const [button, selected] of [
    [
      refs.musicVolumeAuto,
      policy?.mode ? policy.mode === 'auto' : policy?.activeOwner === 'lugn',
    ],
    [
      refs.musicVolumeManual,
      policy?.mode
        ? policy.mode === 'manual'
        : policy?.activeOwner === 'manual',
    ],
  ]) {
    button.disabled = disabled;
    button.setAttribute('aria-pressed', String(!unavailable && selected));
    button.setAttribute('aria-busy', String(busy));
  }
  syncSegment(refs.musicVolumeAuto.parentElement);
  const reason = isUnavailable()
    ? 'Lugn svarar inte · försök när kontakten är tillbaka'
    : observationsUntrusted
      ? 'Spelarstatus saknar kontakt · vänta på tillförlitlig volym'
      : !policy
        ? 'Väntar på volymstatus'
        : busy
          ? 'Byter volymstyrning …'
          : blocked === 'volume_unavailable'
            ? 'Spelaren saknar tillförlitlig volym · vänta på status'
            : blocked === 'volume_pending'
              ? 'Väntar på volymkvittens · försök igen när spelaren svarat'
              : blocked === 'fade_active'
                ? 'Volymen tonas · vänta tills toningen är klar'
                : policy.mode === 'manual' || policy.selectorIntent
                  ? 'Manuellt läge · behålls tills du väljer Auto'
                  : '';
  setText(refs.musicAuthorityState, reason);
  setHidden(refs.musicAuthorityState, !reason);
  // The selector itself shows the mode; only a blocked selector earns a line.
  volumeAuthorityNotice =
    Boolean(reason) && (unavailable || !policy || (!busy && Boolean(blocked)));
  syncVolumeNotice();
}

function syncVolumeNotice() {
  const authority = volumeAuthorityNotice && !volumeCommandNotice;
  refs.musicCommandState.dataset.notice = String(volumeCommandNotice);
  refs.musicAuthorityState.dataset.notice = String(authority);
  root.dataset.volumeNotice = String(volumeCommandNotice || authority);
}

function musicObservationTrusted(payload, target) {
  return (
    payload?.musicObservationConnected !== false &&
    payload?.musicObservationTrust?.[target] !== false
  );
}

function clearComputerMediaDisplay() {
  computerMediaDisplay = null;
  window.clearTimeout(computerMediaPauseTimer);
  computerMediaPauseTimer = undefined;
  window.clearTimeout(computerMediaLabelTimer);
  computerMediaLabelTimer = undefined;
}

function clearMusicPause() {
  window.clearTimeout(musicPauseTimer);
  musicPauseTimer = undefined;
  window.clearTimeout(musicPauseLabelTimer);
  musicPauseLabelTimer = undefined;
  musicPauseDeadline = null;
  musicWasPlaying = false;
  receiverMediaDisplay = null;
}

function updateMusicPause(payload, target, observed, isPlaying, reportedOnly) {
  const key = JSON.stringify([
    target,
    observed.source ?? null,
    payload?.instanceId ?? null,
  ]);
  if (
    key !== musicPauseKey ||
    reportedOnly ||
    ['off', 'unknown'].includes(observed.playback)
  ) {
    clearMusicPause();
    musicPauseKey = key;
  }
  if (reportedOnly || ['off', 'unknown'].includes(observed.playback)) return;
  if (isPlaying) {
    clearMusicPause();
    musicWasPlaying = true;
    if (
      !payload?.computerNowPlaying?.[target] &&
      typeof observed.title === 'string' &&
      observed.title.trim()
    )
      receiverMediaDisplay = {
        title: observed.title.trim(),
        artist: observed.artist,
      };
    return;
  }
  if (musicWasPlaying && musicPauseDeadline === null) {
    musicPauseDeadline = monotonicNow() + MEDIA_PAUSE_GRACE_MS;
    musicPauseTimer = window.setTimeout(() => {
      clearMusicPause();
      if (!stopped && latestPayload) renderMusic(latestPayload);
    }, MEDIA_PAUSE_GRACE_MS);
    // Redraw once when the title turns into "last played" (a little after,
    // so a timer that fires early still finds the pause old).
    musicPauseLabelTimer = window.setTimeout(() => {
      musicPauseLabelTimer = undefined;
      if (!stopped && latestPayload) renderMusic(latestPayload);
    }, MEDIA_PAUSE_PLAIN_MS + 50);
  }
}

// True from half a minute into a pause: the title then reads as last played.
function musicPauseIsOld() {
  return (
    musicPauseDeadline === null ||
    monotonicNow() >=
      musicPauseDeadline - MEDIA_PAUSE_GRACE_MS + MEDIA_PAUSE_PLAIN_MS
  );
}

function compactMediaText(value, limit) {
  const text =
    typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  const characters = Array.from(text);
  if (characters.length <= limit) return text;
  const prefix = characters.slice(0, limit - 1).join('');
  const space = prefix.lastIndexOf(' ');
  return `${(space >= limit * 0.6 ? prefix.slice(0, space) : prefix).trimEnd()}…`;
}

function renderComputerMediaTitle(media, status) {
  setText(refs.musicTitle, compactMediaText(media.title, 56));
  setText(refs.musicSource, 'Optical');
  setText(refs.musicArtist, compactMediaText(media.artist, 42));
  refs.musicArtist.hidden = !refs.musicArtist.textContent;
  setText(refs.musicPlayerStatus, status);
}

function renderComputerNowPlaying(
  payload,
  target,
  device,
  connected,
  reportedOnly,
  playbackLabel,
) {
  const projections = payload?.computerNowPlaying;
  const projection = projections?.[target];
  if (!projection || typeof projection !== 'object') {
    clearComputerMediaDisplay();
    return;
  }

  // The API only includes this projection when the configured Optical input is
  // actually observed. Keep that source visible even while the HA report is
  // stale, so the receiver's preset number never replaces the computer state.
  const observed = device.observed ?? {};
  const source =
    typeof observed.source === 'string' && observed.source.trim()
      ? observed.source.trim()
      : 'Optical';
  setText(refs.musicSource, 'Optical');
  const status = projection.status;
  const key = JSON.stringify([
    target,
    projection.deviceId,
    source,
    payload?.state?.computer?.devices?.[projection.deviceId]?.sessionId ?? null,
    payload?.instanceId ?? null,
  ]);
  if (computerMediaDisplay?.key !== key) clearComputerMediaDisplay();
  const freshPlaying =
    !reportedOnly &&
    connected &&
    device.availability === 'available' &&
    musicObservationTrusted(payload, target) &&
    observed.playback === 'playing';

  const computer = payload?.state?.computer?.devices?.[projection.deviceId];
  const refreshingMedia =
    status === 'unavailable' &&
    computer?.availability === 'online' &&
    computer?.freshness === 'fresh' &&
    computer?.observed?.media === null;
  const knownPause =
    !reportedOnly &&
    connected &&
    device.availability === 'available' &&
    musicObservationTrusted(payload, target) &&
    ['playing', 'paused', 'idle'].includes(observed.playback) &&
    (refreshingMedia ||
      (observed.playback === 'playing' && status === 'idle') ||
      (['paused', 'idle'].includes(observed.playback) &&
        ['playing', 'idle'].includes(status)));
  if (knownPause && computerMediaDisplay) {
    computerMediaDisplay.pausedAt ??= monotonicNow();
    const remaining =
      MEDIA_PAUSE_GRACE_MS - (monotonicNow() - computerMediaDisplay.pausedAt);
    if (remaining > 0) {
      renderComputerMediaTitle(
        computerMediaDisplay,
        observed.playback === 'paused' &&
          MEDIA_PAUSE_GRACE_MS - remaining < MEDIA_PAUSE_PLAIN_MS
          ? 'Pausad'
          : 'Senast spelat',
      );
      // Once more at half a minute, when it turns into "last played".
      if (MEDIA_PAUSE_GRACE_MS - remaining < MEDIA_PAUSE_PLAIN_MS)
        computerMediaLabelTimer ??= window.setTimeout(
          () => {
            computerMediaLabelTimer = undefined;
            if (!stopped && latestPayload) renderMusic(latestPayload);
          },
          MEDIA_PAUSE_PLAIN_MS - (MEDIA_PAUSE_GRACE_MS - remaining),
        );
      // One deadline per pause: polling and heartbeats must not extend it.
      computerMediaPauseTimer ??= window.setTimeout(() => {
        computerMediaPauseTimer = undefined;
        if (!stopped && latestPayload) renderMusic(latestPayload);
      }, remaining);
      return;
    }
  }
  if (!freshPlaying || status !== 'playing') clearComputerMediaDisplay();

  if (!freshPlaying) {
    if (reportedOnly) {
      setText(refs.musicTitle, 'Datorns media är okänt');
      setText(refs.musicPlayerStatus, 'Senast rapporterat');
    } else if (
      device.availability !== 'available' ||
      status === 'unavailable' ||
      observed.playback === 'unknown'
    ) {
      setText(refs.musicTitle, 'Datorns media är okänt');
      setText(refs.musicPlayerStatus, 'Okänt');
    } else if (['paused', 'idle', 'off'].includes(observed.playback)) {
      setText(refs.musicTitle, 'Ingen musik spelar');
      setText(refs.musicPlayerStatus, playbackLabel);
    } else {
      setText(refs.musicTitle, 'Datorns media är okänt');
      setText(refs.musicPlayerStatus, 'Okänt');
    }
    return;
  }

  if (status === 'playing') {
    window.clearTimeout(computerMediaPauseTimer);
    computerMediaPauseTimer = undefined;
    window.clearTimeout(computerMediaLabelTimer);
    computerMediaLabelTimer = undefined;
    computerMediaDisplay = {
      key,
      title:
        typeof projection.title === 'string' && projection.title.trim()
          ? projection.title.trim()
          : 'Media från datorn',
      artist: projection.artist,
      pausedAt: null,
    };
    renderComputerMediaTitle(computerMediaDisplay, 'Spelar');
  } else if (status === 'idle') {
    setText(refs.musicTitle, 'Inget media spelas på datorn');
    setText(refs.musicPlayerStatus, 'Inget media spelas');
  } else if (status === 'ambiguous') {
    setText(refs.musicTitle, 'Flera medier spelas på datorn');
    setText(refs.musicPlayerStatus, 'Flera medier spelas');
  } else {
    setText(refs.musicTitle, 'Datorns media är okänt');
    setText(refs.musicPlayerStatus, 'Okänt');
  }
}

function renderMusicVolumePolicy(payload, target) {
  renderVolumeAuthority(payload, target);
  const stale =
    isUnavailable() ||
    !musicObservationTrusted(payload, target) ||
    payload?.state?.music?.devices?.[target]?.availability !== 'available';

  const policy = target ? payload?.musicVolumePolicies?.[target] : null;
  const baseline = volumeFraction(
    policy?.configuredBaseline ?? policy?.baseline,
  );
  const requested = volumeFraction(
    payload?.state?.music?.devices?.[target]?.requested?.volume,
  );
  const owner = ['manual', 'lugn', 'none'].includes(policy?.activeOwner)
    ? policy.activeOwner
    : policy?.automatic === true
      ? 'lugn'
      : 'unknown';
  const activityKnown = typeof policy?.policyActive === 'boolean';
  const active = activityKnown
    ? policy.policyActive
    : policy?.automatic === true;
  const goal =
    policy?.activeOwner !== undefined
      ? volumeFraction(policy?.effectiveTarget)
      : (requested ?? volumeFraction(policy?.target));
  refs.musicVolumePolicy.dataset.controller = stale
    ? 'unknown'
    : owner === 'manual'
      ? 'you'
      : owner;
  setText(
    refs.musicVolumeController,
    stale
      ? 'Styrning okänd'
      : owner === 'manual'
        ? 'Manuell volym'
        : owner === 'lugn'
          ? active
            ? 'Lugn styr volymen'
            : 'Lugn tonar volymen'
          : owner === 'none'
            ? 'Ingen aktiv volymstyrning'
            : 'Volymstyrning okänd',
  );
  setText(
    refs.musicVolumeTargetLabel,
    stale
      ? 'Senaste mål'
      : owner === 'manual'
        ? 'Manuellt mål'
        : owner === 'lugn'
          ? active
            ? 'Automål'
            : 'Toningsmål'
          : requested !== null && !policy
            ? 'Begärt mål'
            : 'Aktivt mål',
  );
  setText(refs.musicVolumeTarget, formatVolume(goal));
  const hold = policy?.manualHold;
  const explanation = stale
    ? isUnavailable()
      ? 'Lugn svarar inte · visar senaste värden'
      : !musicObservationTrusted(payload, target)
        ? 'Home Assistant-återkoppling saknas · visar senaste värden'
        : 'Spelaren är frånkopplad · visar senaste värden'
    : policy?.mode === 'manual' && policy?.activityReason === 'manual_hold'
      ? policy.passiveReductionActive
        ? `Manuell referens ${formatVolume(volumeFraction(policy.manualReference))} · personsänkning aktiv`
        : 'Manuellt läge · behålls tills du väljer Auto'
      : hold && typeof hold.expiresAt === 'number'
        ? continuityText(hold.expiresAt, 'Manuellt val')
        : volumeReason(policy?.activityReason);
  setText(refs.musicVolumeTargetState, explanation);
  refs.musicVolumeTargetState.hidden = false;
  setText(refs.musicVolumeRequested, formatVolume(requested));
  setText(
    refs.musicVolumeAutomaticTarget,
    formatVolume(volumeFraction(policy?.target)),
  );
  setText(
    refs.musicVolumePolicyEnabled,
    stale
      ? 'Okänt'
      : typeof policy?.policyEnabled === 'boolean'
        ? policy.policyEnabled
          ? 'På'
          : 'Av'
        : 'Okänt',
  );
  setText(
    refs.musicVolumePolicyActivity,
    stale
      ? 'Okänt'
      : activityKnown
        ? active
          ? 'Aktiv'
          : volumeActivityLabel(policy?.activityReason)
        : 'Okänt',
  );
  const change = payload?.state?.music?.volumeChanges?.[target];
  setText(
    refs.musicVolumeLastChange,
    change
      ? `${volumeChanger(change)} · ${formatVolume(volumeFraction(change.volume))}`
      : 'Okänd',
  );
  setText(
    refs.musicVolumeBaselineLabel,
    policy?.configuredBaseline !== undefined
      ? 'Sparad Auto-bas'
      : policy?.baselineSource === 'user'
        ? 'Manuellt vald bas'
        : policy?.baselineSource === 'inferred'
          ? 'Uppskattad bas'
          : 'Basnivå',
  );
  setText(refs.musicVolumeBaseline, formatVolume(baseline));
  const presence = payload?.state?.presence;
  const personCount =
    Number.isInteger(presence?.personCount) && presence.personCount >= 0
      ? presence.personCount
      : null;
  const personCountLabel = personCount === null ? 'okänt' : personCount;
  setText(
    refs.musicVolumeAdjustments,
    `Auto: dygn ${formatVolumeOffset(policy?.dailyOffset)} · Personer (${personCountLabel}): ${formatVolumeOffset(policy?.personOffset)}${policy?.mode === 'manual' ? ` · Manuell referens ${formatVolume(volumeFraction(policy.manualReference))}` : ''}`,
  );
}

function monotonicNow() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function estimatedServerNow() {
  return typeof latestPayload?.generatedAt === 'number' &&
    Number.isFinite(latestPayload.generatedAt)
    ? latestPayload.generatedAt +
        Math.max(0, monotonicNow() - payloadReceivedAt)
    : Date.now();
}

function continuityText(expiresAt, prefix) {
  const remaining = expiresAt - estimatedServerNow();
  return remaining > 0
    ? `${prefix} · ${Math.ceil(remaining / 60000)} min kvar vid tomt rum`
    : 'Kontinuitetsgräns nådd · inväntar Lugn';
}

function volumeReason(reason) {
  return (
    {
      manual_hold: 'Manuellt val · automatiken väntar',
      automation_disabled: 'Volymautomatiken är av',
      presence_unknown: 'Automatiken väntar · närvaro okänd',
      person_count_unknown:
        'Manuellt läge · personsänkningen väntar på antal personer',
      confirmed_empty: 'Automatiken väntar · rummet tomt',
      home_away: 'Automatiken väntar · borta',
      fade_active: 'Volymtoning pågår · minutregeln väntar',
      volume_unavailable: 'Automatiken väntar · volymrapport saknas',
      active: 'Lugn anpassar efter dygn och antal personer',
    }[reason] ?? 'Orsak saknas'
  );
}

function volumeActivityLabel(reason) {
  return (
    {
      manual_hold: 'Manuell volym',
      automation_disabled: 'Automatik av',
      presence_unknown: 'Väntar på närvaro',
      person_count_unknown: 'Väntar på antal personer',
      confirmed_empty: 'Rummet tomt',
      home_away: 'Borta',
      fade_active: 'Toning pågår',
      volume_unavailable: 'Spelaren saknar volymrapport',
    }[reason] ?? 'Aktivitet okänd'
  );
}

function playbackReason(reason) {
  return (
    {
      manual_pause: 'Manuell paus spärrar autostart',
      home_away: 'Autostart spärrad · borta',
      quiet_hours: 'Ingen autostart 23–06',
      presence_unknown: 'Autostart väntar · närvaro okänd',
      confirmed_empty: 'Autostart väntar · rummet tomt',
      player_unavailable: 'Autostart väntar · spelaren frånkopplad',
      already_playing: 'Spelaren spelar · ingen ny autostart',
      computer_not_resumable: 'Ingen datorpaus att återuppta',
      short_return_silent: 'Ingen musik att återuppta efter kort frånvaro',
      awaiting_new_entry: 'Autostart först vid en ny entré',
    }[reason] ?? 'Autostartvillkor okända'
  );
}

function volumeChanger(change) {
  const human = ['user', 'physical_remote', 'home_assistant'].includes(
    change.provenance?.actor?.type,
  );
  if (change.attribution === 'matched')
    return human ? 'Matchar manuell begäran' : 'Matchar Lugn';
  if (change.attribution === 'correlated')
    return human ? 'Manuell återkoppling' : 'Lugn-återkoppling';
  return change.provenance?.actor?.type === 'physical_remote'
    ? 'Fysisk kontroll'
    : 'Extern / HA';
}

function renderMusicExplanations(payload, target) {
  const policy = payload?.musicPlaybackPolicies?.[target];
  const stale = isUnavailable();
  setText(
    refs.musicPlaybackPolicy,
    isUnavailable()
      ? 'Autostartvillkor okända · Lugn svarar inte'
      : playbackReason(policy?.activityReason),
  );
  setText(
    refs.musicPlaybackEligibility,
    stale
      ? 'Autostartvillkor okända · Lugn svarar inte.'
      : policy?.entryEligible === true
        ? 'Villkoren tillåter automatisk musik vid nästa bekräftade entré.'
        : playbackReason(policy?.activityReason),
  );
  setText(
    refs.musicPlaybackQuiet,
    !stale && typeof policy?.quietHours === 'boolean'
      ? policy.quietHours
        ? 'Natt: ingen autostart 23–06.'
        : 'Autostartfönster: 06–23, vid ny entré.'
      : 'Nattvillkor okända.',
  );
  setText(
    refs.musicPlaybackHold,
    stale
      ? 'Pausspärr okänd · Lugn svarar inte.'
      : policy?.manualPause
        ? policy.manualPause.resetPolicy === 'room_session_or_explicit_playback'
          ? 'Pausspärren släpps när rumsbesöket avslutas, eller med Spela/preset.'
          : 'Spela eller välj preset för att släppa pausspärren.'
        : policy
          ? 'Ingen manuell pausspärr.'
          : 'Pausspärr okänd.',
  );
  const resume = policy?.resumeExpiresAt;
  setText(
    refs.musicResumeWindow,
    stale
      ? 'Återgångsfönster okänt · Lugn svarar inte.'
      : typeof resume === 'number'
        ? resume > estimatedServerNow()
          ? `Återgångsfönster: ${Math.ceil((resume - estimatedServerNow()) / 60000)} min kvar.`
          : 'Återgångsfönstret har löpt ut.'
        : 'Ingen sparad återgång.',
  );
  // A track step or seek is a one-off with nothing to confirm: it never
  // shows as a missing receipt, nor hides the status of a real request.
  const commands = (payload?.state?.music?.commands ?? []).filter(
    (item) =>
      item.target === target &&
      !['track', 'seek'].includes(item.requested?.property),
  );
  const computerRoute = payload?.state?.music?.computerPlayback?.[target];
  const computerCommand =
    computerRoute?.active === true ? computerRoute.lastCommand : null;
  if (computerCommand?.target === target) {
    const existing = commands.findIndex(
      (command) => command.id === computerCommand.id,
    );
    if (existing === -1) commands.push(computerCommand);
    else commands[existing] = computerCommand;
  }
  commands.sort((left, right) => left.issuedAt - right.issuedAt);
  const outstanding = commands.filter((item) => item.status === 'pending');
  const command = outstanding.at(-1) ?? commands.at(-1);
  const pendingLabel =
    outstanding.length > 1
      ? `${outstanding.length} begäranden`
      : command?.requested?.property === 'volume'
        ? 'Volym begärd'
        : 'Musik begärd';
  const latest = commands.at(-1);
  const pendingResult =
    outstanding.length &&
    latest !== command &&
    ['failed', 'unconfirmed'].includes(latest?.status)
      ? `${outstanding.length > 1 ? `${outstanding.length} begäranden` : command.requested?.property === 'volume' ? 'Volym' : 'Musik'} inväntar · ${latest.requested?.property === 'volume' ? 'volym' : 'musik'} ${latest.status === 'failed' ? 'misslyckades' : 'saknar kvittens'}`
      : null;
  const commandText =
    pendingResult ??
    (stale && command?.recovery
      ? 'Återförsökens status okänd · Lugn svarar inte.'
      : musicRecoveryText(command)) ??
    (command
      ? ({
          pending:
            typeof command.acceptedAt === 'number'
              ? `${pendingLabel} · inväntar spelaren`
              : 'Skickar till spelaren …',
          failed: 'Senaste begäran misslyckades · försök igen',
          unconfirmed: 'Kvittens saknas · kontrollera rapporterat läge',
          superseded: 'Äldre begäran ersatt av nyare val',
          confirmed: 'Begäran rapporterad av spelaren',
        }[command.status] ?? 'Begärans status okänd')
      : '');
  setText(refs.musicCommandState, commandText);
  setHidden(refs.musicCommandState, !commandText);
  // This preset acknowledgement is not an actionable failure and the Hub
  // deliberately keeps it out of the compact music surface.
  const presetUnverified =
    command?.requested?.property === 'preset' &&
    command?.recovery?.stage === 'stopped' &&
    command?.recovery?.stopReason === 'non_retryable';
  volumeCommandNotice =
    Boolean(commandText) &&
    (!presetUnverified || Boolean(pendingResult)) &&
    (Boolean(pendingResult) ||
      (stale && Boolean(command?.recovery)) ||
      Boolean(musicRecoveryText(command)) ||
      ['failed', 'unconfirmed'].includes(command?.status));
  syncVolumeNotice();
  setText(refs.musicAuthorityDetail, refs.musicAuthorityState.textContent);
  refs.musicAuthorityDetail.hidden = !refs.musicAuthorityState.textContent;
  setText(refs.musicCommandDetail, commandText);
  refs.musicCommandDetail.hidden = !commandText;
  const history = payload?.state?.music?.decisions;
  const decisions = Array.isArray(history)
    ? history
        .filter((item) => item.target === target)
        .slice(-8)
        .reverse()
    : [];
  const key = JSON.stringify([target, Array.isArray(history), decisions]);
  if (key === historyRenderKey) return;
  historyRenderKey = key;
  const rows = decisions.map((decision) => {
    const row = document.createElement('li');
    const time = document.createElement('time');
    time.textContent =
      typeof decision.at === 'number' && Number.isFinite(decision.at)
        ? timeFormat.format(new Date(decision.at))
        : '—';
    const copy = document.createElement('span');
    copy.textContent =
      decision.reason?.kind === 'volume'
        ? `Volym: ${volumeReason(decision.reason.value)}`
        : `Musik: ${playbackReason(decision.reason?.value)}`;
    row.append(time, copy);
    return row;
  });
  if (!rows.length) {
    const row = document.createElement('li');
    row.textContent = Array.isArray(history)
      ? 'Inga beslut i denna process ännu.'
      : 'Beslutshistorik saknas.';
    rows.push(row);
  }
  refs.musicDecisionHistory.replaceChildren(...rows);
}

function musicRecoveryText(command) {
  const recovery = command?.recovery;
  if (!recovery || ['confirmed', 'superseded'].includes(command.status))
    return null;
  const attempts = `${recovery.attemptCount}/3`;
  if (recovery.stage === 'verifying')
    return `Kvittens saknas · läser HA-status (försök ${attempts})`;
  if (recovery.stage === 'retrying')
    return `Återförsök ${attempts} · skickar till HA`;
  if (recovery.stage === 'awaiting_feedback')
    return recovery.attemptCount > 1
      ? `Försök ${attempts} · inväntar HA-rapport`
      : null;
  if (recovery.stage === 'waiting_retry') {
    const seconds = Math.max(
      0,
      Math.ceil((recovery.nextAttemptAt - estimatedServerNow()) / 1000),
    );
    return `HA saknar begärt läge · ny kontroll om ${seconds} s`;
  }
  if (recovery.stage === 'matched') {
    const request = command.requested;
    const report = recovery.reported;
    const value =
      request.property === 'volume'
        ? formatVolume(volumeFraction(report?.volume))
        : request.property === 'source'
          ? report?.source
          : { playing: 'spelar', paused: 'pausad' }[report?.playback];
    return `HA-kontroll: ${value ?? 'begärt läge'} · matchar begäran, orsak okänd`;
  }
  if (recovery.stage !== 'stopped') return null;
  return (
    {
      superseded: 'Återförsök stoppat · nyare val',
      policy_changed: 'Återförsök stoppat · ändrade villkor',
      read_unavailable: 'Kvittens saknas · statuskontroll stöds inte',
      read_failed: 'HA-status kunde inte läsas · inget återförsök',
      read_timeout: 'HA-status svarade inte i tid · inget återförsök',
      invalid_readback: 'HA-status är ogiltig eller äldre · inget återförsök',
      reported_unavailable:
        'HA rapporterar spelaren otillgänglig · inget återförsök',
      newer_report: 'Nyare HA-status · Lugn avstår återförsök',
      non_retryable:
        command.requested.property === 'preset'
          ? 'HA rapporterar spelstatus · vald preset kan inte verifieras'
          : 'HA rapporterar annan källa · inget återförsök',
      attempt_limit: 'Kvittens saknas efter 3 försök · kontrollera HA-status',
      dispatch_failed: 'Återförsöket misslyckades · kontrollera HA-status',
      acceptance_pending: 'Anropet kan ännu pågå · inget återförsök',
      deadline: 'Tidsgräns 60 s nådd · inga fler återförsök',
      disposed: 'Återförsöket avslutat',
    }[recovery.stopReason] ?? null
  );
}

function setMusicDetailsOpen(open) {
  musicDetailsOpen = open;
  refs.musicDetails.hidden = !open;
  refs.sceneSection.hidden = false;
  refs.sceneGrid.hidden = open || contextDetailsOpen;
  refs.scenePagination.hidden =
    open ||
    contextDetailsOpen ||
    (refs.sceneNext.disabled && refs.scenePrevious.disabled);
  refs.contextStrip.hidden =
    open || contextDetailsOpen || !refs.contextTitle.textContent;
  if (open) setContextDetailsOpen(false);
  root.dataset.musicDetails = String(open);
  refs.musicDetailsButton.setAttribute('aria-expanded', String(open));
  setText(refs.musicDetailsButton, open ? 'Tillbaka' : 'Villkor');
  syncMusicPresentation();
  if (latestPayload) renderArtwork(latestPayload, musicTarget);
}

function renderMusic(payload) {
  const entries = musicDevices(payload);
  if (entries.length === 0) {
    clearMusicPause();
    root.dataset.musicPlaying = 'false';
    setText(refs.musicMenu, 'Musik · saknas');
    syncMusicPresentation();
    clearComputerMediaDisplay();
    musicTarget = '';
    renderArtwork(payload, null);
    setText(refs.musicArtist, '');
    refs.musicArtist.hidden = true;
    setMusicDetailsOpen(false);
    refs.musicDetailsButton.disabled = true;
    renderMusicVolumePolicy(payload, null);
    renderMusicExplanations(payload, null);
    setText(refs.musicPlayerStatus, 'Ingen musikspelare konfigurerad');
    setText(refs.musicTitle, 'Musikspelare saknas');
    setText(refs.musicSource, 'Lägg till en mediaspelare i Lugn');
    refs.musicSource.dataset.spotify = 'false';
    refs.musicPlayback.disabled = true;
    refs.musicPresetDj.disabled = true;
    refs.musicPresetOptical.disabled = true;
    refs.musicPresetDj.setAttribute('aria-busy', 'false');
    refs.musicPresetOptical.setAttribute('aria-busy', 'false');
    refs.musicPresetDj.dataset.state = 'unavailable';
    refs.musicPresetOptical.dataset.state = 'unavailable';
    refs.musicVolumeDown.disabled = true;
    refs.musicVolumeUp.disabled = true;
    setText(refs.musicVolumeObservedLabel, 'Nu');
    refs.musicVolumeObservedLabel.dataset.stale = 'false';
    refs.musicVolumeValue.value = '—';
    root.style?.setProperty('--volume-level', '0');
    musicProgress = null;
    refs.musicVolumeValue.setAttribute(
      'aria-label',
      'Spelarens rapporterade volym',
    );
    setText(refs.musicVolumeValue, '—');
    return;
  }
  if (!entries.some(([target]) => target === musicTarget))
    musicTarget = entries[0][0];
  const [, device] =
    entries.find(([target]) => target === musicTarget) ?? entries[0];
  refs.musicDetailsButton.disabled = false;
  const observed = device.observed ?? {};
  const availability = device.availability ?? 'unavailable';
  const desktop = payload?.state?.music?.computerPlayback?.[musicTarget];
  const desktopControl = desktop?.active === true;
  const isPlaying = desktopControl
    ? desktop.playback === 'playing'
    : observed.playback === 'playing';
  const playbackAction =
    heldPlaybackAction ?? musicPlaybackAction(payload, musicTarget);
  const isPending =
    pending.has(`music:${musicTarget}`) ||
    pending.has(`music-preset:${musicTarget}`);
  const authorityPending = pending.has(`volume-authority:${musicTarget}`);
  const connected = !isUnavailable();
  const canControl = availability === 'available' && connected && !isPending;
  const volumeAvailable =
    typeof observed.volume === 'number' && Number.isFinite(observed.volume);
  const volume = volumeAvailable
    ? Math.min(1, Math.max(0, observed.volume))
    : null;
  const controlVolume = musicVolumeForControl(device);
  renderMusicVolumePolicy(payload, musicTarget);
  renderMusicExplanations(payload, musicTarget);

  refs.musicPlayback.disabled =
    !canControl ||
    (desktopControl &&
      (desktop.playback === 'unknown' ||
        desktop.pending ||
        !(playbackAction === 'paused' ? desktop.canPause : desktop.canResume)));
  refs.musicPlayback.setAttribute(
    'aria-busy',
    String(isPending || (desktopControl && desktop.pending)),
  );
  refs.musicPresetDj.disabled = !canControl;
  refs.musicPresetOptical.disabled = !canControl;
  refs.musicPresetDj.setAttribute('aria-busy', String(isPending));
  refs.musicPresetOptical.setAttribute('aria-busy', String(isPending));
  refs.musicPresetDj.dataset.state = isPending
    ? 'pending'
    : availability !== 'available'
      ? 'unavailable'
      : 'ready';
  refs.musicPresetOptical.dataset.state = refs.musicPresetDj.dataset.state;
  const sourceName = String(observed.source ?? '').toLowerCase();
  // The computer's routed input (for example "PC") is what Optical selects.
  const computerInput =
    sourceName.includes('optical') ||
    !!payload?.computerNowPlaying?.[musicTarget];
  const trustedSource =
    canControl && musicObservationTrusted(payload, musicTarget);
  root.dataset.musicSource = !trustedSource
    ? 'none'
    : sourceName.includes('spotify')
      ? 'dj'
      : computerInput
        ? 'optical'
        : 'none';
  refs.musicPresetDj.setAttribute(
    'aria-pressed',
    String(
      canControl &&
        musicObservationTrusted(payload, musicTarget) &&
        sourceName.includes('spotify'),
    ),
  );
  refs.musicPresetOptical.setAttribute(
    'aria-pressed',
    String(
      canControl &&
        musicObservationTrusted(payload, musicTarget) &&
        computerInput,
    ),
  );
  refs.musicPlayback.setAttribute(
    'aria-label',
    playbackAction === 'paused'
      ? 'Pausa musik'
      : payload?.musicPlaybackPolicies?.[musicTarget]?.manualPause
        ? 'Spela och släpp manuell paus'
        : 'Starta musik',
  );
  syncSegment(refs.musicPresets);
  refs.musicPlayback.setAttribute('aria-pressed', String(isPlaying));
  const playIcon = playbackAction === 'paused' ? 'pause' : 'play';
  if (
    refs.musicPlayback.dataset.icon &&
    refs.musicPlayback.dataset.icon !== playIcon
  )
    pulse(refs.musicPlayback, 'icon-swap');
  refs.musicPlayback.dataset.icon = playIcon;
  setText(refs.musicPlaybackIcon, playbackAction === 'paused' ? 'Ⅱ' : '▶');
  setText(
    refs.musicPlaybackLabel,
    playbackAction === 'paused' ? 'Pausa' : 'Spela',
  );
  refs.musicVolumeDown.disabled =
    !canControl ||
    authorityPending ||
    controlVolume === null ||
    controlVolume <= 0;
  refs.musicVolumeUp.disabled =
    !canControl ||
    authorityPending ||
    controlVolume === null ||
    controlVolume >= 1;
  const newerVerification = (payload?.state?.music?.commands ?? []).some(
    (command) =>
      command.target === musicTarget &&
      typeof command.recovery?.verifiedAt === 'number' &&
      command.recovery.verifiedAt > (device.observedAt ?? -1) &&
      typeof command.recovery.reported?.volume === 'number' &&
      command.recovery.reported.volume !== volume,
  );
  setText(
    refs.musicVolumeObservedLabel,
    availability === 'available' &&
      connected &&
      musicObservationTrusted(payload, musicTarget) &&
      !newerVerification
      ? 'Nu'
      : 'Senast',
  );
  // "Nu" is what a level already means; only an old value needs saying.
  refs.musicVolumeObservedLabel.dataset.stale = String(
    refs.musicVolumeObservedLabel.textContent === 'Senast',
  );
  refs.musicVolumeValue.setAttribute(
    'aria-label',
    availability === 'available' &&
      connected &&
      musicObservationTrusted(payload, musicTarget) &&
      !newerVerification
      ? 'Spelarens rapporterade volym'
      : 'Senast rapporterade spelarvolym',
  );
  const playbackLabels = {
    playing: 'Spelar',
    paused: 'Pausad',
    idle: 'Inaktiv',
    off: 'Av',
    unknown: 'Okänt',
  };
  const playbackLabel = playbackLabels[observed.playback] ?? 'Okänt';
  const newerPlaybackReport = (payload?.state?.music?.commands ?? []).some(
    (command) =>
      command.target === musicTarget &&
      command.recovery?.verifiedAt > (device.observedAt ?? -1) &&
      typeof command.recovery?.reported?.playback === 'string' &&
      command.recovery.reported.playback !== observed.playback,
  );
  const reportedOnly =
    !connected ||
    availability !== 'available' ||
    !musicObservationTrusted(payload, musicTarget) ||
    newerPlaybackReport;
  updateMusicPause(payload, musicTarget, observed, isPlaying, reportedOnly);
  root.dataset.musicPlaying = String(isPlaying && !reportedOnly);
  const manualPause =
    payload?.musicPlaybackPolicies?.[musicTarget]?.manualPause;
  setText(
    refs.musicMenu,
    `Musik${reportedOnly ? ' · okänd' : manualPause ? ' · din paus' : !isPlaying && observed.playback === 'paused' ? ' · pausad' : ''}`,
  );
  syncMusicPresentation();
  const title =
    typeof observed.title === 'string' && observed.title.trim()
      ? observed.title.trim()
      : reportedOnly
        ? 'Ingen titel rapporterad'
        : isPlaying
          ? 'Musik spelas'
          : ['paused', 'idle', 'off'].includes(observed.playback)
            ? 'Ingen musik spelar'
            : 'Uppspelning okänd';
  setText(
    refs.musicTitle,
    typeof observed.title === 'string' && observed.title.trim()
      ? reportedOnly
        ? `Senast rapporterat: ${title}`
        : !isPlaying && musicPauseIsOld()
          ? `Senast spelat: ${title}`
          : title
      : title,
  );
  const source = typeof observed.source === 'string' ? observed.source : '';
  setText(
    refs.musicSource,
    source ||
      (reportedOnly
        ? 'Ingen källa rapporterad'
        : isPlaying
          ? 'Spelar musik'
          : 'Välj Spotify DJ eller Optical'),
  );
  setText(
    refs.musicPlayerStatus,
    reportedOnly ? `Senast rapporterat: ${playbackLabel}` : playbackLabel,
  );
  const retainedReceiver =
    musicPauseDeadline !== null &&
    !payload?.computerNowPlaying?.[musicTarget] &&
    !(typeof observed.title === 'string' && observed.title.trim())
      ? receiverMediaDisplay
      : null;
  if (retainedReceiver)
    setText(
      refs.musicTitle,
      musicPauseIsOld()
        ? `Senast spelat: ${retainedReceiver.title}`
        : retainedReceiver.title,
    );
  renderComputerNowPlaying(
    payload,
    musicTarget,
    device,
    connected,
    reportedOnly,
    playbackLabel,
  );
  refs.musicSource.dataset.spotify = String(
    /^spotify\b/i.test(refs.musicSource.textContent.trim()),
  );
  const computer = payload?.computerNowPlaying?.[musicTarget];
  // Computer media and receiver metadata must never be presented as one album.
  const artist = computer
    ? computerMediaDisplay?.artist
    : (retainedReceiver?.artist ?? observed.artist);
  setText(refs.musicArtist, typeof artist === 'string' ? artist.trim() : '');
  refs.musicArtist.hidden = !refs.musicArtist.textContent;
  renderArtwork(payload, musicTarget);
  refs.musicVolumeValue.value = formatVolume(volume);
  setText(refs.musicVolumeValue, refs.musicVolumeValue.value);
  // The thin bar under the selector draws the reported level.
  root.style?.setProperty(
    '--volume-level',
    String(typeof volume === 'number' ? Math.max(0, Math.min(1, volume)) : 0),
  );
  // Computer media (Optical) has its own position; never mix it with the receiver's.
  const sample = computer
    ? computer.status === 'playing'
      ? progressSample(computer)
      : null
    : progressSample(observed);
  musicProgress = sample
    ? { ...sample, playing: isPlaying && !reportedOnly }
    : null;
  renderMusicProgress();
  const shownTitle = refs.musicTitle.textContent;
  if (lastShownTitle !== null && shownTitle !== lastShownTitle)
    pulse(refs.musicTitle.parentElement, 'text-in');
  lastShownTitle = shownTitle;
  syncArtTheme();
}

// The pager (src/ui/pages.js) marks `paging` from the first move of a swipe to
// the end of its settle. Drawing a state message then would restyle the page in
// the middle of the motion, so the message is kept and drawn once, right after.
const PAGING_DRAW_LIMIT_MS = 1500;
let drawDeferred = false;
let drawDeferTimer;
function pagerMoving() {
  return !!document
    .getElementById?.('hub-pager')
    ?.classList?.contains('paging');
}
function drawAfterPaging() {
  window.clearTimeout(drawDeferTimer);
  drawDeferTimer = undefined;
  if (!drawDeferred) return;
  drawDeferred = false;
  if (latestPayload) render(latestPayload, true);
}
window.addEventListener('lugn:pages-settled', drawAfterPaging);

function render(payload, force = false) {
  drawnStreamKey = '';
  if (!force && pagerMoving()) {
    latestPayload = payload;
    payloadReceivedAt = monotonicNow();
    drawDeferred = true;
    // Never for long: a pager that does not report its end must not freeze
    // the page.
    if (drawDeferTimer === undefined)
      drawDeferTimer = window.setTimeout(() => {
        drawDeferTimer = undefined;
        if (!drawDeferred) return;
        drawDeferred = false;
        if (latestPayload) render(latestPayload, true);
      }, PAGING_DRAW_LIMIT_MS);
    return;
  }
  latestPayload = payload;
  payloadReceivedAt = monotonicNow();
  setRole(payload?.role);
  renderContext(payload);
  renderScenes(payload);
  renderEnvironment(payload?.environment);
  renderRoomPresence(payload);
  renderPresenceCorrection(payload);
  renderRadarPresence(payload);
  renderMusic(payload);
  renderCamera(payload);
  renderPrinter(payload);
  setClock(true);
  // Hub rules: what this Hub shows is decided by the server.
  globalThis.lugnHubPolicy?.apply(payload?.hubPolicy);
  // The other pages draw what changed now, rather than at their next tick.
  if (typeof Event === 'function')
    window.dispatchEvent?.(new Event('lugn:payload'));
}

// The radar's bubble: a reading beside the doorway sensor's, so the two can be
// judged against each other. The one Lugn acts on is ringed.
function renderRadarPresence(payload) {
  const sources = payload?.presenceSources;
  const radar = sources?.shelly;
  const shown = Boolean(radar) && sources.showRadar === true;
  refs.presenceRadar.hidden = !shown;
  delete refs.presenceCountOne.dataset.active;
  if (!shown) {
    delete refs.presenceRadar.dataset.active;
    return;
  }
  const radarActive = sources.selected === 'shelly';
  refs.presenceRadar.dataset.active = String(radarActive);
  refs.presenceCountOne.dataset.active = String(!radarActive);
  const count = radar.count;
  const value =
    radar.state === 'confirmed_empty'
      ? '0'
      : radar.state === 'occupied'
        ? Number.isInteger(count) && count > 0
          ? String(count)
          : '•'
        : '?';
  setText(refs.presenceRadarValue, value);
  const observed =
    radar.state === 'confirmed_empty'
      ? 'ser ingen'
      : radar.state === 'occupied'
        ? 'ser någon'
        : 'okänd';
  refs.presenceRadar.setAttribute(
    'aria-label',
    `Radar ${observed}${radarActive ? ' · styr belysningen' : ''}`,
  );
}

function renderPresenceCorrection(payload) {
  const available = payload?.presenceCountCorrectionAvailable === true;
  const busy = pending.has('presence:one');
  const presence = doorwayPresence(payload);
  const count = presence?.personCount;
  setText(
    refs.presenceCountValue,
    presence?.state === 'confirmed_empty'
      ? '0'
      : presence?.state === 'occupied' && Number.isInteger(count) && count > 0
        ? String(count)
        : '?',
  );
  if (
    lastPresenceValue !== null &&
    refs.presenceCountValue.textContent !== lastPresenceValue
  )
    pulse(refs.presenceCountOne, 'count-in');
  lastPresenceValue = refs.presenceCountValue.textContent;
  refs.presenceCountOne.hidden = false;
  refs.presenceCountOne.disabled = busy || isUnavailable() || !available;
  refs.presenceCountOne.setAttribute('aria-busy', String(busy));
  const observed =
    presence?.state === 'confirmed_empty'
      ? 'Rummet är tomt'
      : presence?.state === 'occupied' && Number.isInteger(count) && count > 0
        ? `${count} ${count === 1 ? 'person' : 'personer'}`
        : 'Närvaro okänd';
  refs.presenceCountOne.setAttribute(
    'aria-label',
    `${observed}${available ? '. Tryck för att sätta till 1 person' : '. Korrigering ej tillgänglig'}`,
  );
  refs.clockTop.dataset.correction = String(available);
  // The same facts, for the chip on the other pages.
  globalThis.lugnPresenceChip?.render(payload);
  if (
    presenceAcknowledgedKey !== null &&
    JSON.stringify(presence) !== presenceAcknowledgedKey
  )
    presenceAcknowledgedKey = null;
  setText(
    refs.presenceCountLabel,
    busy
      ? 'Ställer till 1 …'
      : isUnavailable()
        ? 'Senast rapporterat'
        : presenceAcknowledgedKey !== null
          ? 'Kvittens · väntar på sensor'
          : available
            ? 'Tryck för 1'
            : '',
  );
}

async function getState() {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(STATE_URL, {
      signal: controller.signal,
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      const error = new Error(`state_${response.status}`);
      error.status = response.status;
      throw error;
    }
    if (typeof response.text === 'function') {
      return { text: await response.text(), payload: null };
    }
    return { text: '', payload: await response.json() };
  } finally {
    window.clearTimeout(timeout);
  }
}

function syncFeedback() {
  const visible = !refs.connection.hidden || !refs.toast.hidden;
  refs.feedback.hidden = !visible;
  root.dataset.feedback = String(visible);
}

function showToast(message, state) {
  if (!refs.connection.hidden) return;
  window.clearTimeout(toastTimer);
  refs.toast.dataset.state = state;
  refs.toast.textContent = message;
  refs.toast.hidden = false;
  syncFeedback();
  toastTimer = window.setTimeout(() => {
    refs.toast.hidden = true;
    syncFeedback();
  }, 8000);
}

async function refresh(afterCommand = false) {
  if (stopped || (!afterCommand && document.visibilityState === 'hidden'))
    return;
  if (polling) {
    if (!afterCommand) return polling;
    await polling;
    // A poll already in flight can contain a snapshot from before acceptance.
    // Start a new read before the command's controls become available again.
    return refresh(true);
  }
  window.clearTimeout(timer);
  polling = readState();
  return polling;
}

async function readState() {
  const readGeneration = instanceGeneration;
  let answered = false;
  try {
    const result = await getState();
    answered = true;
    if (result.text) {
      const key = result.text.replace(UNSTABLE_FIELDS, '');
      if (acceptUnchangedHeartbeat(result.text, key)) return;
      const payload = JSON.parse(result.text);
      if (
        readGeneration !== instanceGeneration &&
        payload?.instanceId !== currentInstanceId
      )
        return;
      acceptPayload(payload, key);
    } else {
      const payload = result.payload;
      if (
        readGeneration !== instanceGeneration &&
        payload?.instanceId !== currentInstanceId
      )
        return;
      acceptPayload(payload);
    }
  } catch (error) {
    if (streamHealthy && error?.status !== 401 && error?.status !== 403) return;
    if (linkLoss) {
      // Only fixed words: a parse error quotes the answer it could not read.
      const message = String(error?.message);
      linkLoss.readError = /^(state_\d{3}|invalid_state)$/.test(message)
        ? message
        : String(error?.name);
    }
    if (error?.status === 401 || error?.status === 403) {
      disconnectStream();
      setConnection(
        'unauthorized',
        'Kontrollpanelen saknar åtkomst. Öppna den igen från Lugn.',
        true,
      );
    } else if (
      // An answer the page could not use is not a hiccup that passes.
      answered ||
      error?.status ||
      unusableStream ||
      !lastFreshAt ||
      Date.now() - Math.max(lastFreshAt, shownAt) >= OFFLINE_AFTER_MS
    ) {
      setConnection(
        'offline',
        lastFreshAt
          ? 'Kontakten med Lugn bröts. Väntar på återanslutning.'
          : 'Lugn svarar inte ännu. Försöker igen automatiskt.',
        !lastFreshAt,
      );
    }
    renderContext(latestPayload);
    renderScenes(latestPayload);
    renderMusic(latestPayload);
  } finally {
    polling = null;
    window.clearTimeout(timer);
    if (!stopped)
      timer = window.setTimeout(
        refresh,
        streamHealthy ? STREAM_CHECK_MS : POLL_MS,
      );
  }
}

function isUnavailable() {
  return (
    refs.connection.dataset.state === 'offline' ||
    refs.connection.dataset.state === 'unauthorized'
  );
}

async function postJson(url, body, includeSnapshot = false) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...(includeSnapshot ? { 'x-lugn-snapshot': '1' } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = new Error(`command_${response.status}`);
      error.status = response.status;
      if (url === VOLUME_AUTHORITY_URL)
        error.code = (await response.json().catch(() => ({}))).error;
      throw error;
    }
    return await response.json().catch(() => ({}));
  } finally {
    window.clearTimeout(timeout);
  }
}

async function runCommand(key, body) {
  if (pending.has(key) || isUnavailable()) return;
  window.clearTimeout(toastTimer);
  refs.toast.hidden = true;
  syncFeedback();
  pending.add(key);
  renderPendingCommand(key);
  let settledBySnapshot = false;
  try {
    const url = key.startsWith('routine:')
      ? ROUTINE_URL
      : key.startsWith('suggestion:')
        ? SUGGESTION_URL
        : key === 'presence:one'
          ? PRESENCE_COUNT_URL
          : key.startsWith('scene:')
            ? SCENE_URL
            : key.startsWith('music-preset:')
              ? MUSIC_PRESET_URL
              : key.startsWith('volume-authority:')
                ? VOLUME_AUTHORITY_URL
                : MUSIC_URL;
    const result = await postJson(url, body, true);
    if (key === 'presence:one') {
      presenceAcknowledgedKey = JSON.stringify(latestPayload?.state?.presence);
      showToast(
        'Räknaren har bekräftat 1 person. Väntar på sensorstatus.',
        'success',
      );
    }
    if (result?.snapshot?.state) {
      pending.delete(key);
      settledBySnapshot = acceptPayload(result.snapshot);
      if (!settledBySnapshot) renderPendingCommand(key);
    } else {
      await refresh(true);
    }
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) {
      setConnection(
        'unauthorized',
        'Åtkomsten har gått ut. Öppna kontrollpanelen igen.',
        true,
      );
    } else if (
      error?.name === 'AbortError' ||
      error?.status === 502 ||
      error?.status === 504
    ) {
      showToast(
        key === 'presence:one'
          ? 'Räknaren kunde inte bekräfta ändringen. Kontrollera antalet och försök igen.'
          : 'Kvittens saknas. Kommandot kan ha nått enheten; status uppdateras när den svarar.',
        'pending',
      );
      await refresh(true);
    } else if (key.startsWith('volume-authority:')) {
      showToast(
        error.code === 'volume_pending' || error.code === 'fade_active'
          ? 'Volymen ändras redan. Vänta på kvittens och försök igen.'
          : error.code === 'volume_unavailable'
            ? 'Spelaren saknar tillförlitlig volym. Vänta på status och försök igen.'
            : 'Volymstyrningen kunde inte ändras. Kontrollera status och försök igen.',
        'error',
      );
      await refresh(true);
    } else {
      showToast('Kommandot nådde inte Lugn. Försök igen.', 'error');
    }
  } finally {
    const wasPending = pending.delete(key);
    if (wasPending || !settledBySnapshot) renderPendingCommand(key);
  }
}

// A command's pending flag is only read by the controls of its own kind, so
// only that part of the page is drawn when it starts and ends.
function renderPendingCommand(key) {
  if (key === 'presence:one') renderPresenceCorrection(latestPayload);
  else if (key.startsWith('routine:') || key.startsWith('suggestion:'))
    renderContext(latestPayload);
  else if (key.startsWith('scene:')) renderScenes(latestPayload);
  else renderMusic(latestPayload);
}

refs.scenePrevious.addEventListener('click', () => {
  if (scenePage > 0) scenePage -= 1;
  renderScenes(latestPayload);
});
refs.sceneNext.addEventListener('click', () => {
  scenePage += 1;
  renderScenes(latestPayload);
});

function syncMusicPresentation() {
  if (interactionPointers.size) {
    presentationDeferred = true;
    return;
  }
  const visible =
    musicMenuOpen ||
    musicDetailsOpen ||
    root.dataset.musicPlaying === 'true' ||
    musicPauseDeadline !== null;
  root.dataset.musicVisible = String(visible);
  root.dataset.musicMenu = String(musicMenuOpen);
  refs.musicMenu.setAttribute('aria-expanded', String(musicMenuOpen));
  const controls = [
    refs.musicPlayback,
    refs.musicVolumeDown,
    refs.musicVolumeUp,
    refs.musicVolumeAuto,
    refs.musicVolumeManual,
    refs.musicDetailsButton,
  ];
  if (!visible && controls.includes(document.activeElement))
    refs.musicMenu.focus?.();
  refs.musicPlayback.hidden = !visible;
  refs.musicVolumePolicy.hidden = !visible;
  refs.musicDetailsButton.hidden = !visible;
  // The transport wrapper is fixed in CSS; each control leaves keyboard order too.
  refs.musicVolumeDown.hidden = !visible;
  refs.musicVolumeUp.hidden = !visible;
  syncExpandedLighting();
}

// Reflow only between gestures: a state update must not move a target under a finger.
// The right column holds at most two live activities: a top card (camera, else
// the print) and the music card under it. With a camera, music and a print at
// once, the camera keeps the top and the print and music share the lower card.
function syncExpandedLighting() {
  if (interactionPointers.size) {
    presentationDeferred = true;
    return;
  }
  const camera = root.dataset.cameraVisible === 'true';
  const music = root.dataset.musicVisible === 'true';
  const print = !!printActivity;
  if (!print || !camera) printSwapChoice = null;
  const lower =
    camera && print
      ? (printSwapChoice ??
        (music && !printNeedsAttention(printActivity) ? 'music' : 'print'))
      : 'music';
  root.dataset.printSlot = !print
    ? 'none'
    : camera
      ? lower === 'print'
        ? 'lower'
        : 'none'
      : 'top';
  root.dataset.stacked = String(camera || print);
  root.dataset.lowerCard = lower;
  if (refs.printActivity)
    setHidden(refs.printActivity, root.dataset.printSlot === 'none');
  if (refs.activitySwap) {
    setHidden(refs.activitySwap, !(camera && print));
    if (camera && print) {
      const other = lower === 'print' ? 'music' : 'print';
      refs.activitySwap.dataset.shows = other;
      setText(
        refs.activitySwapLabel,
        other === 'print'
          ? `${printActivity.name} ${printPercentText(printActivity)}`.trim()
          : 'Musik',
      );
      refs.activitySwap.setAttribute(
        'aria-label',
        other === 'print' ? 'Visa utskriften' : 'Visa musiken',
      );
    }
  }
  root.dataset.lightingExpanded = String(!music && !camera && !print);
}

// ── 3D print live activity ──
// Shown while the printer prepares, prints or pauses, and for a short while
// after a result. Read-only: the Hub never controls the printer.
const printStageWords = [
  [/^paused_filament_runout$/, 'Filamentet är slut'],
  [/^paused_/, 'Pausad'],
  [/heatbed|heat_bed/, 'Värmer bädden'],
  [/hotend|extruder_temperature|nozzle_temp/, 'Värmer munstycket'],
  [/bed_leveling|scanning_bed/, 'Nivellerar bädden'],
  [/first_layer/, 'Kontrollerar första lagret'],
  [/build_plate|foreign_object/, 'Kontrollerar plattan'],
  [/filament/, 'Byter filament'],
  [/cleaning_nozzle/, 'Rengör munstycket'],
  [/calibrat|homing|sweeping|motor_noise|lidar/, 'Kalibrerar'],
  [/cooling/, 'Svalnar'],
];

function printNeedsAttention(activity) {
  return ['paused', 'failed', 'finished'].includes(activity?.status);
}

function printPercentText(activity) {
  return Number.isFinite(activity?.progress) ? `${activity.progress} %` : '';
}

// The stage only when it says more than the bar does, e.g. `värmer bädden`.
function printStageText(activity) {
  if (!activity.stage || activity.stage === 'printing') return '';
  const words = printStageWords.find(([pattern]) =>
    pattern.test(activity.stage),
  );
  return words ? words[1].toLowerCase() : '';
}

function printDurationText(minutes) {
  if (minutes < 1) return 'under en minut';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function renderPrintTime() {
  const activity = printActivity;
  if (!activity || !refs.printTime) return;
  // Two short lines: how long is left, then when it is done, or the stage
  // when the printer is doing something other than printing.
  let text = '';
  let eta = '';
  const stage = printStageText(activity);
  if (activity.status === 'finished') {
    text = 'Klar';
    if (Number.isFinite(activity.statusSince))
      eta = `kl. ${timeFormat.format(new Date(activity.statusSince))}`;
  } else if (activity.status === 'failed') {
    text = 'Misslyckades';
    eta = 'kolla skrivaren';
  } else if (activity.status === 'paused') {
    if (Number.isFinite(activity.remainingMinutes))
      text = `${printDurationText(activity.remainingMinutes)} kvar`;
    eta = stage || 'pausad';
  } else if (Number.isFinite(activity.endsAt)) {
    const minutes = Math.max(
      0,
      Math.round((activity.endsAt - estimatedServerNow()) / 60000),
    );
    text = `${printDurationText(minutes)} kvar`;
    eta = stage || `klar ${timeFormat.format(new Date(activity.endsAt))}`;
  } else if (Number.isFinite(activity.remainingMinutes)) {
    text = `${printDurationText(activity.remainingMinutes)} kvar`;
    eta = stage;
  } else {
    text = stage ? stage[0].toUpperCase() + stage.slice(1) : '';
  }
  setText(refs.printTime, text);
  setText(refs.printEta, eta);
}

function renderPrinter(payload) {
  const activity =
    payload?.printer && typeof payload.printer === 'object'
      ? payload.printer
      : null;
  printActivity = activity;
  if (!refs.printActivity) return;
  if (activity) {
    refs.printActivity.dataset.status = activity.status;
    setText(refs.printName, activity.name);
    setText(refs.printTitle, activity.task || 'Utskrift');
    const progress = Number.isFinite(activity.progress) ? activity.progress : 0;
    root.style.setProperty('--print-progress', `${progress}%`);
    refs.printProgress.setAttribute('aria-valuenow', String(progress));
    setText(refs.printPercent, printPercentText(activity) || '—');
    const detail = [];
    if (
      activity.status === 'preparing' &&
      activity.nozzle &&
      Number.isFinite(activity.nozzle.target) &&
      activity.nozzle.target > 0
    )
      detail.push(
        `Munstycke ${activity.nozzle.current}/${activity.nozzle.target}°`,
      );
    if (
      activity.status === 'preparing' &&
      activity.bed &&
      Number.isFinite(activity.bed.target) &&
      activity.bed.target > 0
    )
      detail.push(`Bädd ${activity.bed.current}/${activity.bed.target}°`);
    if (
      !detail.length &&
      Number.isFinite(activity.layer) &&
      Number.isFinite(activity.totalLayers) &&
      activity.totalLayers > 0
    )
      detail.push(`Lager ${activity.layer} av ${activity.totalLayers}`);
    setText(refs.printDetail, detail.join(' · '));
    const imageKey = activity.imageUrl || null;
    if (imageKey !== printImageKey) {
      printImageKey = imageKey;
      refs.printActivity.dataset.image = 'missing';
      refs.printImage.hidden = true;
      if (imageKey) {
        refs.printImage.onload = () => {
          if (printImageKey !== imageKey) return;
          refs.printImage.hidden = false;
          refs.printActivity.dataset.image = 'ready';
        };
        refs.printImage.onerror = () => {
          if (printImageKey === imageKey) refs.printImage.hidden = true;
        };
        refs.printImage.src = imageKey;
      } else refs.printImage.removeAttribute('src');
    }
    renderPrintTime();
  }
  renderPrintLight();
  syncExpandedLighting();
}

function renderPrintLight() {
  const button = refs.printLight;
  if (!button) return;
  const reported =
    typeof printActivity?.light === 'boolean' ? printActivity.light : null;
  if (
    printLightRequest &&
    (reported === printLightRequest.on ||
      monotonicNow() > printLightRequest.until)
  )
    printLightRequest = null;
  setHidden(button, reported === null);
  const on = printLightRequest ? printLightRequest.on : reported === true;
  button.setAttribute('aria-pressed', String(on));
  if (refs.printActivity)
    refs.printActivity.dataset.lamp =
      reported === null ? 'unknown' : on ? 'on' : 'off';
  button.dataset.pending = String(!!printLightRequest);
  button.disabled = isUnavailable() || printLightRequest?.sending === true;
}

if (refs.printLight)
  refs.printLight.addEventListener('click', async () => {
    if (
      typeof printActivity?.light !== 'boolean' ||
      printLightRequest?.sending ||
      isUnavailable()
    )
      return;
    const on = !(printLightRequest
      ? printLightRequest.on
      : printActivity.light);
    const request = { on, until: monotonicNow() + 8000, sending: true };
    printLightRequest = request;
    renderPrintLight();
    try {
      await postJson(PRINT_LIGHT_URL, { on });
      if (printLightRequest === request) request.sending = false;
    } catch {
      if (printLightRequest === request) printLightRequest = null;
      showToast('Lampan i skrivaren svarade inte. Försök igen.', 'error');
    }
    renderPrintLight();
  });

if (refs.activitySwap)
  refs.activitySwap.addEventListener('click', () => {
    printSwapChoice =
      refs.activitySwap.dataset.shows === 'print' ? 'print' : 'music';
    syncExpandedLighting();
  });

refs.musicMenu.addEventListener('click', () => {
  musicMenuOpen = !musicMenuOpen;
  if (!musicMenuOpen && musicDetailsOpen) setMusicDetailsOpen(false);
  syncMusicPresentation();
  renderArtwork(latestPayload, musicTarget);
});
refs.contextPrevious.addEventListener('click', () => {
  contextPage = Math.max(0, contextPage - 1);
  renderContextPage();
});
refs.contextNext.addEventListener('click', () => {
  contextPage += 1;
  renderContextPage();
});
refs.cameraPrevious.addEventListener('click', () => {
  cameraPage = Math.max(0, cameraPage - 1);
  renderCamera(latestPayload);
});
refs.cameraNext.addEventListener('click', () => {
  cameraPage += 1;
  renderCamera(latestPayload);
});

function flushPresentation() {
  if (interactionPointers.size) return;
  const caughtUp =
    !presentationDeferred &&
    heldPlaybackAction === undefined &&
    !cameraControlsDeferred;
  presentationDeferred = false;
  heldPlaybackAction = undefined;
  if (caughtUp || !latestPayload) return;
  renderContext(latestPayload);
  renderScenes(latestPayload);
  renderMusic(latestPayload);
  renderCamera(latestPayload);
}
document.addEventListener('pointerdown', (event) => {
  if (!root.contains?.(event.target)) return;
  interactionPointers.add(event.pointerId);
  if (refs.musicPlayback.contains?.(event.target))
    heldPlaybackAction = musicPlaybackAction(latestPayload, musicTarget);
});
function releasePointer(event) {
  interactionPointers.delete(event.pointerId);
  window.clearTimeout(presentationTimer);
  presentationTimer = window.setTimeout(flushPresentation, 0);
}
document.addEventListener('pointerup', releasePointer);
document.addEventListener('pointercancel', releasePointer);
document.addEventListener('focusout', () => {
  window.clearTimeout(presentationTimer);
  presentationTimer = window.setTimeout(flushPresentation, 0);
});
window.addEventListener('blur', () => {
  interactionPointers.clear();
  flushPresentation();
});

// Camera media is scoped to one server-issued view. No HA credentials enter the browser.

// Two canvases under the live image keep the last frame on screen: a sharp copy
// in the same place and a soft, blurred fill for the letterbox. A frame swap can
// then never show black, even if the Hub's browser repaints the image late.
let cameraCanvases = null;
function cameraUnderlays() {
  if (cameraCanvases) return cameraCanvases;
  const frame = refs.cameraImage?.parentElement;
  if (typeof frame?.insertBefore !== 'function') return null;
  const make = (className) => {
    const canvas = document.createElement('canvas');
    if (typeof canvas?.getContext !== 'function') return null;
    canvas.className = className;
    canvas.setAttribute('aria-hidden', 'true');
    frame.insertBefore(canvas, refs.cameraImage);
    return canvas;
  };
  const blur = make('camera-blur');
  const under = blur && make('camera-under');
  cameraCanvases = blur && under ? { blur, under } : null;
  return cameraCanvases;
}
function paintCameraUnderlay() {
  const image = refs.cameraImage;
  if (!image?.complete || !image.naturalWidth || image.hidden) return;
  const canvases = cameraUnderlays();
  if (!canvases) return;
  try {
    // The underlay only shows between two frames and is far larger than the
    // camera card, so it is kept small; a canvas is resized only when its size
    // changes, because resizing reallocates the bitmap.
    const width = Math.min(image.naturalWidth, 640);
    const height = Math.max(
      1,
      Math.round((width * image.naturalHeight) / image.naturalWidth),
    );
    const blurHeight = Math.max(1, Math.round((48 * height) / width));
    if (canvases.under.width !== width) canvases.under.width = width;
    if (canvases.under.height !== height) canvases.under.height = height;
    canvases.under.getContext('2d')?.drawImage(image, 0, 0, width, height);
    if (canvases.blur.width !== 48) canvases.blur.width = 48;
    if (canvases.blur.height !== blurHeight) canvases.blur.height = blurHeight;
    canvases.blur
      .getContext('2d')
      ?.drawImage(image, 0, 0, canvases.blur.width, canvases.blur.height);
  } catch {
    // A frame that cannot be drawn leaves the previous underlay in place.
  }
}
function clearCameraUnderlay() {
  if (!cameraCanvases) return;
  cameraCanvases.under.width = 0;
  cameraCanvases.blur.width = 0;
}
// The close button's ring shows the time left of the view.
function updateCameraCountdown() {
  if (!cameraActive) return;
  const left = Math.max(
    0,
    Math.ceil((cameraActive.expiresAt - estimatedServerNow()) / 1000),
  );
  const total = Number(
    latestPayload?.cameraDashboard?.settings?.durationSeconds,
  );
  setText(refs.cameraCountdown, `${left} s`);
  refs.cameraClose.style?.setProperty(
    '--cam-left',
    String(Number.isFinite(total) && total > 0 ? Math.min(1, left / total) : 1),
  );
}
function cameraMediaUrl(value) {
  if (typeof value !== 'string' || !/^(\/|\.\/)/.test(value)) return null;
  try {
    const url = new URL(value, location.href);
    return url.origin === location.origin && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function stopCameraMedia() {
  const hadMedia = cameraMediaKey || cameraImageController || cameraObjectUrl;
  cameraMediaEpoch += 1;
  window.clearTimeout(cameraImageTimer);
  window.clearTimeout(cameraMediaTimeout);
  cameraImageController?.abort();
  cameraImageController = null;
  if (!hadMedia) return;
  refs.cameraImage.onload = null;
  refs.cameraImage.onerror = null;
  refs.cameraImage.removeAttribute('src');
  refs.cameraImage.hidden = true;
  clearCameraUnderlay();
  if (cameraObjectUrl) URL.revokeObjectURL(cameraObjectUrl);
  cameraObjectUrl = null;
  cameraMediaKey = null;
}

function cameraCanRun(epoch) {
  return (
    epoch === cameraMediaEpoch &&
    !stopped &&
    !isUnavailable() &&
    document.visibilityState !== 'hidden' &&
    !cameraPagedAway &&
    !refs.cameraPanel.hidden &&
    cameraActive?.expiresAt > estimatedServerNow()
  );
}

// Decode offscreen so a bad candidate never replaces the last good frame.
function decodeCameraFrame(url, signal) {
  return new Promise((resolve, reject) => {
    const candidate = document.createElement('img');
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      candidate.onload = null;
      candidate.onerror = null;
      signal.removeEventListener('abort', aborted);
      // Emptied, not removed: Chrome never frees a detached picture whose
      // `src` attribute was taken away, and a new one is made for every frame.
      candidate.src = '';
      if (error) reject(error);
      else resolve();
    };
    const aborted = () => finish(new Error('image_aborted'));
    candidate.onload = () => finish();
    candidate.onerror = () => finish(new Error('image_decode_failed'));
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
    else candidate.src = url;
  });
}

function startCameraImages(active, epoch) {
  window.clearTimeout(cameraMediaTimeout);
  const imageUrl = cameraMediaUrl(active.imageUrl);
  if (!imageUrl) {
    refs.cameraPlaceholder.textContent = 'Kamerabilden är inte tillgänglig.';
    refs.cameraStatus.textContent =
      'Ingen bild kunde hämtas. Rumskontrollerna fungerar som vanligt.';
    return;
  }
  let failures = 0;
  const frame = async () => {
    if (!cameraCanRun(epoch)) return;
    const controller = new AbortController();
    cameraImageController = controller;
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    cameraMediaTimeout = timeout;
    let candidateUrl = null;
    try {
      const response = await fetch(imageUrl, {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (
        !response.ok ||
        !response.headers.get('content-type')?.startsWith('image/')
      )
        throw new Error('image_unavailable');
      const blob = await response.blob();
      if (!cameraCanRun(epoch)) return;
      if (blob.size > 8 * 1024 * 1024) throw new Error('image_too_large');
      candidateUrl = URL.createObjectURL(blob);
      await decodeCameraFrame(candidateUrl, controller.signal);
      if (!cameraCanRun(epoch)) return;
      const previousUrl = cameraObjectUrl;
      cameraObjectUrl = candidateUrl;
      candidateUrl = null;
      refs.cameraImage.src = cameraObjectUrl;
      if (previousUrl) URL.revokeObjectURL(previousUrl);
      failures = 0;
      refs.cameraImage.hidden = false;
      setHidden(refs.cameraPlaceholder, true);
      window.setTimeout(paintCameraUnderlay, 80);
      refs.cameraStatus.textContent = `Uppdaterad bild kl. ${new Date().toLocaleTimeString('sv-SE')}`;
      cameraImageTimer = window.setTimeout(frame, 1000);
    } catch {
      if (!cameraCanRun(epoch)) return;
      failures += 1;
      refs.cameraStatus.textContent =
        failures < 3
          ? 'Ingen ny bild. Försöker igen …'
          : 'Kameran svarar inte. Stäng och öppna vyn för att försöka igen.';
      if (!refs.cameraImage.hidden)
        refs.cameraStatus.textContent += ' Bilden är inaktuell.';
      if (failures < 3) cameraImageTimer = window.setTimeout(frame, 2000);
    } finally {
      if (candidateUrl) URL.revokeObjectURL(candidateUrl);
      window.clearTimeout(timeout);
      if (cameraImageController === controller) cameraImageController = null;
    }
  };
  void frame();
}

// Pages (pages.js): while a page other than Hem is shown the camera fetches
// no frames. The last frame stays, so a swipe back shows it at once, and
// fetching resumes as soon as Hem is the page again.
let cameraPagedAway = false;
window.addEventListener('lugn:page', (event) => {
  const away = event?.detail?.page !== 'home';
  if (away === cameraPagedAway) return;
  cameraPagedAway = away;
  // Either way the running loop ends now, its request and decode included;
  // the last shown frame stays.
  cameraMediaEpoch += 1;
  window.clearTimeout(cameraImageTimer);
  window.clearTimeout(cameraMediaTimeout);
  cameraImageController?.abort();
  cameraImageController = null;
  if (away || !cameraMediaKey || !cameraActive) return;
  startCameraImages(cameraActive, cameraMediaEpoch);
});

function startCameraMedia(active) {
  stopCameraMedia();
  cameraMediaKey = `${active.id}|${active.imageUrl ?? ''}`;
  refs.cameraPlaceholder.hidden = false;
  refs.cameraPlaceholder.textContent = 'Hämtar kamerabild …';
  refs.cameraStatus.textContent = 'Tyst kameravy · uppdateras varje sekund';
  startCameraImages(active, cameraMediaEpoch);
}

function renderCamera(payload) {
  const camera = payload?.cameraDashboard;
  const allowed = camera?.settings?.enabled === true;
  const viewers = camera?.settings?.viewers;
  const viewerAllowed =
    !Array.isArray(viewers) || viewers.includes(roleName(payload?.role));
  const definitions = Array.isArray(camera?.definitions)
    ? camera.definitions.filter((item) => item.enabled && item.available)
    : [];
  refs.cameraMenu.hidden = false;
  refs.cameraMenu.setAttribute(
    'aria-disabled',
    String(!allowed || !viewerAllowed || !definitions.length),
  );
  refs.cameraMenu.disabled = isUnavailable() || cameraActionRequests > 0;
  const cameraPages = Math.max(1, Math.ceil(definitions.length / 2));
  cameraPage = Math.min(cameraPage, cameraPages - 1);
  if (refs.cameraPagination) {
    setHidden(refs.cameraPagination, !cameraChoicesOpen || cameraPages <= 1);
    refs.cameraPrevious.disabled = cameraPage === 0;
    refs.cameraNext.disabled = cameraPage === cameraPages - 1;
    setText(refs.cameraPageLabel, `${cameraPage + 1} / ${cameraPages}`);
  }
  const choicesKey = JSON.stringify([definitions, cameraPage]);
  if (
    cameraChoicesKey !== choicesKey &&
    (typeof presentationHeld !== 'function' ||
      !presentationHeld(refs.cameraChoices))
  ) {
    cameraChoicesKey = choicesKey;
    refs.cameraChoices.replaceChildren(
      ...definitions.slice(cameraPage * 2, cameraPage * 2 + 2).map((item) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = item.name;
        button.dataset.cameraId = item.id;
        button.addEventListener('click', () => {
          void cameraAction('show', item.id);
        });
        return button;
      }),
    );
  }
  for (const button of refs.cameraChoices.children)
    button.disabled =
      !allowed ||
      !viewerAllowed ||
      !definitions.some((item) => item.id === button.dataset.cameraId) ||
      cameraActionPending ||
      cameraActionRequests > 0 ||
      isUnavailable();
  if (camera?.active?.id && cameraCloseHoldUntil > estimatedServerNow()) {
    cameraDismissedIds.add(camera.active.id);
    if (cameraDismissedIds.size > 32)
      cameraDismissedIds.delete(cameraDismissedIds.values().next().value);
  }
  const showingPending =
    cameraActionPending &&
    cameraPendingShow &&
    cameraCloseHoldUntil <= estimatedServerNow() &&
    allowed &&
    viewerAllowed;
  const active =
    allowed &&
    viewerAllowed &&
    camera?.definitions?.some(
      (item) => item.id === camera?.active?.cameraId && item.enabled,
    ) &&
    cameraCloseHoldUntil <= estimatedServerNow() &&
    !cameraDismissedIds.has(camera?.active?.id) &&
    camera?.active?.expiresAt > estimatedServerNow()
      ? camera.active
      : null;
  if (typeof interactionPointers !== 'undefined') {
    if (!interactionPointers.size) cameraControlsDeferred = false;
    else if (!cameraActive && active) cameraControlsDeferred = true;
    refs.cameraClose.disabled = cameraControlsDeferred;
  }
  if (cameraActive && !active && document.activeElement === refs.cameraClose)
    refs.cameraMenu.focus?.();
  cameraActive = active;
  for (const button of refs.cameraChoices.children)
    button.setAttribute(
      'aria-pressed',
      String(!!active && button.dataset.cameraId === active.cameraId),
    );
  setHidden(refs.cameraPanel, !active && !showingPending);
  if (!allowed || !viewerAllowed) cameraChoicesOpen = false;
  if (refs.cameraPagination)
    setHidden(refs.cameraPagination, !cameraChoicesOpen || cameraPages <= 1);
  // The cameras live in the bottom bar as direct choices.
  setHidden(refs.cameraChoices, false);
  refs.cameraMenu.setAttribute('aria-expanded', String(cameraChoicesOpen));
  refs.cameraMenu.textContent =
    cameraActionRequests > 0
      ? cameraCloseHoldUntil > estimatedServerNow()
        ? 'Stänger …'
        : 'Öppnar …'
      : active
        ? 'Byt kamera'
        : !allowed || !viewerAllowed || !definitions.length
          ? 'Kamera · ej tillgänglig'
          : 'Kamera';
  if (typeof root !== 'undefined')
    root.dataset.cameraVisible = String(
      !!active || !!showingPending || cameraChoicesOpen,
    );
  refs.musicSection.dataset.camera = String(
    !!active || !!showingPending || cameraChoicesOpen,
  );
  syncExpandedLighting();
  setText(
    refs.musicHeading,
    active || showingPending ? 'Utanför rummet' : 'Musik',
  );
  if (!active || isUnavailable() || document.visibilityState === 'hidden') {
    if (cameraMediaKey) stopCameraMedia();
    if (showingPending && !active) {
      setText(
        refs.cameraName,
        definitions.find((item) => item.id === cameraPendingShow)?.name ||
          'Kamera',
      );
      setText(refs.cameraReason, 'Väntar på servern');
      setText(refs.cameraCountdown, '');
      refs.cameraPlaceholder.hidden = false;
      refs.cameraPlaceholder.textContent = 'Öppnar kameravyn …';
      refs.cameraStatus.textContent = 'Du kan stänga vyn medan den öppnas.';
    }
    if (active && isUnavailable())
      refs.cameraStatus.textContent =
        'Kontakten med Lugn bröts. Kameran har stoppats.';
    return;
  }
  setText(refs.cameraName, active.name);
  setText(refs.cameraReason, active.reason || 'Manuellt öppnad');
  updateCameraCountdown();
  refs.cameraImage.alt = `${active.name}, senast hämtade kamerabild`;
  const key = `${active.id}|${active.imageUrl ?? ''}`;
  if (cameraMediaKey !== key) void startCameraMedia(active);
}

async function cameraAction(action, cameraId) {
  const currentCamera = latestPayload?.cameraDashboard;
  if (
    action === 'show' &&
    (currentCamera?.settings?.enabled !== true ||
      (Array.isArray(currentCamera.settings.viewers) &&
        !currentCamera.settings.viewers.includes(
          roleName(latestPayload?.role),
        )) ||
      !currentCamera.definitions?.some(
        (item) => item.id === cameraId && item.enabled && item.available,
      ))
  )
    return;
  if (
    action === 'show' &&
    (cameraActionPending || cameraActionRequests > 0 || isUnavailable())
  )
    return;
  cameraActionRequests += 1;
  const operation = ++cameraActionEpoch;
  if (action === 'hide') {
    cameraCloseHoldUntil = estimatedServerNow() + 60000;
    if (cameraActive?.id) cameraDismissedIds.add(cameraActive.id);
    cameraPendingShow = null;
    cameraChoicesOpen = false;
    stopCameraMedia();
    refs.cameraPanel.hidden = true;
    refs.musicSection.dataset.camera = 'false';
    refs.cameraMenu.focus?.();
  } else {
    cameraCloseHoldUntil = 0;
    cameraDismissedIds.clear();
    cameraPendingShow = cameraId;
    cameraChoicesOpen = false;
  }
  cameraActionPending = true;
  renderCamera(latestPayload);
  if (action === 'show') refs.cameraClose.focus?.();
  try {
    const result = await postJson(`${BASE_PATH}display-api/camera`, {
      action,
      ...(cameraId ? { cameraId } : {}),
    });
    if (operation !== cameraActionEpoch) {
      if (action === 'show' && cameraCloseHoldUntil > estimatedServerNow()) {
        await postJson(`${BASE_PATH}display-api/camera`, { action: 'hide' });
      }
      return;
    }
    if (result.cameraDashboard && latestPayload) {
      latestPayload.cameraDashboard = result.cameraDashboard;
      drawnStreamKey = '';
    }
    renderCamera(latestPayload);
  } catch {
    if (operation === cameraActionEpoch)
      showToast(
        action === 'hide'
          ? 'Vyn är stängd här. Servern kunde inte bekräfta stängningen.'
          : 'Kameran kunde inte öppnas. Kontrollera anslutningen och kamerainställningarna.',
        'error',
      );
  } finally {
    cameraActionRequests -= 1;
    if (operation === cameraActionEpoch) {
      cameraActionPending = false;
      cameraPendingShow = null;
    }
    renderCamera(latestPayload);
  }
}

refs.cameraMenu.addEventListener('click', () => {
  if (refs.cameraMenu.getAttribute('aria-disabled') === 'true') {
    showToast(
      'Kameran är inte tillgänglig för den här skärmen. Kontrollera kamerainställningarna i webbpanelen.',
      'error',
    );
    return;
  }
  if (interactionPointers.size) return;
  cameraChoicesOpen = !cameraChoicesOpen;
  renderCamera(latestPayload);
});
refs.cameraClose.addEventListener('click', () => {
  void cameraAction('hide');
});

refs.contextDetailsButton.addEventListener('click', () => {
  setContextDetailsOpen(!contextDetailsOpen);
});
refs.sceneOff.addEventListener('click', () => {
  if (!refs.sceneOff.disabled)
    void runCommand('scene:scene.all_off', { sceneId: 'scene.all_off' });
});
refs.bedtimeNight.addEventListener('click', () =>
  openBedtime('start', refs.bedtimeNight),
);
refs.bedtimeMorning.addEventListener('click', () => {
  void postBedtime('morning');
});
refs.bedtimeEdit.addEventListener('click', () =>
  openBedtime('plan', refs.bedtimeEdit),
);
refs.bedtimeClear.addEventListener('click', () => {
  void postBedtime('clear');
});
refs.bedtimeCancel.addEventListener('click', () => closeBedtime());
refs.bedtimeClose.addEventListener('click', () => closeBedtime());
refs.bedtimeForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (bedtimeDraft) void postBedtime(bedtimeDraft.action);
});
refs.bedtimeTime.addEventListener('input', () => {
  syncBedtimeForm();
});
for (const input of [
  refs.bedtimeAuto,
  refs.bedtimeButton,
  refs.bedtimeNone,
  refs.bedtimeMusic,
])
  input.addEventListener('change', () => {
    syncBedtimeForm();
  });
for (const [id, time] of [
  ['0700', '07:00'],
  ['0730', '07:30'],
  ['0800', '08:00'],
])
  document
    .querySelector(`#bedtime-time-${id}`)
    .addEventListener('click', () => {
      refs.bedtimeTime.value = time;
      syncBedtimeForm();
    });
// Use a regular modal overlay for older Nest Hub Chrome versions without dialog.
function bedtimeKeydown(event) {
  if (!bedtimeDraft) return;
  if (event.key === 'Escape') {
    event.preventDefault?.();
    closeBedtime();
  } else if (event.key === 'Tab') {
    const controls = [
      refs.bedtimeClose,
      refs.bedtimeTime,
      ...['0700', '0730', '0800'].map((id) =>
        document.querySelector(`#bedtime-time-${id}`),
      ),
      refs.bedtimeAuto,
      refs.bedtimeButton,
      refs.bedtimeNone,
      refs.bedtimeMusic,
      refs.bedtimeCancel,
      refs.bedtimeConfirm,
    ].filter((control) => !control.disabled);
    const first = controls[0];
    const last = controls.at(-1);
    if (
      !controls.includes(document.activeElement) ||
      (event.shiftKey && document.activeElement === first) ||
      (!event.shiftKey && document.activeElement === last)
    ) {
      event.preventDefault?.();
      (event.shiftKey ? last : first)?.focus?.();
    }
  }
}
refs.musicArtworkImage.addEventListener('error', () => {
  refs.musicArtworkImage.hidden = true;
  refs.musicArtwork.dataset.state = 'unavailable';
  root.dataset.artColor = 'false';
});
// One presentation rule for every image shape: the hero always fills the
// sleeve's width at the top, with the nearest of four boxes and a centered
// crop of at most about a third, so covers, video thumbnails, panoramas and
// portrait frames all read as the same sleeve. Only extreme strips are shown
// whole inside the box over their own blur.
//   tall 4:5 (0.45–0.8) · square 1:1 (0.8–1.2) · wide 3:2 (1.2–1.9)
//   panorama 2:1 (1.9–3.2) · strip (beyond either end)
function artworkShape(width, height) {
  if (!width || !height) return 'square';
  const ratio = width / height;
  if (ratio > 3.2 || ratio < 0.45) return 'strip';
  return ratio >= 1.9
    ? 'panorama'
    : ratio > 1.2
      ? 'wide'
      : ratio < 0.8
        ? 'tall'
        : 'square';
}

// Thumbnails often carry baked-in black bars (a 16:9 video in a 4:3 frame).
// Find them on a small sample and return a cropped copy, or null.
function trimmedArtwork(image) {
  try {
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (!width || !height || width < 32 || height < 32) return null;
    const sampleWidth = 64;
    const sampleHeight = Math.max(8, Math.round((64 * height) / width));
    const sample = document.createElement('canvas');
    if (typeof sample?.getContext !== 'function') return null;
    sample.width = sampleWidth;
    sample.height = sampleHeight;
    const context = sample.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image, 0, 0, sampleWidth, sampleHeight);
    const pixels = context.getImageData(0, 0, sampleWidth, sampleHeight).data;
    const dark = (x, y) => {
      const index = (y * sampleWidth + x) * 4;
      return Math.max(pixels[index], pixels[index + 1], pixels[index + 2]) < 22;
    };
    const rowDark = (y) => {
      for (let x = 0; x < sampleWidth; x++) if (!dark(x, y)) return false;
      return true;
    };
    const columnDark = (x) => {
      for (let y = 0; y < sampleHeight; y++) if (!dark(x, y)) return false;
      return true;
    };
    let top = 0;
    while (top < sampleHeight / 2 && rowDark(top)) top += 1;
    let bottom = sampleHeight - 1;
    while (bottom > sampleHeight / 2 && rowDark(bottom)) bottom -= 1;
    let left = 0;
    while (left < sampleWidth / 2 && columnDark(left)) left += 1;
    let right = sampleWidth - 1;
    while (right > sampleWidth / 2 && columnDark(right)) right -= 1;
    const cutY = (top + (sampleHeight - 1 - bottom)) / sampleHeight;
    const cutX = (left + (sampleWidth - 1 - right)) / sampleWidth;
    // Only real bars on both sides; a dark scene edge is not a letterbox.
    const barsY = cutY >= 0.08 && top > 0 && bottom < sampleHeight - 1;
    const barsX = cutX >= 0.08 && left > 0 && right < sampleWidth - 1;
    if ((!barsY && !barsX) || bottom <= top || right <= left) return null;
    // Crop only the axis that has bars, a half sample inside each bar edge.
    const x = barsX ? Math.round(((left + 0.5) / sampleWidth) * width) : 0;
    const y = barsY ? Math.round(((top + 0.5) / sampleHeight) * height) : 0;
    const w = barsX
      ? Math.round(((right - left) / sampleWidth) * width)
      : width;
    const h = barsY
      ? Math.round(((bottom - top) / sampleHeight) * height)
      : height;
    const crop = document.createElement('canvas');
    crop.width = w;
    crop.height = h;
    crop.getContext('2d')?.drawImage(image, x, y, w, h, 0, 0, w, h);
    return crop.toDataURL('image/jpeg', 0.92);
  } catch {
    return null;
  }
}

function presentArtwork() {
  const image = refs.musicArtworkImage;
  image.hidden = false;
  refs.musicArtwork.dataset.state = 'available';
  pulse(refs.musicArtwork, 'art-in');
  refs.musicArtwork.dataset.aspect = artworkShape(
    image.naturalWidth,
    image.naturalHeight,
  );
  // A strip sits whole inside its box; its visible span lets CSS fade exactly
  // at the image's own edges instead of the box's.
  const ratio = image.naturalWidth / image.naturalHeight || 1;
  const wideStrip = ratio > 1;
  refs.musicArtwork.dataset.strip = wideStrip ? 'wide' : 'tall';
  refs.musicArtwork.style?.setProperty(
    '--strip-span',
    `${Math.round(Math.min(1, wideStrip ? 2 / ratio : ratio) * 1000) / 10}%`,
  );
  // The hero sits at the top over a blurred copy of the same (trimmed) image.
  const source = image.currentSrc || image.src;
  if (refs.musicArtwork.style && source)
    refs.musicArtwork.style.setProperty(
      '--art-url',
      `url("${String(source).replace(/["\\\n]/g, '')}")`,
    );
  updateArtworkColor(image);
}

refs.musicArtworkImage.addEventListener('load', () => {
  const image = refs.musicArtworkImage;
  if (image.dataset?.trimming === 'true') {
    image.dataset.trimming = 'false';
    presentArtwork();
    return;
  }
  if (refs.musicArtwork.dataset.state !== 'loading') return;
  const trimmed = trimmedArtwork(image);
  if (trimmed && image.dataset) {
    image.dataset.trimming = 'true';
    image.src = trimmed;
    return;
  }
  presentArtwork();
});
document.addEventListener('keydown', (event) => {
  if (
    !bedtimeDraft &&
    event.target === refs.musicPlayback &&
    ['Enter', ' '].includes(event.key)
  )
    heldPlaybackAction ??= musicPlaybackAction(latestPayload, musicTarget);
  if (bedtimeDraft) {
    bedtimeKeydown(event);
    return;
  }
  if (event.key === 'Escape') closeHubOverlay();
});

// Closes what lies open over the dashboard, topmost first; false when nothing
// is. Escape and the mouse's back button (hub-history.js) share it.
function closeHubOverlay() {
  if (bedtimeDraft) {
    closeBedtime();
    return true;
  }
  if (cameraActive || cameraChoicesOpen || cameraPendingShow) {
    void cameraAction('hide');
    refs.cameraMenu.focus?.();
  } else if (contextDetailsOpen) {
    setContextDetailsOpen(false);
    refs.contextDetailsButton.focus?.();
  } else if (musicDetailsOpen) {
    setMusicDetailsOpen(false);
    refs.musicDetailsButton.focus?.();
  } else return false;
  return true;
}

document.addEventListener('keyup', (event) => {
  if (
    event.target !== refs.musicPlayback ||
    !['Enter', ' '].includes(event.key)
  )
    return;
  window.clearTimeout(presentationTimer);
  presentationTimer = window.setTimeout(flushPresentation, 0);
});

refs.presenceCountOne.addEventListener('click', () => {
  if (refs.presenceCountOne.disabled) return;
  void runCommand('presence:one', {});
});

refs.sceneGrid.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-scene]');
  if (!button || !refs.sceneGrid.contains(button)) return;
  const sceneId = button.dataset.scene;
  if (
    !sceneId ||
    button.disabled ||
    !getSceneList(latestPayload).some((scene) => scene.id === sceneId)
  )
    return;
  void runCommand(`scene:${sceneId}`, { sceneId });
});

for (const [button, mode] of [
  [refs.musicVolumeAuto, 'auto'],
  [refs.musicVolumeManual, 'manual'],
]) {
  button.addEventListener('click', () => {
    if (!musicTarget) return;
    void runCommand(`volume-authority:${musicTarget}`, {
      target: musicTarget,
      mode,
    });
  });
}

refs.musicPlayback.addEventListener('click', () => {
  const device = latestPayload?.state?.music?.devices?.[musicTarget];
  if (!device) return;
  if (refs.musicPlayback.disabled) return;
  const value =
    heldPlaybackAction ?? musicPlaybackAction(latestPayload, musicTarget);
  void runCommand(`music:${musicTarget}`, {
    target: musicTarget,
    request: { property: 'playback', value },
  });
});

function musicPlaybackAction(payload, target) {
  const desktop = payload?.state?.music?.computerPlayback?.[target];
  if (desktop?.active === true)
    return desktop.playback === 'playing' ? 'paused' : 'playing';
  return payload?.musicPlaybackPolicies?.[target]?.manualPause
    ? 'playing'
    : payload?.state?.music?.devices?.[target]?.observed?.playback === 'playing'
      ? 'paused'
      : 'playing';
}

function selectMusicPreset(presetId) {
  if (!musicTarget) return;
  void runCommand(`music-preset:${musicTarget}`, {
    target: musicTarget,
    presetId,
  });
}

refs.musicPresetDj.addEventListener('click', () => {
  selectMusicPreset(1);
});

refs.musicPresetOptical.addEventListener('click', () => {
  selectMusicPreset(4);
});

function musicVolumeForControl(device) {
  const volume = device?.requested?.volume ?? device?.observed?.volume;
  return typeof volume === 'number' && Number.isFinite(volume)
    ? Math.min(1, Math.max(0, volume))
    : null;
}

function stepMusicVolume(direction) {
  const device = latestPayload?.state?.music?.devices?.[musicTarget];
  const volume = musicVolumeForControl(device);
  if (!musicTarget || volume === null) return;
  const value =
    Math.round(Math.min(1, Math.max(0, volume + direction * 0.05)) * 100) / 100;
  if (value === volume) return;
  void runCommand(`music:${musicTarget}`, {
    target: musicTarget,
    request: { property: 'volume', value },
  });
}

refs.musicVolumeDown.addEventListener('click', () => {
  stepMusicVolume(-1);
});

refs.musicVolumeUp.addEventListener('click', () => {
  stepMusicVolume(1);
});

refs.musicDetailsButton.addEventListener('click', () => {
  setMusicDetailsOpen(!musicDetailsOpen);
});

refs.retry.addEventListener('click', () => {
  window.clearTimeout(timer);
  void refresh();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    shownAt = Date.now();
    window.clearTimeout(timer);
    connectStream();
    void refresh();
  } else {
    stopCameraMedia();
    disconnectStream();
    window.clearTimeout(reconnectTimer);
  }
});

window.addEventListener('pagehide', () => {
  stopped = true;
  stopCameraMedia();
  clearComputerMediaDisplay();
  clearMusicPause();
  disconnectStream();
  window.clearTimeout(reconnectTimer);
  window.clearTimeout(timer);
  window.clearInterval(clockTimer);
  window.clearTimeout(toastTimer);
  window.clearTimeout(presentationTimer);
  interactionPointers.clear();
});

setMusicDetailsOpen(false);
setClock();
window.addEventListener('lugn:page', (event) => {
  if (event?.detail?.page === 'home') setClock();
});
clockTimer = window.setInterval(setClock, 1000);
void refresh();
connectStream();

// A Hub opened with #probe runs the on-device profile (hub-probe.js) once the
// dashboard has settled; nothing is loaded otherwise.
if (/^#probe(:|$)/.test(location.hash)) {
  const probe = document.createElement('script');
  probe.src = './hub-probe.js';
  document.head.append(probe);
}
