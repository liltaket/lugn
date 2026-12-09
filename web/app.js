const API_ROOT = '/ui/api';

// Bolt optimization: Cache Intl instantiation instead of recreating inside render function
const timeFormat = new Intl.DateTimeFormat('sv-SE', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

const heroClockFormat = new Intl.DateTimeFormat('sv-SE', {
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Stockholm',
});
const heroDateFormat = new Intl.DateTimeFormat('sv-SE', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  timeZone: 'Europe/Stockholm',
});
// Bolt optimization: Cache Intl.DateTimeFormat instead of recreating inside render function
const routineDateFormat = new Intl.DateTimeFormat('sv-SE', {
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Stockholm',
});

const loginView = document.getElementById('login-view');
const dashboardView = document.getElementById('dashboard-view');
const loginForm = document.getElementById('login-form');
const tokenInput = document.getElementById('api-token');
const tokenHelp = document.getElementById('token-help');
const loginError = document.getElementById('login-error');
const loginSubmit = document.getElementById('login-submit');
const loginTitle = document.getElementById('login-title');
const loginDescription = document.getElementById('login-description');
const loginInitialStatus = document.getElementById('login-initial-status');
const clerkLogin = document.getElementById('clerk-login');
const clerkStatus = document.getElementById('clerk-status');
const clerkSignInTarget = document.getElementById('clerk-sign-in');
const clerkRetry = document.getElementById('clerk-retry');
const logoutButton = document.getElementById('logout-button');
const liveStatus = document.getElementById('live-status');
const liveStatusLabel = document.getElementById('live-status-label');
const updatedAt = document.getElementById('updated-at');
const roomPresence = document.getElementById('room-presence');
const presenceTitle = document.getElementById('presence-title');
const presenceDetail = document.getElementById('presence-detail');
const healthTitle = document.getElementById('health-title');
const healthChip = document.getElementById('health-chip');
const integrationList = document.getElementById('integration-list');
const systemAlert = document.getElementById('system-alert');
const sceneSummary = document.getElementById('scene-summary');
const sceneList = document.getElementById('scene-list');
const reapplyButton = document.getElementById('reapply-button');
const createPresetButton = document.getElementById('create-preset-button');
const presetEditor = document.getElementById('preset-editor');
const presetForm = document.getElementById('preset-form');
const presetFields = document.getElementById('preset-fields');
const presetName = document.getElementById('preset-name');
const presetLightList = document.getElementById('preset-light-list');
const presetStatus = document.getElementById('preset-status');
const closePresetButton = document.getElementById('close-preset-button');
const savePresetButton = document.getElementById('save-preset-button');
const saveActivatePresetButton = document.getElementById(
  'save-activate-preset-button',
);
const deletePresetButton = document.getElementById('delete-preset-button');
const presetConfirm = document.getElementById('preset-confirm');
const presetConfirmMessage = document.getElementById('preset-confirm-message');
const presetConfirmYes = document.getElementById('preset-confirm-yes');
const presetConfirmNo = document.getElementById('preset-confirm-no');
const mappingSummary = document.getElementById('mapping-summary');
const musicList = document.getElementById('music-list');
const computerSection = document.getElementById('computer-section');
const computerList = document.getElementById('computer-list');
const lightList = document.getElementById('light-list');
const actionStatus = document.getElementById('action-status');
const heroTime = document.getElementById('hero-time');
const heroDate = document.getElementById('hero-date');
const heroScene = document.getElementById('hero-scene');
const heroLight = document.getElementById('hero-light');

let csrfToken = null;
let tokenRequired = true;
let authProvider = 'token';
let authConfigLoaded = false;
let clerkPublishableKey = null;
let clerkClient = null;
let clerkLoadPromise = null;
let clerkSignInMounted = false;
let clerkListener = null;
let clerkHandshakeReady = false;
let clerkExchangeInProgress = false;
let clerkSessionExchangeSuppressed = false;
let clerkSignOutPending = false;
let clerkAccountRejected = false;
let sessionExpiresAt = null;
let sessionRenewTimer = null;
let sessionRenewInProgress = false;
let sessionRenewDone = null;
let overview = null;
let overviewStale = false;
let overviewReceivedAt = 0;
let lastOverviewAt = 0;
// When the event stream itself last delivered; the panel's own reads do not
// count, so a stream that stalls while open keeps being read.
let lastStreamAt = 0;
let overviewInstanceId;
let overviewInstanceGeneration = 0;
let overviewDeliveryRevision = -1;
// Snapshots accepted so far, from the stream or a read.
let overviewSnapshots = 0;
const retiredOverviewInstances = new Set();
let eventSource = null;
let pollTimer = null;
let actionMessage = '';
let actionTone = 'neutral';
const pendingActions = new Set();
let volumeSettingsDraft = null;
let volumeSettingsOriginal = null;
let volumeSettingsBusy = false;
let volumePreviewRevision = 0;
let presetDraft = null;
let presetOriginal = null;
let presetBusy = false;
let presetReturnFocus = null;
let presetConfirmationAction = null;
let routineDraft = null;
let wakeDraft = null;
let wakeOriginal = null;
let routineOriginal = null;
let routineGeneration = null;
let routinePreviewRevision = 0;
let cameraWebDraft = null;
let cameraWebOriginal = null;
let cameraWebGeneration;
let cameraWebBusy = false;
let cameraWebChoicesKey;
const cameraWebDismissedIds = new Set();
let cameraWebCloseHoldUntil = 0;
let cameraWebPendingShow = null;
let cameraWebActionEpoch = 0;
let cameraWebActionPending = false;
let cameraWebActionRequests = 0;
let cameraWebMediaEpoch = 0;
let cameraWebMediaKey = null;
let cameraWebImageTimer;
let cameraWebImageTimeout;
let cameraWebController;
let cameraWebObjectUrl;
let intelligenceDraft = null;
let intelligenceOriginal = null;
let intelligenceGeneration = null;
let mappingDraft = [];
const l2Pending = new Set();

class SessionExpiredError extends Error {}
class TokenRejectedError extends Error {}
class ClerkAuthorizationError extends Error {}

tokenHelp.textContent =
  'Använd installationens lokala HTTPS-adress eller en SSH-tunnel. Hämta åtkomsttoken på Lugn-värden enligt docs/OPERATIONS.md i ett privat terminalfönster och klistra in den bara här.';

tokenInput.addEventListener('input', () => {
  tokenInput.removeAttribute('aria-invalid');
});

loginForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void createSession();
});

logoutButton.addEventListener('click', () => {
  void endSession();
});

clerkRetry.addEventListener('click', () => {
  if (clerkSignOutPending) {
    void retryClerkSignOut();
  } else if (clerkAccountRejected) {
    void switchClerkAccount();
  } else if (clerkClient?.session) {
    void exchangeClerkSession(false);
  } else {
    void restoreSessionOnStartup();
  }
});

reapplyButton.addEventListener('click', () => {
  void invokeCapability('lighting.reapplyScene', {}, 'scene');
});

createPresetButton.addEventListener('click', () => openPresetEditor(null));
closePresetButton.addEventListener('click', requestClosePreset);
presetName.addEventListener('input', () => {
  if (presetDraft) presetDraft.name = presetName.value;
  updatePresetDirtyState();
});
presetForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void savePreset(event.submitter === saveActivatePresetButton);
});
deletePresetButton.addEventListener('click', () => {
  confirmPresetAction(
    'delete',
    `Radera ”${presetOriginal.name}”? Lampornas aktuella läge behålls.`,
    'Radera preset',
  );
});
presetConfirmNo.addEventListener('click', () => {
  const action = presetConfirmationAction;
  hidePresetConfirmation();
  (action === 'delete' ? deletePresetButton : closePresetButton).focus();
});
presetConfirmYes.addEventListener('click', () => {
  if (presetConfirmationAction === 'delete') void deletePreset();
  else closePresetEditor();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (!presetConfirm.hidden) {
      presetConfirmNo.click();
    } else if (!presetEditor.hidden) {
      requestClosePreset();
    }
  }
});

initializeLugn2();
initializeCameraWeb();
initializeAmbience();
void restoreSessionOnStartup();

function node(tag, className, text) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (text !== undefined) result.textContent = text;
  return result;
}

function setLiveStatus(label, tone = 'neutral') {
  liveStatusLabel.textContent = label;
  liveStatus.dataset.tone = tone;
}

function setLoginError(message, tokenRejected = false) {
  loginError.textContent = message;
  loginError.hidden = !message;
  if (tokenRejected) tokenInput.setAttribute('aria-invalid', 'true');
  else tokenInput.removeAttribute('aria-invalid');
}

function updateLoginPresentation() {
  const isClerk = authProvider === 'clerk';
  loginInitialStatus.hidden = authConfigLoaded;
  loginForm.hidden = !authConfigLoaded || isClerk;
  clerkLogin.hidden = !authConfigLoaded || !isClerk;
  tokenHelp.hidden = isClerk;
  loginTitle.textContent = isClerk ? 'Logga in till Lugn' : 'Anslut till Lugn';
  loginDescription.textContent = isClerk
    ? 'Använd ditt Lugn-konto för att se och styra rummets belysning och musik.'
    : 'Logga in för att se och styra rummets belysning och musik.';
  tokenInput.required = !isClerk && tokenRequired;
}

function setActionMessage(message, tone = 'neutral') {
  actionMessage = message;
  actionTone = tone;
  actionStatus.textContent = message;
  actionStatus.dataset.tone = tone;
}

function clearSessionRenewal() {
  if (sessionRenewTimer !== null) window.clearTimeout(sessionRenewTimer);
  sessionRenewTimer = null;
  sessionExpiresAt = null;
}

function parseSessionExpiry(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function scheduleSessionRenewal(expiresAt) {
  if (sessionRenewTimer !== null) window.clearTimeout(sessionRenewTimer);
  sessionRenewTimer = null;
  sessionExpiresAt = parseSessionExpiry(expiresAt);
  if (authProvider !== 'clerk' || sessionExpiresAt === null) return;

  const renewIn = Math.max(1000, sessionExpiresAt - Date.now() - 20_000);
  sessionRenewTimer = window.setTimeout(() => {
    sessionRenewTimer = null;
    void renewClerkSession();
  }, renewIn);
}

function scheduleRenewalRetry() {
  if (sessionRenewTimer !== null) window.clearTimeout(sessionRenewTimer);
  if (sessionExpiresAt === null) return;
  const untilExpiry = sessionExpiresAt - Date.now();
  const retryIn = Math.max(1000, Math.min(10_000, untilExpiry - 5000));
  sessionRenewTimer = window.setTimeout(() => {
    sessionRenewTimer = null;
    void renewClerkSession();
  }, retryIn);
}

function showLogin(message = '') {
  stopCameraWebMedia();
  clearSessionRenewal();
  stopLiveUpdates();
  csrfToken = null;
  overview = null;
  closePresetEditor(false);
  pendingActions.clear();
  dashboardView.hidden = true;
  loginView.hidden = false;
  logoutButton.hidden = true;
  tokenInput.disabled = authProvider === 'clerk';
  loginSubmit.disabled = authProvider === 'clerk';
  loginSubmit.textContent = 'Anslut';
  tokenInput.value = '';
  updateLoginPresentation();
  setLoginError(message);
  if (authProvider === 'clerk') {
    if (clerkSignOutPending) {
      clerkStatus.textContent =
        'Lugn-sessionen är avslutad. Logga ut från Clerk för att slutföra.';
      clerkStatus.hidden = false;
      clerkSignInTarget.hidden = true;
      clerkRetry.hidden = false;
    } else if (clerkClient?.session) {
      clerkStatus.textContent = 'Slutför inloggningen till Lugn.';
      clerkStatus.hidden = false;
      clerkSignInTarget.hidden = true;
      clerkRetry.hidden = true;
    } else {
      clerkStatus.hidden = true;
      clerkSignInTarget.hidden = false;
      clerkRetry.hidden = true;
      mountClerkSignIn();
    }
  }
  setLiveStatus('Inte ansluten');
}

function showDashboard() {
  loginView.hidden = true;
  dashboardView.hidden = false;
  logoutButton.hidden = false;
  logoutButton.disabled = false;
  if (clerkSignInMounted) {
    clerkClient?.unmountSignIn?.(clerkSignInTarget);
    clerkSignInMounted = false;
  }
}

async function createSession() {
  if (authProvider !== 'token') return;
  const token = tokenInput.value;
  if (tokenRequired && !token) return;

  await startSession(token, false);
}

async function startSession(credential, automatic) {
  if (authProvider === 'token' && tokenRequired && !credential) return;

  loginSubmit.disabled = true;
  loginSubmit.textContent = 'Ansluter…';
  loginSubmit.setAttribute('aria-busy', 'true');
  tokenInput.disabled = authProvider === 'clerk';
  setLoginError('');
  setLiveStatus('Skapar session', 'warn');
  if (authProvider === 'clerk') {
    clerkStatus.textContent = 'Verifierar inloggningen med Lugn…';
    clerkStatus.hidden = false;
    clerkSignInTarget.hidden = true;
    clerkRetry.hidden = true;
    if (clerkSignInMounted) {
      clerkClient?.unmountSignIn?.(clerkSignInTarget);
      clerkSignInMounted = false;
    }
  }

  try {
    const response = await fetch(`${API_ROOT}/session`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        authProvider === 'clerk'
          ? { sessionToken: credential }
          : { token: credential },
      ),
    });
    if (!response.ok) {
      if (response.status === 401 && authProvider === 'clerk')
        throw new Error('Clerk-sessionen kunde inte verifieras. Försök igen.');
      if (response.status === 403 && authProvider === 'clerk') {
        clerkAccountRejected = true;
        throw new Error('Det här Clerk-kontot har inte åtkomst till Lugn.');
      }
      if (response.status === 401 || response.status === 403)
        throw new TokenRejectedError('Kontrollera token och försök igen.');
      throw new Error('Sessionen kunde inte skapas. Försök igen.');
    }

    const result = await response.json();
    if (typeof result?.csrfToken !== 'string' || result.csrfToken.length === 0)
      throw new Error('Servern gav ingen giltig session. Försök igen.');
    const expiresAt = parseSessionExpiry(result.expiresAt);
    if (authProvider === 'clerk' && expiresAt === null)
      throw new Error('Servern gav ingen giltig sluttid för sessionen.');

    csrfToken = result.csrfToken;
    clerkAccountRejected = false;
    tokenInput.value = '';
    await openDashboard(result.csrfToken, expiresAt);
  } catch (error) {
    csrfToken = null;
    tokenInput.value = '';
    if (error instanceof SessionExpiredError) {
      setLoginError('Sessionen kunde inte verifieras. Logga in igen.');
    } else if (error instanceof Error) {
      setLoginError(error.message, error instanceof TokenRejectedError);
    } else {
      setLoginError('Sessionen kunde inte skapas. Försök igen.');
    }
    if (automatic && !tokenRequired && authProvider === 'token')
      setLoginError('Den lokala sessionen kunde inte skapas. Försök igen.');
    if (authProvider === 'clerk') {
      clerkStatus.hidden = true;
      clerkSignInTarget.hidden = true;
      clerkRetry.hidden = true;
      if (clerkClient?.session) {
        clerkRetry.textContent = clerkAccountRejected
          ? 'Byt Clerk-konto'
          : 'Försök igen';
        clerkRetry.hidden = false;
      } else clerkSignInTarget.hidden = false;
    }
    setLiveStatus('Inte ansluten', 'bad');
  } finally {
    tokenInput.disabled = authProvider === 'clerk';
    loginSubmit.disabled = authProvider === 'clerk';
    loginSubmit.textContent = 'Anslut';
    loginSubmit.removeAttribute('aria-busy');
  }
}

async function fetchAuthConfiguration() {
  const response = await fetch(`${API_ROOT}/auth-config`, {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  });
  // Permit an older Lugn release to keep using its token-based login.
  if (response.status === 404) return { provider: 'token' };
  if (!response.ok)
    throw new Error('Inloggningsinställningar kunde inte hämtas.');

  const config = await response.json();
  if (config?.provider === 'token') return { provider: 'token' };
  if (
    config?.provider === 'clerk' &&
    typeof config.publishableKey === 'string'
  ) {
    return {
      provider: 'clerk',
      publishableKey: config.publishableKey,
    };
  }
  throw new Error('Servern returnerade ogiltiga inloggningsinställningar.');
}

function clerkFrontendOrigin(publishableKey) {
  const match = /^(pk_(?:test|live)_)([A-Za-z0-9_-]+={0,2})$/.exec(
    publishableKey,
  );
  if (!match) throw new Error('Clerk-nyckeln har ett ogiltigt format.');

  const encoded = match[2]
    .replace(/=+$/, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const padded = encoded + '='.repeat((4 - (encoded.length % 4)) % 4);
  const decoded = window.atob(padded);
  if (!decoded.endsWith('$'))
    throw new Error('Clerk-nyckeln saknar en giltig frontend-adress.');

  const frontendHost = decoded.slice(0, -1);
  if (
    frontendHost.length > 253 ||
    frontendHost !== frontendHost.toLowerCase() ||
    !frontendHost.includes('.') ||
    frontendHost
      .split('.')
      .some(
        (label) =>
          label.length === 0 ||
          label.length > 63 ||
          !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
      )
  )
    throw new Error('Clerk-nyckeln innehåller en ogiltig frontend-adress.');

  const frontendUrl = new URL(`https://${frontendHost}`);
  if (frontendUrl.hostname !== frontendHost || frontendUrl.port !== '')
    throw new Error('Clerk-nyckeln innehåller en ogiltig frontend-adress.');
  return frontendUrl.origin;
}

function loadClerkScript(url, publishableKey = null) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timeout = window.setTimeout(() => {
      script.remove();
      reject(new Error('Clerk tog för lång tid att ladda.'));
    }, 30000);

    script.async = true;
    script.crossOrigin = 'anonymous';
    script.referrerPolicy = 'strict-origin-when-cross-origin';
    script.src = url;
    if (publishableKey)
      script.setAttribute('data-clerk-publishable-key', publishableKey);
    script.addEventListener(
      'load',
      () => {
        window.clearTimeout(timeout);
        resolve();
      },
      { once: true },
    );
    script.addEventListener(
      'error',
      () => {
        window.clearTimeout(timeout);
        script.remove();
        reject(new Error('Clerk kunde inte laddas. Kontrollera anslutningen.'));
      },
      { once: true },
    );
    document.head.append(script);
  });
}

async function initializeClerk(publishableKey) {
  if (clerkClient) return clerkClient;
  if (clerkLoadPromise) return clerkLoadPromise;
  if (typeof publishableKey !== 'string' || publishableKey.length === 0)
    throw new Error('Clerk saknar en publicerbar nyckel.');

  clerkLoadPromise = (async () => {
    const frontendOrigin = clerkFrontendOrigin(publishableKey);
    await loadClerkScript(
      `${frontendOrigin}/npm/@clerk/ui@1/dist/ui.browser.js`,
    );
    if (typeof window.__internal_ClerkUICtor !== 'function')
      throw new Error('Clerks inloggningsgränssnitt kunde inte laddas.');
    await loadClerkScript(
      `${frontendOrigin}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`,
      publishableKey,
    );

    const instance = window.Clerk;
    if (
      !instance ||
      typeof instance.load !== 'function' ||
      typeof instance.mountSignIn !== 'function' ||
      typeof instance.addListener !== 'function'
    ) {
      throw new Error('Clerk kunde inte startas i den här webbläsaren.');
    }

    await instance.load({
      ui: { ClerkUI: window.__internal_ClerkUICtor },
    });
    clerkClient = instance;
    return instance;
  })().catch((error) => {
    clerkLoadPromise = null;
    throw error;
  });
  return clerkLoadPromise;
}

function mountClerkSignIn() {
  if (!clerkClient || clerkSignInMounted || clerkClient.session) return;
  try {
    clerkClient.mountSignIn(clerkSignInTarget, {
      routing: 'hash',
      withSignUp: true,
      fallbackRedirectUrl: '/ui/',
      forceRedirectUrl: '/ui/',
      signUpFallbackRedirectUrl: '/ui/',
      signUpForceRedirectUrl: '/ui/',
      appearance: {
        variables: {
          colorPrimary: '#8ff0c4',
          colorTextOnPrimaryBackground: '#032015',
          colorBackground: '#0d1319',
          colorText: '#ecf0f2',
          colorTextSecondary: '#aab5be',
          colorInputBackground: '#06090d',
          colorInputText: '#ecf0f2',
          colorDanger: '#ff9d94',
          colorNeutral: '#ecf0f2',
          fontFamily: "'Familjen Grotesk', system-ui, sans-serif",
          borderRadius: '12px',
        },
        elements: {
          rootBox: 'clerk-root-box',
          cardBox: 'clerk-card-box',
        },
      },
    });
    clerkSignInMounted = true;
  } catch {
    clerkStatus.textContent =
      'Clerk kunde inte visa inloggningen. Försök igen.';
    clerkStatus.hidden = false;
    clerkSignInTarget.hidden = true;
    clerkRetry.hidden = false;
  }
}

function observeClerkSession() {
  if (clerkListener || !clerkClient?.addListener) return;
  clerkListener = clerkClient.addListener(
    ({ session }) => {
      if (!clerkHandshakeReady || clerkSessionExchangeSuppressed) return;
      if (session === null && csrfToken) {
        void endSession();
        return;
      }
      if (!session || csrfToken || clerkExchangeInProgress) return;
      void exchangeClerkSession(true);
    },
    { skipInitialEmit: true },
  );
}

async function exchangeClerkSession(automatic) {
  if (
    clerkExchangeInProgress ||
    clerkSessionExchangeSuppressed ||
    !clerkClient?.session
  ) {
    return;
  }
  clerkExchangeInProgress = true;
  try {
    const sessionToken = await clerkClient.session.getToken();
    if (!sessionToken)
      throw new Error('Clerk gav ingen giltig session. Logga in igen.');
    await startSession(sessionToken, automatic);
  } catch (error) {
    setLoginError(
      error instanceof Error
        ? error.message
        : 'Clerk-sessionen kunde inte skickas till Lugn. Försök igen.',
    );
    clerkStatus.hidden = true;
    clerkSignInTarget.hidden = true;
    clerkRetry.hidden = false;
    setLiveStatus('Inte ansluten', 'bad');
  } finally {
    clerkExchangeInProgress = false;
  }
}

async function renewClerkSession() {
  if (
    sessionRenewInProgress ||
    authProvider !== 'clerk' ||
    !csrfToken ||
    !clerkClient?.session
  ) {
    return;
  }
  sessionRenewInProgress = true;
  let finishRenewal;
  sessionRenewDone = new Promise((resolve) => {
    finishRenewal = resolve;
  });
  const previousExpiry = sessionExpiresAt;
  try {
    const sessionToken = await clerkClient.session.getToken({
      skipCache: true,
    });
    if (!sessionToken)
      throw new ClerkAuthorizationError('Clerk-sessionen har gått ut.');

    const response = await fetch(`${API_ROOT}/session`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionToken }),
    });
    if (response.status === 401 || response.status === 403)
      throw new ClerkAuthorizationError('Clerk-sessionen kan inte verifieras.');
    if (!response.ok) throw new Error('Lugn-sessionen kunde inte förnyas.');

    const result = await response.json();
    const expiresAt = parseSessionExpiry(result?.expiresAt);
    if (typeof result?.csrfToken !== 'string' || expiresAt === null)
      throw new Error('Lugn returnerade en ogiltig förnyad session.');

    csrfToken = result.csrfToken;
    scheduleSessionRenewal(expiresAt);
    try {
      await fetchOverview();
    } catch (error) {
      if (error instanceof SessionExpiredError)
        throw new ClerkAuthorizationError(
          'Den förnyade sessionen kunde inte verifieras.',
        );
      throw error;
    }
    render();
    startLiveUpdates();
    if (
      actionMessage ===
      'Sessionen förnyas automatiskt. Återförsök väntar på anslutningen.'
    ) {
      setActionMessage('Sessionen är aktiv.');
    }
  } catch (error) {
    const authorizationFailed = error instanceof ClerkAuthorizationError;
    if (
      !authorizationFailed &&
      previousExpiry !== null &&
      Date.now() + 5000 < sessionExpiresAt
    ) {
      setActionMessage(
        'Sessionen förnyas automatiskt. Återförsök väntar på anslutningen.',
        'warn',
      );
      scheduleRenewalRetry();
      return;
    }

    const message = authorizationFailed
      ? 'Clerk-sessionen kan inte längre verifieras. Logga in igen.'
      : 'Lugn-sessionen hann gå ut innan den kunde förnyas. Logga in igen.';
    clearSessionRenewal();
    stopLiveUpdates();
    csrfToken = null;
    clerkSessionExchangeSuppressed = true;
    try {
      if (clerkClient?.session) await clerkClient.signOut();
      clerkSignOutPending = false;
      clerkSessionExchangeSuppressed = false;
      showLogin(message);
    } catch {
      clerkSignOutPending = true;
      showLogin(`${message} Logga också ut från Clerk för att fortsätta.`);
    }
  } finally {
    sessionRenewInProgress = false;
    finishRenewal();
    sessionRenewDone = null;
  }
}

async function restoreSessionOnStartup() {
  loginSubmit.disabled = true;
  tokenInput.disabled = true;
  loginSubmit.textContent = 'Kontrollerar session…';
  loginSubmit.setAttribute('aria-busy', 'true');
  setLiveStatus('Kontrollerar session', 'warn');
  try {
    const authConfig = await fetchAuthConfiguration();
    authConfigLoaded = true;
    authProvider = authConfig.provider;
    clerkPublishableKey = authConfig.publishableKey ?? null;
    tokenRequired = true;
    updateLoginPresentation();
    if (authProvider === 'clerk') {
      clerkStatus.textContent = 'Kontrollerar Lugn-sessionen…';
      clerkStatus.hidden = false;
      clerkSignInTarget.hidden = true;
    }

    const response = await fetch(`${API_ROOT}/session`, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error('Sessionsstatus kunde inte hämtas.');
    const session = await response.json();
    if (typeof session?.tokenRequired !== 'boolean')
      throw new Error('Sessionsstatus kunde inte tolkas.');
    if (session.provider && session.provider !== authProvider)
      throw new Error('Inloggningsläget ändrades. Ladda om sidan.');

    tokenRequired = session.tokenRequired;
    updateLoginPresentation();

    if (authProvider === 'clerk') {
      if (session.authenticated === true) {
        const expiresAt = parseSessionExpiry(session.expiresAt);
        if (
          typeof session.csrfToken !== 'string' ||
          session.csrfToken.length === 0 ||
          expiresAt === null
        ) {
          throw new Error('Servern returnerade en ogiltig Clerk-session.');
        }
        try {
          await openDashboard(session.csrfToken, expiresAt);
        } catch {
          showLogin('Sessionen kunde inte återupptas. Logga in igen.');
        }
        void initializeClerk(clerkPublishableKey)
          .then(() => {
            observeClerkSession();
            clerkHandshakeReady = true;
            if (csrfToken && sessionExpiresAt !== null)
              scheduleSessionRenewal(sessionExpiresAt);
            else if (!csrfToken && clerkClient.session)
              void exchangeClerkSession(true);
            else if (!csrfToken) showLogin();
          })
          .catch(() => {
            if (csrfToken) {
              setActionMessage(
                'Lugn-sessionen fungerar, men Clerk kunde inte ansluta. Kontrollera nätverket innan du loggar ut.',
                'warn',
              );
            } else {
              clerkStatus.textContent =
                'Clerk kunde inte starta. Kontrollera anslutningen och försök igen.';
              clerkStatus.hidden = false;
              clerkSignInTarget.hidden = true;
              clerkRetry.hidden = false;
            }
          });
        return;
      }

      await initializeClerk(clerkPublishableKey);
      observeClerkSession();
      clerkHandshakeReady = true;
      if (clerkClient.session) {
        await exchangeClerkSession(true);
      } else {
        showLogin();
      }
      return;
    }

    if (
      session.authenticated === true &&
      typeof session.csrfToken === 'string' &&
      session.csrfToken.length > 0
    ) {
      try {
        await openDashboard(
          session.csrfToken,
          parseSessionExpiry(session.expiresAt),
        );
        return;
      } catch {
        showLogin('Sessionen kunde inte återupptas. Logga in igen.');
      }
    }

    if (!tokenRequired) {
      await startSession('', true);
      return;
    }
    tokenInput.disabled = false;
    loginSubmit.disabled = false;
    loginSubmit.textContent = 'Anslut';
    setLiveStatus('Inloggning krävs');
  } catch (error) {
    if (!authConfigLoaded) {
      loginInitialStatus.textContent =
        'Inloggningen kunde inte kontrolleras. Ladda om sidan och försök igen.';
      loginInitialStatus.hidden = false;
      loginForm.hidden = true;
      clerkLogin.hidden = true;
      setLoginError(
        error instanceof Error
          ? error.message
          : 'Inloggningsinställningar kunde inte hämtas.',
      );
      setLiveStatus('Kan inte kontrollera inloggning', 'bad');
      return;
    }
    updateLoginPresentation();
    if (authProvider === 'clerk') {
      clerkStatus.textContent =
        'Clerk kunde inte starta. Kontrollera anslutningen och försök igen.';
      clerkStatus.hidden = false;
      clerkSignInTarget.hidden = true;
      clerkRetry.hidden = false;
    }
    tokenRequired = true;
    updateLoginPresentation();
    tokenInput.disabled = authProvider === 'clerk';
    loginSubmit.disabled = authProvider === 'clerk';
    loginSubmit.textContent = 'Anslut';
    setLoginError(
      error instanceof Error
        ? error.message
        : 'Sessionsstatus kunde inte hämtas. Kontrollera SSH-tunneln och försök igen.',
    );
    setLiveStatus('Kan inte kontrollera session', 'bad');
  } finally {
    loginSubmit.removeAttribute('aria-busy');
  }
}

async function openDashboard(sessionCsrfToken, expiresAt = null) {
  csrfToken = sessionCsrfToken;
  scheduleSessionRenewal(expiresAt);
  try {
    await fetchOverview();
  } catch (error) {
    csrfToken = null;
    clearSessionRenewal();
    throw error;
  }
  showDashboard();
  render();
  startLiveUpdates();
  setActionMessage('Ansluten till Lugn.');
}

async function endSession() {
  if (
    volumeSettingsDirty() &&
    !window.confirm(
      'Du har osparade musikinställningar. Logga ut och kasta ändringarna?',
    )
  )
    return;
  volumeSettingsDraft = null;
  volumeSettingsOriginal = null;
  logoutButton.disabled = true;
  setActionMessage('Loggar ut…');
  try {
    if (sessionRenewDone) await sessionRenewDone;
    const headers = {};
    if (csrfToken) headers['X-Lugn-CSRF'] = csrfToken;
    const response = await fetch(`${API_ROOT}/session`, {
      method: 'DELETE',
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
    });
    if (!response.ok && response.status !== 401)
      throw new Error('Lugn-sessionen kunde inte avslutas. Försök igen.');
    csrfToken = null;
    clearSessionRenewal();

    if (authProvider === 'clerk') {
      clerkSessionExchangeSuppressed = true;
      try {
        await signOutOfClerk();
      } catch {
        clerkSignOutPending = true;
        showLogin(
          'Lugn-sessionen avslutades, men Clerk kunde inte loggas ut. Försök igen.',
        );
        return;
      }
    }

    showLogin('Du har loggat ut.');
  } catch (error) {
    logoutButton.disabled = false;
    setActionMessage(
      error instanceof Error
        ? error.message
        : 'Utloggningen misslyckades. Försök igen.',
      'bad',
    );
  }
}

async function signOutOfClerk() {
  const clerk = await initializeClerk(clerkPublishableKey);
  if (clerk.session) await clerk.signOut();
  clerkSignOutPending = false;
  clerkAccountRejected = false;
  clerkSessionExchangeSuppressed = false;
}

async function switchClerkAccount() {
  clerkRetry.disabled = true;
  clerkRetry.setAttribute('aria-busy', 'true');
  clerkRetry.textContent = 'Byter konto…';
  try {
    clerkSessionExchangeSuppressed = true;
    await signOutOfClerk();
    showLogin('Logga in med ett Clerk-konto som har åtkomst till Lugn.');
  } catch {
    clerkSignOutPending = true;
    setLoginError(
      'Clerk kunde inte logga ut. Kontrollera anslutningen och försök igen.',
    );
    clerkStatus.textContent = 'Utloggningen från Clerk väntar.';
    clerkStatus.hidden = false;
    clerkSignInTarget.hidden = true;
    clerkRetry.hidden = false;
  } finally {
    clerkRetry.disabled = false;
    clerkRetry.removeAttribute('aria-busy');
    if (clerkRetry.textContent === 'Byter konto…')
      clerkRetry.textContent = 'Byt Clerk-konto';
  }
}

async function retryClerkSignOut() {
  if (!clerkSignOutPending) return;
  clerkRetry.disabled = true;
  clerkRetry.setAttribute('aria-busy', 'true');
  clerkRetry.textContent = 'Loggar ut…';
  setLoginError('');
  clerkStatus.textContent = 'Loggar ut från Clerk…';
  clerkStatus.hidden = false;
  try {
    await signOutOfClerk();
    showLogin('Du har loggat ut.');
  } catch {
    setLoginError(
      'Lugn-sessionen är avslutad, men Clerk kunde inte loggas ut. Kontrollera anslutningen och försök igen.',
    );
    clerkStatus.textContent = 'Utloggningen från Clerk väntar.';
    clerkStatus.hidden = false;
    clerkSignInTarget.hidden = true;
    clerkRetry.hidden = false;
  } finally {
    clerkRetry.disabled = false;
    clerkRetry.removeAttribute('aria-busy');
    clerkRetry.textContent = 'Försök igen';
  }
}

// HTTP reads and SSE frames share the server's per-instance delivery sequence.
function acceptOverview(next) {
  if (
    !next?.state?.presence ||
    !next?.state?.lighting?.devices ||
    !Number.isInteger(next.state.revision) ||
    next.state.revision < 0
  )
    throw new Error('Servern returnerade ett ogiltigt rumsstatus.');
  if (
    typeof next.instanceId === 'string' &&
    next.instanceId !== overviewInstanceId
  ) {
    if (retiredOverviewInstances.has(next.instanceId)) return false;
    if (overviewInstanceId) retiredOverviewInstances.add(overviewInstanceId);
    if (retiredOverviewInstances.size > 16)
      retiredOverviewInstances.delete(
        retiredOverviewInstances.values().next().value,
      );
    overviewInstanceId = next.instanceId;
    overviewInstanceGeneration += 1;
    overview = null;
    overviewDeliveryRevision = -1;
  }
  if (next.state.revision < (overview?.state?.revision ?? -1)) return false;
  if (
    Number.isInteger(next.deliveryRevision) &&
    next.deliveryRevision < overviewDeliveryRevision
  )
    return false;
  overviewDeliveryRevision = Number.isInteger(next.deliveryRevision)
    ? next.deliveryRevision
    : overviewDeliveryRevision;
  overview = next;
  overviewSnapshots += 1;
  overviewStale = false;
  overviewReceivedAt = Date.now();
  lastOverviewAt = Date.now();
  return true;
}

// The stream leaves out snapshots that only move counters and clocks; its
// heartbeat brings those forward. Returns whether it was accepted; the caller
// then renders, so texts that count time keep moving in a quiet room.
function acceptHeartbeat(beat) {
  if (
    !overview ||
    beat?.instanceId !== overviewInstanceId ||
    !Number.isInteger(beat.deliveryRevision) ||
    beat.deliveryRevision < overviewDeliveryRevision ||
    !Number.isInteger(beat.state?.revision) ||
    beat.state.revision < overview.state.revision
  )
    return false;
  overviewDeliveryRevision = beat.deliveryRevision;
  overview.state.revision = beat.state.revision;
  if (Number.isFinite(beat.state.updatedAt))
    overview.state.updatedAt = beat.state.updatedAt;
  if (Number.isFinite(beat.generatedAt))
    overview.generatedAt = beat.generatedAt;
  overviewStale = false;
  overviewReceivedAt = Date.now();
  lastOverviewAt = Date.now();
  return true;
}

async function fetchOverview() {
  const readGeneration = overviewInstanceGeneration;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`${API_ROOT}/overview`, {
      signal: controller.signal,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (response.status === 401 || response.status === 403)
      throw new SessionExpiredError('Sessionen har gått ut.');
    if (!response.ok) throw new Error('Rumsstatus kunde inte hämtas.');
    const result = await response.json();
    // A response from an earlier connection cannot introduce another instance.
    if (
      readGeneration !== overviewInstanceGeneration &&
      result?.instanceId !== overviewInstanceId
    )
      return overview;
    acceptOverview(result);
    return overview;
  } finally {
    window.clearTimeout(timeout);
  }
}

function startLiveUpdates() {
  stopLiveUpdates();
  setLiveStatus('Ansluter till liveuppdateringar', 'warn');
  eventSource = new EventSource(`${API_ROOT}/events`, {
    withCredentials: true,
  });
  eventSource.onopen = () => setLiveStatus('Liveuppdatering ansluten', 'good');
  eventSource.onmessage = (event) => {
    try {
      const next = JSON.parse(event.data);
      if (acceptOverview(next)) {
        lastStreamAt = Date.now();
        render();
      }
    } catch {
      setLiveStatus('Ogiltig liveuppdatering', 'warn');
    }
  };
  eventSource.addEventListener('heartbeat', (event) => {
    try {
      if (acceptHeartbeat(JSON.parse(event.data))) {
        lastStreamAt = Date.now();
        render();
      }
    } catch {
      setLiveStatus('Ogiltig liveuppdatering', 'warn');
    }
  });
  eventSource.onerror = () => {
    if (eventSource?.readyState === EventSource.CLOSED) {
      setLiveStatus('Liveuppdatering stängd', 'bad');
    } else {
      setLiveStatus('Liveuppdatering återansluter', 'warn');
    }
  };
  pollTimer = window.setInterval(() => {
    if (lastOverviewAt && Date.now() - lastOverviewAt > 30000) {
      overviewStale = true;
      if (overview) render();
    }
    // An open stream that delivered a snapshot or heartbeat within 20 s needs
    // no read of its own; one that stalls while open is read on the next tick.
    if (
      eventSource?.readyState === EventSource.OPEN &&
      lastStreamAt &&
      Date.now() - lastStreamAt < 20000
    )
      return;
    void refreshOverview();
  }, 15000);
}

function stopLiveUpdates() {
  if (eventSource) eventSource.close();
  eventSource = null;
  if (pollTimer !== null) window.clearInterval(pollTimer);
  pollTimer = null;
}

async function refreshOverview() {
  try {
    await fetchOverview();
    render();
  } catch (error) {
    if (error instanceof SessionExpiredError) {
      if (authProvider === 'clerk' && clerkClient?.session) {
        if (!sessionRenewInProgress) void renewClerkSession();
        return;
      }
      showLogin('Sessionen har gått ut. Logga in igen.');
      return;
    }
    setLiveStatus('Kan inte hämta status', 'bad');
    if (
      !lastOverviewAt ||
      Date.now() - lastOverviewAt > 30000 ||
      !eventSource ||
      eventSource.readyState !== EventSource.OPEN
    ) {
      overviewStale = true;
      if (overview) render();
    }
  }
}

async function invokeCapability(capability, input, actionKey) {
  if (!csrfToken || pendingActions.has(actionKey)) return;
  const isMusic = capability.startsWith('music.');
  pendingActions.add(actionKey);
  setActionMessage(isMusic ? 'Skickar musikbegäran…' : 'Skickar begäran…');
  render();
  const snapshotsBefore = overviewSnapshots;

  try {
    const response = await fetch(
      `${API_ROOT}/capabilities/${encodeURIComponent(capability)}`,
      {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'content-type': 'application/json',
          'X-Lugn-CSRF': csrfToken,
        },
        body: JSON.stringify({ input }),
      },
    );
    if (response.status === 401 || response.status === 403)
      throw new SessionExpiredError('Sessionen har gått ut.');
    if (!response.ok) {
      if (response.status === 400 || response.status === 404) {
        const failure = await response.json().catch(() => ({}));
        const musicErrors = {
          music_state_unavailable:
            'Spelaren måste rapportera en färsk volym innan en mjuk ändring kan börja.',
          music_fade_duration_too_short:
            'Välj en längre ändring för det här volymsteget.',
          source_not_allowed: 'Den valda källan är inte tillåten för spelaren.',
          target_not_configured: 'Spelaren är inte konfigurerad.',
        };
        throw new Error(
          isMusic
            ? (musicErrors[failure.error] ??
                'Begäran kunde inte användas. Kontrollera spelaren och dess tillåtna källor.')
            : 'Begäran kunde inte användas. Kontrollera vald scen eller lampa.',
        );
      }
      throw new Error('Begäran kunde inte skickas. Försök igen.');
    }
    setActionMessage(
      isMusic
        ? 'Musikbegäran skickad. Spelarens rapporterade läge visar om ändringen har nått fram.'
        : overview?.state?.presence?.state === 'confirmed_empty'
          ? 'Önskat läge sparat. Lamporna hålls släckta tills rummet blir upptaget.'
          : 'Begäran skickad. Lampornas rapporterade läge visar om ändringen har nått fram.',
    );
    // An open stream brings the change, usually before this response. Without
    // one the overview is read at once; if the stream has brought nothing
    // since the request two seconds after the response, it is read then.
    // Neither read holds the buttons.
    if (!eventSource || eventSource.readyState !== EventSource.OPEN)
      void refreshOverview();
    else if (overviewSnapshots === snapshotsBefore)
      window.setTimeout(() => {
        // Logged out meanwhile: no read.
        if (eventSource && overviewSnapshots === snapshotsBefore)
          void refreshOverview();
      }, 2000);
  } catch (error) {
    if (error instanceof SessionExpiredError) {
      if (authProvider === 'clerk' && clerkClient?.session) {
        if (!sessionRenewInProgress) void renewClerkSession();
        setActionMessage(
          'Sessionen förnyas. Försök skicka ändringen igen när den är klar.',
          'warn',
        );
        return;
      }
      showLogin('Sessionen har gått ut. Logga in igen.');
      return;
    }
    setActionMessage(
      error instanceof Error
        ? error.message
        : 'Begäran kunde inte skickas. Försök igen.',
      'bad',
    );
  } finally {
    pendingActions.delete(actionKey);
    if (overview) render();
  }
}

// The sensor has reported the room empty and Lugn is deliberately waiting
// before it acts. The countdown runs on the server's clock as of this overview
// plus the time since it arrived, so a phone with a wrong clock stays right.
function exitPendingStatus() {
  // Held whenever it is set, also after an unknown report: the engine clears it
  // on every presence report, so it never outlives the wait.
  const pending = overview?.state?.presence?.exitPending;
  if (!pending) return null;
  const serverNow =
    (overview.generatedAt ?? Date.now()) + (Date.now() - overviewReceivedAt);
  return {
    remainingMs: Math.max(0, pending.until - serverNow),
    totalMs: Math.max(1, pending.until - pending.startedAt),
  };
}

function exitCountdownText(status) {
  const seconds = Math.ceil(status.remainingMs / 1000);
  return seconds > 0 ? `om ${seconds} s` : 'nu';
}

// Read-only handle for presence.js, which owns the Närvaro page.
window.lugnPanel = {
  csrfToken: () => csrfToken,
  overview: () => overview,
  refresh: () => refreshOverview(),
  exitPending: exitPendingStatus,
};

function render() {
  if (!overview) return;
  const focusedKey = document.activeElement?.dataset?.focusKey;
  const focusedValue =
    document.activeElement instanceof HTMLInputElement &&
    document.activeElement.type === 'range'
      ? document.activeElement.value
      : null;
  showDashboard();
  renderRoomStatus(overview);
  renderScenes(overview);
  const music = overview.state?.music ?? {};
  renderMusic(music.devices ?? {}, music.commands ?? [], music.fades ?? {});
  renderMusicSettings();
  renderLugn2();
  renderCameraWeb();
  renderComputers(overview.state?.computer?.devices ?? {}, overviewStale);
  const devices = overview.state?.lighting?.devices ?? {};
  const presenceState = overview.state?.presence?.state ?? 'unknown';
  renderLights(devices, presenceState);
  renderMappingSummary(devices, presenceState);
  renderHeroLight(devices);
  renderHeroStatus(overview);
  renderSettingsIndex(overview);
  renderUpdatedAt(overview.state?.updatedAt);
  document.dispatchEvent(new CustomEvent('lugn:render'));
  actionStatus.textContent = actionMessage;
  actionStatus.dataset.tone = actionTone;
  restoreFocus(focusedKey, focusedValue);
}

function restoreFocus(focusedKey, focusedValue) {
  if (!focusedKey) return;
  // Bolt optimization: Use querySelector instead of converting NodeList to an array
  const element = document.querySelector(
    `[data-focus-key="${CSS.escape(focusedKey)}"]`,
  );
  if (!element) return;
  element.focus({ preventScroll: true });
  if (
    focusedValue !== null &&
    element instanceof HTMLInputElement &&
    element.type === 'range' &&
    !element.disabled
  ) {
    element.value = focusedValue;
    element.setAttribute('aria-valuetext', `${focusedValue} procent`);
    const output = element
      .closest('.brightness-control, .music-volume-control')
      ?.querySelector('.brightness-value, .music-volume-preview');
    if (output) output.textContent = `Nytt reglagevärde ${focusedValue}%`;
  }
}

function renderRoomStatus(data) {
  const presence = data.state.presence ?? {};
  const exiting = exitPendingStatus();
  const tone = exiting ? 'warn' : presenceTone(presence.state);
  roomPresence.dataset.tone = tone;
  const presenceLabels = {
    occupied: 'Någon i rummet',
    confirmed_empty: 'Rummet är tomt',
    unknown: 'Närvaro okänd',
  };
  presenceTitle.textContent = `${overviewStale ? 'Senast rapporterat: ' : ''}${exiting ? 'Rummet verkar tomt' : (presenceLabels[presence.state] ?? 'Närvaro okänd')}`;
  if (exiting) {
    presenceDetail.textContent = `Lamporna släcks ${exitCountdownText(exiting)}. Kommer någon tillbaka avbryts det.`;
  } else if (
    presence.state === 'occupied' &&
    Number.isInteger(presence.personCount)
  ) {
    const count = presence.personCount;
    presenceDetail.textContent = `${count} ${count === 1 ? 'person' : 'personer'} registrerade`;
  } else if (presence.state === 'confirmed_empty') {
    presenceDetail.textContent =
      'Rummet är tomt. Lamporna hålls släckta; vald scen återupptas vid nästa besök.';
  } else {
    presenceDetail.textContent = 'Lugn inväntar en säker närvarosignal';
  }

  const health = data.health ?? {};
  const healthLabels = {
    ok: ['Systemet igång', 'good'],
    degraded: ['Begränsad drift', 'warn'],
  };
  const [label, healthTone] = healthLabels[health.status] ?? [
    'Okänd status',
    'neutral',
  ];
  healthTitle.textContent = label;
  healthChip.textContent =
    health.status === 'ok'
      ? 'Normal'
      : health.status === 'degraded'
        ? 'Degraderad'
        : 'Okänd';
  healthChip.dataset.tone = healthTone;
  integrationList.replaceChildren();
  const integrations = Object.entries(health.integrations ?? {}).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  if (integrations.length === 0) {
    const item = node('li', 'integration-item');
    item.append(node('span', 'integration-name', 'Integrationer'));
    item.append(node('span', 'integration-value', 'Ingen status'));
    integrationList.append(item);
  }
  for (const [name, status] of integrations) {
    const [statusLabel, statusTone] = integrationStatus(status);
    const item = node('li', 'integration-item');
    item.append(node('span', 'integration-name', integrationLabel(name)));
    const value = node('span', 'integration-value', statusLabel);
    value.dataset.tone = statusTone;
    item.append(value);
    integrationList.append(item);
  }

  systemAlert.hidden = health.status === 'ok';
  systemAlert.textContent =
    health.status === 'degraded'
      ? 'En eller flera anslutningar är begränsade. Se status per integration innan du felsöker en lampa.'
      : health.status === 'ok'
        ? ''
        : 'Systemstatus är okänd. Lampornas rapporterade värden kan vara inaktuella.';
}

function renderScenes(data) {
  const scenes = Array.isArray(data.scenes) ? data.scenes : [];
  const currentScene = data.state.lighting.currentScene;
  const currentSceneInfo = scenes.find((scene) => scene.id === currentScene);
  heroScene.textContent = currentSceneInfo
    ? currentSceneInfo.name
    : 'Ingen scen vald';
  sceneSummary.textContent = currentSceneInfo
    ? `Vald scen: ${currentSceneInfo.name}`
    : currentScene
      ? 'En scen är vald men finns inte i den aktuella scenlistan.'
      : 'Ingen aktiv scen';
  reapplyButton.hidden = !currentScene;
  reapplyButton.disabled = pendingActions.has('scene') || presetBusy;
  saveActivatePresetButton.disabled = pendingActions.has('scene') || presetBusy;
  reapplyButton.dataset.focusKey = 'reapply-scene';
  const editable = data.presetsEnabled === true;
  createPresetButton.hidden = !editable;
  createPresetButton.disabled = presetBusy || !!presetConfirmationAction;

  sceneList.replaceChildren();
  if (scenes.length === 0) {
    sceneList.append(
      node('p', 'empty-note', 'Inga ljusscener är konfigurerade.'),
    );
    return;
  }
  for (const scene of scenes) {
    const item = node('div', 'scene-item');
    item.dataset.editing = String(presetDraft?.id === scene.id);
    const selected = scene.id === currentScene;
    const button = node('button', 'scene-button');
    button.type = 'button';
    button.disabled = pendingActions.has('scene') || presetBusy;
    button.setAttribute('aria-pressed', String(selected));
    button.dataset.focusKey = `scene:${scene.id}`;
    const icon = sceneIcon(scene.id);
    if (icon) button.append(icon);
    const name = node('span', 'scene-name', scene.name);
    button.append(name);
    if (selected) button.append(node('span', 'scene-selected', 'Vald'));
    button.addEventListener('click', () => {
      void invokeCapability(
        'lighting.activateScene',
        { sceneId: scene.id },
        'scene',
      );
    });
    item.append(button);
    if (editable && scene.canEdit) {
      const edit = node('button', 'scene-edit', 'Redigera');
      edit.type = 'button';
      edit.disabled = presetBusy;
      edit.setAttribute('aria-label', `Redigera ${scene.name}`);
      edit.dataset.focusKey = `edit-scene:${scene.id}`;
      edit.addEventListener('click', () => {
        if (presetDraft && presetIsDirty()) {
          setPresetStatus(
            'Spara eller stäng dina ändringar innan du väljer ett annat preset.',
            'warn',
          );
          presetName.focus();
          return;
        }
        openPresetEditor(scene);
      });
      item.append(edit);
    }
    sceneList.append(item);
  }
}

function sceneSnapshot(scene) {
  return {
    id: scene.id,
    name: scene.name,
    lighting: structuredClone(scene.lighting),
    ...(scene.govee === undefined
      ? {}
      : { govee: structuredClone(scene.govee) }),
  };
}

function presetIsDirty() {
  return (
    presetDraft &&
    (!presetOriginal ||
      JSON.stringify(presetDraft) !== JSON.stringify(presetOriginal))
  );
}

function updatePresetDirtyState() {
  closePresetButton.textContent = presetIsDirty()
    ? 'Avbryt ändringar'
    : 'Stäng';
  closePresetButton.title = presetIsDirty()
    ? 'Avbryt ändringar (Esc)'
    : 'Stäng (Esc)';
}

function setPresetStatus(message, tone = 'neutral') {
  presetStatus.textContent = message;
  presetStatus.dataset.tone = tone;
}

function hidePresetConfirmation() {
  presetConfirm.hidden = true;
  presetConfirmationAction = null;
  presetFields.disabled = presetBusy;
  closePresetButton.disabled = presetBusy;
  createPresetButton.disabled = presetBusy;
}

function confirmPresetAction(action, message, label) {
  if (presetBusy) return;
  presetConfirmationAction = action;
  presetConfirmMessage.textContent = message;
  presetConfirmYes.textContent = label;
  presetConfirm.hidden = false;
  presetFields.disabled = true;
  closePresetButton.disabled = true;
  createPresetButton.disabled = true;
  presetConfirmNo.focus();
}

function requestClosePreset() {
  if (presetBusy) return;
  if (presetIsDirty()) {
    confirmPresetAction(
      'discard',
      'Stäng utan att spara dina ändringar?',
      'Kasta ändringar',
    );
  } else closePresetEditor();
}

function closePresetEditor(restore = true) {
  presetEditor.hidden = true;
  presetDraft = null;
  presetOriginal = null;
  hidePresetConfirmation();
  if (overview) renderScenes(overview);
  if (restore) restoreFocus(presetReturnFocus, null);
}

function openPresetEditor(scene) {
  if (presetBusy || presetConfirmationAction) return;
  if (presetDraft && presetIsDirty()) {
    setPresetStatus(
      'Spara eller stäng dina ändringar innan du skapar ett nytt preset.',
      'warn',
    );
    presetName.focus();
    return;
  }
  presetReturnFocus = scene ? `edit-scene:${scene.id}` : 'create-preset';
  createPresetButton.dataset.focusKey = 'create-preset';
  presetOriginal = scene ? sceneSnapshot(scene) : null;
  const source = (overview.scenes ?? []).find(
    (candidate) => candidate.id === overview.state.lighting.currentScene,
  );
  const lighting =
    scene?.lighting ??
    source?.lighting ??
    Object.fromEntries(
      Object.entries(overview.state.lighting.devices).map(
        ([target, device]) => [
          target,
          { power: true, brightness: 50, ...device.baselineDesired },
        ],
      ),
    );
  presetDraft = scene
    ? sceneSnapshot(scene)
    : {
        name: '',
        lighting: structuredClone(lighting),
        ...(source?.govee === undefined
          ? {}
          : { govee: structuredClone(source.govee) }),
      };
  presetName.value = presetDraft.name;
  document.getElementById('preset-editor-title').textContent = scene
    ? `Redigera ${scene.name}`
    : 'Nytt preset';
  deletePresetButton.hidden = !scene?.canDelete;
  deletePresetButton.title = scene?.protectionReason ?? '';
  hidePresetConfirmation();
  presetEditor.hidden = false;
  presetLightList.replaceChildren();
  for (const target of Object.keys(overview.state.lighting.devices).sort(
    (a, b) => a.localeCompare(b),
  )) {
    presetLightList.append(renderPresetLight(target));
  }
  setPresetStatus(
    !scene && source
      ? `Utgår från ${source.name}. Ge presetet ett eget namn.`
      : 'Ändringar sparas först när du väljer Spara.',
  );
  updatePresetDirtyState();
  renderScenes(overview);
  presetName.focus({ preventScroll: true });
  presetEditor.scrollIntoView({ block: 'nearest', behavior: 'instant' });
}

function setPresetGovee(target, intent) {
  if (
    intent &&
    (intent.effect !== undefined ||
      intent.rotation !== undefined ||
      intent.zones !== undefined)
  ) {
    presetDraft.govee ??= {};
    presetDraft.govee[target] = intent;
  } else if (presetDraft.govee) {
    delete presetDraft.govee[target];
    if (!Object.keys(presetDraft.govee).length) delete presetDraft.govee;
  }
}

function renderPresetLight(target) {
  const row = node('div', 'preset-light');
  const includeLabel = node('label', 'preset-light-identity');
  const include = document.createElement('input');
  include.type = 'checkbox';
  include.checked = Object.hasOwn(presetDraft.lighting, target);
  include.setAttribute(
    'aria-label',
    `Ta med ${displayTarget(target)} i presetet`,
  );
  includeLabel.append(include, node('span', '', displayTarget(target)));
  const control = node('div', 'preset-brightness');
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.id = `preset-brightness-${target.replace(/[^a-zA-Z0-9_.-]/g, '-')}`;
  slider.min = '0';
  slider.max = '100';
  slider.step = '1';
  slider.setAttribute(
    'aria-label',
    `Ljusstyrka för ${displayTarget(target)} i presetet`,
  );
  const number = document.createElement('input');
  number.type = 'number';
  number.required = true;
  number.min = '0';
  number.max = '100';
  number.step = '1';
  number.inputMode = 'numeric';
  number.setAttribute(
    'aria-label',
    `Ljusstyrka i procent för ${displayTarget(target)}`,
  );
  const numberWrap = node('div', 'preset-number');
  numberWrap.append(number, node('span', '', '%'));
  const status = node('output', 'preset-light-state');
  status.htmlFor = slider.id;
  const detail = node('div', 'preset-light-detail');
  const capability = overview.goveeCapabilities?.[target];
  let retained = structuredClone(
    presetDraft.lighting[target] ?? { power: false, brightness: 0 },
  );
  let retainedGovee = structuredClone(presetDraft.govee?.[target]);
  let retainedRotation = structuredClone(retainedGovee?.rotation);
  let retainedWhite =
    retained.colorTemperature ?? capability?.colorTemperature?.min ?? 2700;
  let retainedRgb = retained.rgb ?? [255, 160, 80];
  let retainedEffect = retainedGovee?.effect ?? capability?.effects?.[0];
  const field = (labelText, element) => {
    const label = node('label', 'preset-light-field');
    label.append(node('span', '', labelText), element);
    detail.append(label);
    return label;
  };
  const select = (entries) => {
    const element = document.createElement('select');
    for (const [value, text] of entries) {
      const option = node('option', '', text);
      option.value = value;
      element.append(option);
    }
    return element;
  };
  const mode = select([
    ['white', 'Vitt ljus'],
    ...(capability || retained.rgb ? [['rgb', 'Fast färg']] : []),
    ...(capability?.effects?.length || retainedEffect
      ? [['effect', 'Appanimation']]
      : []),
    ...(capability?.effects?.length || retainedRotation
      ? [['rotation', 'Animationsloop']]
      : []),
  ]);
  mode.value = retainedRotation
    ? 'rotation'
    : retainedGovee?.effect
      ? 'effect'
      : retained.rgb
        ? 'rgb'
        : 'white';
  field('Ljustyp', mode);
  const white = document.createElement('input');
  white.type = 'number';
  white.min = String(
    capability?.colorTemperature?.min ?? Math.min(2700, retainedWhite),
  );
  white.max = String(
    capability?.colorTemperature?.max ?? Math.max(6500, retainedWhite),
  );
  white.step = '1';
  white.required = true;
  white.inputMode = 'numeric';
  white.value = String(retainedWhite);
  const whiteLabel = field('Färgtemperatur (K)', white);
  const rgb = document.createElement('input');
  rgb.type = 'color';
  rgb.value = `#${retainedRgb.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
  const rgbLabel = field('Färg', rgb);
  const effects = [...(capability?.effects ?? [])];
  if (retainedEffect && !effects.includes(retainedEffect))
    effects.push(retainedEffect);
  const effect = select(effects.map((name) => [name, name]));
  effect.value = retainedEffect ?? '';
  const effectLabel = field('Appanimation', effect);
  const rotationCatalog = [...(capability?.effects ?? [])];
  const orderedRotationEffects = [
    ...(retainedRotation?.effects ?? []),
    ...rotationCatalog,
  ].filter((name, index, names) => names.indexOf(name) === index);
  const rotationEffects = select(
    orderedRotationEffects.map((name) => [name, name]),
  );
  rotationEffects.multiple = true;
  rotationEffects.size = 7;
  rotationEffects.setAttribute(
    'aria-label',
    `Välj 2 till 16 animationer för ${displayTarget(target)}`,
  );
  const selectedRotationEffects = new Set(retainedRotation?.effects ?? []);
  for (const option of rotationEffects.options)
    option.selected = selectedRotationEffects.has(option.value);
  const rotationLabel = field('Animationer i loopen (2–16)', rotationEffects);
  const rotationInterval = document.createElement('input');
  rotationInterval.type = 'number';
  rotationInterval.min = '15';
  rotationInterval.max = '3600';
  rotationInterval.step = '1';
  rotationInterval.required = true;
  rotationInterval.inputMode = 'numeric';
  rotationInterval.value = String(retainedRotation?.intervalSeconds ?? 60);
  const rotationIntervalLabel = field(
    'Byt animation efter (sekunder)',
    rotationInterval,
  );
  const rotationNote = node(
    'p',
    'preset-light-note',
    'Valda animationer spelas i visad ordning. Loopen fortsätter tills preset, färg eller ström ändras.',
  );
  rotationNote.setAttribute('aria-live', 'polite');
  const rotationStatus = node('output', 'preset-light-note');
  rotationStatus.setAttribute('aria-live', 'polite');
  detail.append(rotationNote, rotationStatus);
  const zones = select([
    ['default', 'Standard'],
    ['both', 'Huvudljus och ring'],
    ['main', 'Bara huvudljus'],
    ['ring', 'Bara ring'],
  ]);
  zones.value = !retainedGovee?.zones
    ? 'default'
    : retainedGovee.zones.main
      ? retainedGovee.zones.ring
        ? 'both'
        : 'main'
      : 'ring';
  const zonesLabel = field('Taklampans delar', zones);
  zonesLabel.hidden = !capability?.zones && !retainedGovee?.zones;
  const note = node(
    'p',
    'preset-light-note',
    'Animationen gäller hela lampan. Välj vilka delar som ska lysa.',
  );
  note.hidden = zonesLabel.hidden;
  detail.append(note);
  const sync = () => {
    const values = presetDraft.lighting[target];
    const brightness = values?.power === false ? 0 : (values?.brightness ?? 50);
    slider.value = String(brightness);
    number.value = String(brightness);
    slider.disabled = !include.checked;
    number.disabled = !include.checked;
    mode.disabled = !include.checked;
    white.disabled = !include.checked || mode.value !== 'white';
    rgb.disabled = !include.checked || mode.value !== 'rgb';
    effect.disabled = !include.checked || mode.value !== 'effect';
    rotationEffects.disabled =
      !include.checked ||
      mode.value !== 'rotation' ||
      rotationCatalog.length === 0;
    rotationInterval.disabled = !include.checked || mode.value !== 'rotation';
    zones.disabled = !include.checked || !capability?.zones;
    whiteLabel.hidden = mode.value !== 'white';
    rgbLabel.hidden = mode.value !== 'rgb';
    effectLabel.hidden = mode.value !== 'effect';
    rotationLabel.hidden = mode.value !== 'rotation';
    rotationIntervalLabel.hidden = mode.value !== 'rotation';
    rotationNote.hidden = mode.value !== 'rotation';
    rotationStatus.hidden = mode.value !== 'rotation';
    if (mode.value === 'rotation') {
      const selected = [...rotationEffects.selectedOptions].map(
        (option) => option.value,
      );
      const missing = selected.filter(
        (name) => !rotationCatalog.includes(name),
      );
      const unchangedRotation =
        JSON.stringify(retainedRotation) ===
        JSON.stringify(presetOriginal?.govee?.[target]?.rotation);
      const preservingWithoutCatalog =
        rotationCatalog.length === 0 && unchangedRotation;
      let rotationError = '';
      if (selected.length < 2 || selected.length > 16)
        rotationError = 'Välj mellan 2 och 16 animationer.';
      else if (missing.length && !preservingWithoutCatalog)
        rotationError = `Finns inte i den aktuella katalogen: ${missing.join(', ')}.`;
      else if (
        !rotationInterval.validity.valid ||
        !Number.isInteger(Number(rotationInterval.value))
      )
        rotationError = 'Ange ett helt intervall mellan 15 och 3600 sekunder.';
      rotationStatus.textContent = rotationError
        ? rotationError
        : preservingWithoutCatalog
          ? 'Katalogen saknas. Sparade animationer behålls i utkastet. Katalogen behöver vara tillgänglig när du sparar.'
          : '';
      rotationStatus.dataset.tone = rotationError
        ? 'bad'
        : preservingWithoutCatalog
          ? 'warn'
          : 'neutral';
      rotationEffects.setAttribute(
        'aria-invalid',
        String(Boolean(rotationError)),
      );
      rotationInterval.setAttribute(
        'aria-invalid',
        String(Boolean(rotationError)),
      );
    }
    slider.setAttribute(
      'aria-valuetext',
      include.checked ? `${brightness} procent` : 'Oförändrad',
    );
    status.textContent = !include.checked
      ? 'Oförändrad'
      : values.power === false
        ? 'Släckt'
        : values.brightness === undefined
          ? 'Nivå ej angiven'
          : 'På';
    row.dataset.included = String(include.checked);
  };
  const writeGovee = () => {
    const intent = {};
    if (mode.value === 'effect' && retainedEffect) {
      intent.effect = retainedEffect;
      // Saving an OFF draft may have completed its remembered white intent.
      // Re-entering an animation must select the animation's color mode again.
      const values = presetDraft.lighting[target];
      if (values?.power === true) {
        delete values.rgb;
        delete values.colorTemperature;
      }
      retainedRotation = undefined;
      for (const option of rotationEffects.options) option.selected = false;
    }
    if (mode.value === 'rotation' && retainedRotation) {
      intent.rotation = structuredClone(retainedRotation);
      const values = presetDraft.lighting[target];
      if (values?.power === true) {
        delete values.rgb;
        delete values.colorTemperature;
      }
    }
    if (zones.value !== 'default')
      intent.zones = {
        main: zones.value !== 'ring',
        ring: zones.value !== 'main',
      };
    retainedGovee = Object.keys(intent).length ? intent : undefined;
    setPresetGovee(
      target,
      presetDraft.lighting[target]?.power === true ? retainedGovee : undefined,
    );
  };
  const setBrightness = (value) => {
    if (!Number.isInteger(value) || value < 0 || value > 100) return;
    presetDraft.lighting[target] = {
      ...presetDraft.lighting[target],
      power: value > 0,
      brightness: value,
    };
    writeGovee();
    sync();
    updatePresetDirtyState();
  };
  const setMode = () => {
    if (!include.checked) return;
    const values = presetDraft.lighting[target];
    delete values.rgb;
    delete values.colorTemperature;
    if (mode.value === 'white') {
      values.colorTemperature = retainedWhite;
      retainedRotation = undefined;
      for (const option of rotationEffects.options) option.selected = false;
    }
    if (mode.value === 'rgb') {
      values.rgb = [...retainedRgb];
      retainedRotation = undefined;
      for (const option of rotationEffects.options) option.selected = false;
    }
    if (mode.value === 'effect') {
      values.power = true;
      values.brightness = Math.max(1, values.brightness ?? 50);
      retainedRotation = undefined;
      for (const option of rotationEffects.options) option.selected = false;
      if (capability?.zones && zones.value === 'default') zones.value = 'both';
    }
    if (mode.value === 'rotation') {
      values.power = true;
      values.brightness = Math.max(1, values.brightness ?? 50);
      retainedEffect = undefined;
      retainedRotation = {
        effects: [...rotationEffects.selectedOptions].map(
          (option) => option.value,
        ),
        intervalSeconds:
          Number(rotationInterval.value) ||
          retainedRotation?.intervalSeconds ||
          60,
      };
      if (capability?.zones && zones.value === 'default') zones.value = 'both';
    }
    writeGovee();
    sync();
    updatePresetDirtyState();
  };
  mode.addEventListener('change', setMode);
  white.addEventListener('input', () => {
    if (white.value !== '' && white.validity.valid) {
      retainedWhite = Number(white.value);
      setMode();
    }
  });
  rgb.addEventListener('input', () => {
    retainedRgb = [1, 3, 5].map((offset) =>
      Number.parseInt(rgb.value.slice(offset, offset + 2), 16),
    );
    setMode();
  });
  effect.addEventListener('change', () => {
    retainedEffect = effect.value;
    setMode();
  });
  const updateRotation = () => {
    retainedRotation = {
      effects: [...rotationEffects.selectedOptions].map(
        (option) => option.value,
      ),
      intervalSeconds: Number(rotationInterval.value),
    };
    if (include.checked) {
      const values = presetDraft.lighting[target];
      values.power = true;
      values.brightness = Math.max(1, values.brightness ?? 50);
    }
    writeGovee();
    sync();
    updatePresetDirtyState();
  };
  rotationEffects.addEventListener('change', updateRotation);
  rotationInterval.addEventListener('input', updateRotation);
  zones.addEventListener('change', () => {
    if (zones.value !== 'default') {
      const values = presetDraft.lighting[target];
      values.power = true;
      values.brightness = Math.max(1, values.brightness ?? 50);
    }
    writeGovee();
    sync();
    updatePresetDirtyState();
  });
  slider.addEventListener('input', () => setBrightness(Number(slider.value)));
  number.addEventListener('input', () => {
    if (number.value !== '' && number.validity.valid)
      setBrightness(Number(number.value));
  });
  number.addEventListener('change', () => {
    if (number.validity.valid && number.value !== '') sync();
  });
  include.addEventListener('change', () => {
    if (include.checked) {
      presetDraft.lighting[target] = retained;
      writeGovee();
    } else {
      retained = structuredClone(presetDraft.lighting[target]);
      retainedGovee = structuredClone(
        presetDraft.govee?.[target] ?? retainedGovee,
      );
      delete presetDraft.lighting[target];
      setPresetGovee(target, undefined);
    }
    sync();
    updatePresetDirtyState();
  });
  sync();
  control.append(slider, numberWrap, status);
  row.append(includeLabel, control, detail);
  return row;
}

function presetRotationValidationMessage() {
  for (const [target, intent] of Object.entries(presetDraft.govee ?? {})) {
    if (!intent.rotation) continue;
    const rotation = intent.rotation;
    if (
      !Array.isArray(rotation.effects) ||
      rotation.effects.length < 2 ||
      rotation.effects.length > 16 ||
      new Set(rotation.effects).size !== rotation.effects.length
    )
      return `Välj 2–16 olika animationer för ${displayTarget(target)}.`;
    if (
      !Number.isInteger(rotation.intervalSeconds) ||
      rotation.intervalSeconds < 15 ||
      rotation.intervalSeconds > 3600
    )
      return `Ange ett helt intervall mellan 15 och 3600 sekunder för ${displayTarget(target)}.`;
    const available = overview.goveeCapabilities?.[target]?.effects ?? [];
    const missing = rotation.effects.filter(
      (name) => !available.includes(name),
    );
    const unchanged =
      JSON.stringify(rotation) ===
      JSON.stringify(presetOriginal?.govee?.[target]?.rotation);
    if (missing.length && !(unchanged && available.length === 0))
      return `Någon animation för ${displayTarget(target)} saknas i aktuell Govee-katalog (${missing.join(', ')}). Välj om loopen.`;
  }
  return '';
}

function setPresetBusy(busy) {
  presetBusy = busy;
  presetFields.disabled = busy;
  closePresetButton.disabled = busy;
  presetConfirmYes.disabled = busy;
  presetConfirmNo.disabled = busy;
  savePresetButton.textContent = busy ? 'Sparar…' : 'Spara';
  presetForm.setAttribute('aria-busy', String(busy));
  if (overview) renderScenes(overview);
}

async function mutatePreset(path, method, body) {
  const response = await fetch(`${API_ROOT}/scenes${path}`, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', 'X-Lugn-CSRF': csrfToken },
    body: JSON.stringify(body),
  });
  if (response.status === 401 || response.status === 403)
    throw new SessionExpiredError();
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    const errors = {
      scene_changed:
        'Presetet har ändrats någon annanstans. Ditt utkast finns kvar. Stäng och öppna presetet igen för att hämta senaste versionen.',
      unknown_scene:
        'Presetet har raderats någon annanstans. Stäng redigeraren och skapa ett nytt preset.',
      scene_protected:
        'Det här presetet behövs av systemet och kan inte ändras eller raderas.',
      target_not_configured:
        'En lampa finns inte längre i konfigurationen. Stäng och öppna presetet igen för att hämta aktuella lampor.',
      govee_unsupported:
        'Animationen eller lampdelen är inte tillgänglig. Välj en aktuell animation eller vitt ljus och försök igen.',
      invalid_govee_scene:
        'Kontrollera animationen och lampdelarna. En animation behöver vara på och kan inte kombineras med en fast färg.',
      scene_limit_reached:
        'Presetlistan är full. Radera ett preset innan du skapar ett nytt.',
      scene_save_failed:
        'Presetet kunde inte lagras på servern. Dina ändringar finns kvar. Försök igen.',
    };
    throw new Error(
      errors[failure.error] ??
        'Ändringen kunde inte sparas. Ditt utkast finns kvar. Försök igen.',
    );
  }
  return response.json();
}

async function savePreset(activate) {
  if (!presetDraft || presetBusy || !csrfToken) return;
  if (activate && pendingActions.has('scene')) {
    setPresetStatus(
      'Vänta tills den pågående scenaktiveringen är klar innan du sparar och aktiverar.',
      'warn',
    );
    return;
  }
  const name = presetDraft.name.trim();
  if (!name) {
    setPresetStatus('Ge presetet ett namn.', 'bad');
    presetName.focus();
    return;
  }
  if (!Object.keys(presetDraft.lighting).length) {
    setPresetStatus('Välj minst en lampa som ska ingå.', 'bad');
    return;
  }
  const rotationError = presetRotationValidationMessage();
  if (rotationError) {
    setPresetStatus(rotationError, 'bad');
    return;
  }
  setPresetBusy(true);
  setPresetStatus('Sparar preset…');
  try {
    const { scene } = await mutatePreset(
      presetOriginal ? `/${encodeURIComponent(presetOriginal.id)}` : '',
      'POST',
      {
        name,
        lighting: presetDraft.lighting,
        ...(presetDraft.govee === undefined
          ? {}
          : { govee: presetDraft.govee }),
        ...(presetOriginal ? { expectedScene: presetOriginal } : {}),
      },
    );
    presetOriginal = sceneSnapshot(scene);
    presetDraft = sceneSnapshot(scene);
    presetName.value = scene.name;
    deletePresetButton.hidden = !scene.canDelete;
    document.getElementById('preset-editor-title').textContent =
      `Redigera ${scene.name}`;
    // Keep the successful response even if the following status read is unavailable.
    overview.scenes = [
      ...overview.scenes.filter((item) => item.id !== scene.id),
      scene,
    ];
    updatePresetDirtyState();
    await refreshOverview();
    setPresetStatus(
      activate
        ? 'Presetet är sparat. Aktiverar…'
        : 'Presetet är sparat. Lamporna ändras när du aktiverar det.',
      'good',
    );
    if (activate) {
      await invokeCapability(
        'lighting.activateScene',
        { sceneId: scene.id },
        'scene',
      );
      setPresetStatus(`Presetet är sparat. ${actionMessage}`, actionTone);
    }
  } catch (error) {
    handlePresetError(error);
  } finally {
    setPresetBusy(false);
    if (!presetEditor.hidden) savePresetButton.focus({ preventScroll: true });
  }
}

async function deletePreset() {
  if (!presetOriginal || presetBusy || !csrfToken) return;
  setPresetBusy(true);
  setPresetStatus('Raderar preset…');
  try {
    const id = presetOriginal.id;
    await mutatePreset(`/${encodeURIComponent(id)}`, 'DELETE', {
      expectedScene: presetOriginal,
    });
    overview.scenes = overview.scenes.filter((scene) => scene.id !== id);
    closePresetEditor(false);
    await refreshOverview();
    setActionMessage(
      'Presetet har raderats. Lampornas aktuella läge behålls.',
      'good',
    );
    createPresetButton.focus({ preventScroll: true });
  } catch (error) {
    hidePresetConfirmation();
    handlePresetError(error);
  } finally {
    setPresetBusy(false);
  }
}

function handlePresetError(error) {
  if (error instanceof SessionExpiredError) {
    setPresetStatus(
      'Sessionen har gått ut. Logga in igen innan du sparar.',
      'bad',
    );
    setActionMessage(
      'Sessionen har gått ut. Logga ut och logga in igen.',
      'bad',
    );
  } else
    setPresetStatus(
      error instanceof Error
        ? error.message
        : 'Åtgärden misslyckades. Försök igen.',
      'bad',
    );
}

function renderMusic(devices, commands, fades = {}) {
  musicList.replaceChildren();
  const entries = Object.entries(devices).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (entries.length === 0) {
    musicList.append(
      node(
        'p',
        'empty-note',
        'Ingen musikspelare är konfigurerad för Lugn ännu.',
      ),
    );
    return;
  }
  for (const [target, device] of entries) {
    musicList.append(
      renderMusicPlayer(target, device, commands, fades[target]),
    );
  }
}

function renderComputers(devices, overviewUnavailable = false) {
  const entries = Object.entries(devices ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const openDetails = new Map();
  for (const row of computerList.children) {
    const details = findComputerDetails(row);
    if (row.dataset.deviceId && details?.open)
      openDetails.set(row.dataset.deviceId, true);
  }
  computerList.replaceChildren();
  computerSection.hidden = entries.length === 0;
  for (const [deviceId, observation] of entries) {
    const current = overviewUnavailable
      ? {
          ...observation,
          availability: 'unknown',
          freshness: 'unknown',
          reason: 'overview_stale',
          observed: {},
          activity: { classification: 'unknown' },
        }
      : observation;
    computerList.append(
      renderComputer(deviceId, current, openDetails.get(deviceId) === true),
    );
  }
}

function findComputerDetails(element) {
  if (element.className?.split(/\s+/).includes('computer-details'))
    return element;
  for (const child of element.children ?? []) {
    const found = findComputerDetails(child);
    if (found) return found;
  }
  return null;
}

function renderComputer(deviceId, observation = {}, detailsOpen = false) {
  const article = node('article', 'computer-row');
  article.dataset.deviceId = deviceId;
  const heading = node('header', 'computer-device-heading');
  const title = node(
    'h3',
    '',
    computerTextValue(observation.deviceId ?? deviceId),
  );
  const status = node('div', 'computer-status-chips');
  const availability = computerAvailabilityStatus(observation.availability);
  const freshness = computerFreshnessStatus(observation.freshness);
  status.append(
    stateChip(availability.label, availability.tone),
    stateChip(freshness.label, freshness.tone),
  );
  heading.append(title, status);
  article.append(heading);
  article.append(
    node(
      'p',
      'computer-status-reason',
      computerReasonLabel(observation.reason),
    ),
  );

  const observed = observation.observed ?? {};
  const readings = node('dl', 'computer-readings');
  appendReading(
    readings,
    'Låsning',
    computerBooleanLabel(observed.locked, 'Låst', 'Olåst'),
  );
  appendReading(
    readings,
    'Datoraktivitet',
    computerBooleanLabel(observed.idle, 'Inaktiv', 'Aktiv'),
  );
  appendReading(
    readings,
    'Helskärm',
    computerBooleanLabel(observed.fullscreen, 'Ja', 'Nej'),
  );
  appendReading(
    readings,
    'Ljud',
    observed.audio === null || observed.audio === undefined
      ? 'Okänt'
      : computerBooleanLabel(
          observed.audio.playing,
          'Ljud spelas',
          'Ljud spelas inte',
        ),
  );
  article.append(readings);

  const activity = node('dl', 'computer-activity');
  appendReading(
    activity,
    'Bedömd aktivitet',
    computerActivityLabel(observation.activity?.classification),
  );
  article.append(activity);
  article.append(renderComputerDetails(deviceId, observed, detailsOpen));
  return article;
}

function renderComputerDetails(deviceId, observed, detailsOpen) {
  const details = node('details', 'computer-details');
  details.open = detailsOpen;
  const summary = node('summary', '', 'App, nätverk och media');
  summary.dataset.focusKey = `computer:${deviceId}:details`;
  details.append(summary);

  const readings = node('dl', 'computer-detail-readings');
  appendReading(
    readings,
    'Internetåtkomst',
    computerBooleanLabel(observed.networkOnline, 'Ja', 'Nej'),
  );
  appendReading(
    readings,
    'Aktiv app',
    computerTextValue(observed.activeApplication?.id),
  );
  appendReading(
    readings,
    'Appklass',
    computerTextValue(observed.activeApplication?.resourceClass),
  );
  appendReading(
    readings,
    'Ljudappar',
    computerValuesLabel(observed.audio?.applications),
  );
  appendReading(
    readings,
    'Ljudroller',
    computerValuesLabel(observed.audio?.roles),
  );
  details.append(readings);

  const media = node('div', 'computer-media-list');
  if (observed.media === null || observed.media === undefined) {
    media.append(node('p', 'computer-media-empty', 'Media: Okänt'));
  } else if (observed.media.length === 0) {
    media.append(
      node('p', 'computer-media-empty', 'Ingen mediaspelare rapporterad'),
    );
  } else {
    for (const item of observed.media) media.append(renderComputerMedia(item));
  }
  details.append(media);
  return details;
}

function renderComputerMedia(media) {
  const item = node('section', 'computer-media-item');
  const heading = node('div', 'computer-media-heading');
  heading.append(node('h4', '', computerTextValue(media?.player)));
  heading.append(stateChip(computerPlaybackLabel(media?.playback), 'neutral'));
  item.append(heading);

  const readings = node('dl', 'computer-media-readings');
  appendReading(readings, 'Titel', computerTextValue(media?.title));
  appendReading(readings, 'Artist', computerValuesLabel(media?.artists));
  appendReading(readings, 'Album', computerTextValue(media?.album));
  appendReading(
    readings,
    'Innehållstyp',
    computerTextValue(media?.contentType),
  );
  appendReading(readings, 'Mediaidentitet', computerTextValue(media?.identity));
  appendReading(
    readings,
    'Skrivbordsapp',
    computerTextValue(media?.desktopEntry),
  );
  item.append(readings);
  return item;
}

function computerAvailabilityStatus(availability) {
  const statuses = {
    online: { label: 'Online', tone: 'good' },
    offline: { label: 'Offline', tone: 'bad' },
    unknown: { label: 'Anslutning okänd', tone: 'neutral' },
  };
  return statuses[availability] ?? statuses.unknown;
}

function computerFreshnessStatus(freshness) {
  const statuses = {
    fresh: { label: 'Aktuell', tone: 'good' },
    stale: { label: 'Föråldrad', tone: 'warn' },
    unknown: { label: 'Aktualitet okänd', tone: 'neutral' },
  };
  return statuses[freshness] ?? statuses.unknown;
}

function computerReasonLabel(reason) {
  const labels = {
    awaiting_state: 'Väntar på datorns första statusrapport.',
    live: 'Uppdateras från datoragenten.',
    retained: 'Sparad rapport mottagen; väntar på en aktuell rapport.',
    stale: 'Ingen ny rapport har kommit in i tid.',
    offline: 'Datoragenten är offline.',
    broker_disconnected: 'Anslutningen till MQTT är bruten.',
    malformed: 'Datorns senaste rapport kunde inte läsas.',
    stopped: 'Mottagningen av datorstatus har stoppats.',
    overview_stale: 'Ingen livekontakt med Lugn.',
  };
  return labels[reason] ?? 'Statusorsak okänd.';
}

function computerBooleanLabel(value, trueLabel, falseLabel) {
  if (value === true) return trueLabel;
  if (value === false) return falseLabel;
  return 'Okänt';
}

function computerActivityLabel(classification) {
  const labels = {
    gaming: 'Spel',
    video: 'Video',
    music: 'Musik',
    desktop: 'Skrivbord',
    idle: 'Inaktiv',
    unknown: 'Okänd',
  };
  return labels[classification] ?? labels.unknown;
}

function computerPlaybackLabel(playback) {
  const labels = {
    playing: 'Spelar',
    paused: 'Pausad',
    stopped: 'Stoppad',
    unknown: 'Okänt',
  };
  return labels[playback] ?? labels.unknown;
}

function computerTextValue(value) {
  return typeof value === 'string' && value.trim() ? value : 'Okänt';
}

function computerValuesLabel(values) {
  if (!Array.isArray(values)) return 'Okänt';
  if (values.length === 0) return 'Ingen uppgift rapporterad';
  const labels = values
    .slice(0, 3)
    .map(computerTextValue)
    .filter((value) => value !== 'Okänt');
  if (labels.length === 0) return 'Ingen uppgift rapporterad';
  const remaining = values.length - labels.length;
  return `${labels.join(', ')}${remaining > 0 ? ` (+${remaining})` : ''}`;
}

function renderMusicPlayer(target, device, commands, fade) {
  const article = node('article', 'music-row');
  const identity = node('div', 'music-identity');
  if (overview?.artwork) identity.append(renderMusicArtwork(target));
  identity.append(node('h3', '', displayMusicTarget(target)));
  identity.append(node('code', '', target));
  const availability = availabilityStatus(device.availability);
  identity.append(stateChip(availability.label, availability.tone));
  article.append(identity);

  const observed = device.observed ?? {};
  article.dataset.playback =
    typeof observed.playback === 'string' ? observed.playback : 'unknown';
  const newerPlaybackReport = commands.some(
    (command) =>
      command.target === target &&
      command.recovery?.verifiedAt > (device.observedAt ?? -1) &&
      typeof command.recovery?.reported?.playback === 'string' &&
      command.recovery.reported.playback !== observed.playback,
  );
  const reportedOnly =
    overviewStale ||
    device.availability !== 'available' ||
    overview?.musicObservationTrust?.[target] === false ||
    (overview?.health?.integrations?.home_assistant !== undefined &&
      overview.health.integrations.home_assistant !== 'connected') ||
    newerPlaybackReport;
  const readings = node('dl', 'music-readings');
  appendReading(
    readings,
    reportedOnly ? 'Senast rapporterad uppspelning' : 'Rapporterad uppspelning',
    musicPlaybackLabel(observed.playback),
  );
  appendReading(
    readings,
    reportedOnly
      ? 'Senast rapporterad titel'
      : observed.playback === 'playing'
        ? 'Nu spelas'
        : 'Senaste titel',
    typeof observed.title === 'string' && observed.title.trim()
      ? observed.title
      : 'Ingen titel rapporterad',
  );
  appendReading(
    readings,
    reportedOnly ? 'Senast rapporterad volym' : 'Rapporterad volym',
    musicVolumeLabel(observed.volume),
  );
  appendReading(
    readings,
    reportedOnly ? 'Senast rapporterad källa' : 'Rapporterad källa',
    typeof observed.source === 'string' && observed.source
      ? observed.source
      : 'Okänd',
  );
  article.append(readings);

  const controls = node('div', 'music-controls');
  const unavailable = overviewStale || device.availability !== 'available';
  const playbackCommand = latestMusicCommand(commands, target, 'playback');
  const volumeCommand = latestMusicCommand(commands, target, 'volume');
  const sourceCommand = latestMusicCommand(commands, target, 'source');
  const playbackKey = `music:${target}:playback`;
  const volumeKey = `music:${target}:volume`;
  const sourceKey = `music:${target}:source`;

  const playbackControl = node('div', 'music-control');
  playbackControl.append(node('p', 'music-control-title', 'Uppspelning'));
  const transport = node('div', 'music-transport');
  const playButton = node('button', 'button button-quiet', 'Spela / återuppta');
  playButton.type = 'button';
  playButton.disabled =
    unavailable || musicPropertyPending(playbackCommand, playbackKey);
  playButton.setAttribute(
    'aria-label',
    `Spela eller återuppta ${displayMusicTarget(target)}`,
  );
  playButton.dataset.focusKey = `${playbackKey}:play`;
  playButton.addEventListener('click', () => {
    void invokeCapability('music.play', { target }, playbackKey);
  });
  const pauseButton = node('button', 'button button-quiet', 'Pausa');
  pauseButton.type = 'button';
  pauseButton.disabled =
    unavailable || musicPropertyPending(playbackCommand, playbackKey);
  pauseButton.setAttribute('aria-label', `Pausa ${displayMusicTarget(target)}`);
  pauseButton.dataset.focusKey = `${playbackKey}:pause`;
  pauseButton.addEventListener('click', () => {
    void invokeCapability('music.pause', { target }, playbackKey);
  });
  transport.append(playButton, pauseButton);
  playbackControl.append(transport);
  playbackControl.append(
    renderMusicRequest(device, 'playback', playbackCommand),
  );
  controls.append(playbackControl);

  const volumeControl = node('div', 'music-control music-volume-control');
  const policy = overview?.musicVolumePolicies?.[target];
  if (policy) {
    const authorityKey = `volume-authority:${target}`;
    const authority = node('div', 'music-transport');
    authority.setAttribute('role', 'group');
    authority.setAttribute(
      'aria-label',
      `Volymläge för ${displayMusicTarget(target)}`,
    );
    for (const [mode, title] of [
      ['auto', 'Auto'],
      ['manual', 'Manuellt'],
    ]) {
      const button = node('button', 'button button-quiet', title);
      button.type = 'button';
      button.setAttribute('aria-pressed', String(policy.mode === mode));
      button.disabled =
        reportedOnly ||
        !!policy.authorityControlBlocked ||
        pendingActions.has(authorityKey);
      button.dataset.focusKey = `${authorityKey}:${mode}`;
      button.addEventListener('click', () => {
        void invokeCapability(
          'music.setVolumeAuthority',
          { target, mode },
          authorityKey,
        );
      });
      authority.append(button);
    }
    volumeControl.append(authority);
    volumeControl.append(
      node('p', 'field-help', settingsVolumeReason(policy.activityReason)),
    );
  }
  const volumeLabel = document.createElement('label');
  volumeLabel.className = 'music-control-title';
  volumeLabel.textContent = 'Volym';
  volumeControl.append(volumeLabel);
  const volumeSlider = document.createElement('input');
  volumeSlider.type = 'range';
  volumeSlider.id = `music-volume-${target.replace(/[^a-zA-Z0-9_.-]/g, '-')}`;
  volumeLabel.htmlFor = volumeSlider.id;
  volumeSlider.min = '0';
  volumeSlider.max = '100';
  volumeSlider.step = '1';
  const requestedVolume = device.requested?.volume;
  const initialVolume =
    typeof requestedVolume === 'number' && Number.isFinite(requestedVolume)
      ? requestedVolume
      : typeof observed.volume === 'number' && Number.isFinite(observed.volume)
        ? observed.volume
        : 0;
  volumeSlider.value = String(Math.round(initialVolume * 100));
  volumeSlider.disabled =
    unavailable || musicPropertyPending(volumeCommand, volumeKey);
  volumeSlider.setAttribute(
    'aria-label',
    `Ställ volym för ${displayMusicTarget(target)}`,
  );
  volumeSlider.setAttribute('aria-valuetext', `${volumeSlider.value} procent`);
  volumeSlider.dataset.focusKey = `${volumeKey}:slider`;
  const volumePreview = node(
    'output',
    'music-volume-preview',
    `Reglagevärde ${volumeSlider.value}%`,
  );
  volumePreview.htmlFor = volumeSlider.id;
  volumeSlider.addEventListener('input', () => {
    volumeSlider.setAttribute(
      'aria-valuetext',
      `${volumeSlider.value} procent`,
    );
    volumePreview.textContent = `Nytt reglagevärde ${volumeSlider.value}%`;
  });
  volumeControl.append(volumeSlider, volumePreview);
  const volumeActions = node('div', 'music-transport');
  const setVolumeButton = node('button', 'button button-quiet', 'Sätt direkt');
  setVolumeButton.type = 'button';
  setVolumeButton.disabled =
    unavailable || musicPropertyPending(volumeCommand, volumeKey);
  setVolumeButton.setAttribute(
    'aria-label',
    `Sätt volym direkt för ${displayMusicTarget(target)}`,
  );
  setVolumeButton.dataset.focusKey = `${volumeKey}:direct`;
  setVolumeButton.addEventListener('click', () => {
    void invokeCapability(
      'music.setVolume',
      { target, volume: Number(volumeSlider.value) / 100 },
      volumeKey,
    );
  });
  const fadeButton = node('button', 'button button-quiet', 'Mjuk ändring');
  fadeButton.type = 'button';
  fadeButton.disabled =
    unavailable || musicPropertyPending(volumeCommand, volumeKey);
  fadeButton.setAttribute(
    'aria-label',
    `Ändra volym mjukt för ${displayMusicTarget(target)}`,
  );
  fadeButton.dataset.focusKey = `${volumeKey}:fade`;
  fadeButton.addEventListener('click', () => {
    const targetVolume = Number(volumeSlider.value) / 100;
    const observedVolume =
      typeof observed.volume === 'number' ? observed.volume : targetVolume;
    const durationMs = Math.max(
      1000,
      Math.ceil(Math.abs(targetVolume - observedVolume) / 0.02) * 250,
    );
    void invokeCapability(
      'music.fadeVolume',
      {
        target,
        volume: targetVolume,
        durationMs,
      },
      volumeKey,
    );
  });
  volumeActions.append(setVolumeButton, fadeButton);
  volumeControl.append(volumeActions);
  const fadeActive = fade?.status === 'active' || fade?.status === 'settling';
  const fadeStatus = node('p', 'music-request');
  if (fade) {
    const statusLabels = {
      active: 'Fade pågår',
      settling: 'Fade klar, inväntar återrapportering',
      completed: 'Fade klar',
      cancelled: 'Fade avbruten',
      interrupted: 'Fade stoppad av avvikande återrapportering',
      failed: 'Fade misslyckades',
    };
    const diagnostic =
      typeof fade.diagnosticReason === 'string' && fade.diagnosticReason
        ? ` · ${fade.diagnosticReason}`
        : '';
    fadeStatus.textContent = `${statusLabels[fade.status] ?? 'Fade'} · ${musicVolumeLabel(fade.observedVolume)} rapporterat · ${musicVolumeLabel(fade.expectedVolume)} förväntat${diagnostic}`;
    fadeStatus.dataset.tone =
      fade.status === 'completed'
        ? 'good'
        : fade.status === 'failed' || fade.status === 'interrupted'
          ? 'bad'
          : fadeActive
            ? 'warn'
            : 'neutral';
  } else {
    fadeStatus.textContent = 'Ingen fade körs';
  }
  volumeControl.append(fadeStatus);
  if (fadeActive) {
    const cancelFadeButton = node(
      'button',
      'button button-quiet',
      'Avbryt fade',
    );
    cancelFadeButton.type = 'button';
    cancelFadeButton.setAttribute(
      'aria-label',
      `Avbryt volymfade för ${displayMusicTarget(target)}`,
    );
    cancelFadeButton.dataset.focusKey = `${volumeKey}:cancel-fade`;
    cancelFadeButton.addEventListener('click', () => {
      void invokeCapability(
        'music.cancelFade',
        { target },
        `${volumeKey}:cancel`,
      );
    });
    volumeControl.append(cancelFadeButton);
  }
  volumeControl.append(renderMusicRequest(device, 'volume', volumeCommand));
  controls.append(volumeControl);

  const sourceControl = node('div', 'music-control');
  const sourceId = `music-source-${target.replace(/[^a-zA-Z0-9_.-]/g, '-')}`;
  const sourceLabel = document.createElement('label');
  sourceLabel.className = 'music-control-title';
  sourceLabel.htmlFor = sourceId;
  sourceLabel.textContent = 'Källa';
  sourceControl.append(sourceLabel);
  const sourceSelect = document.createElement('select');
  sourceSelect.id = sourceId;
  sourceSelect.dataset.focusKey = `${sourceKey}:select`;
  sourceSelect.setAttribute(
    'aria-label',
    `Välj källa för ${displayMusicTarget(target)}`,
  );
  const allowedSources = Array.isArray(device.allowedSources)
    ? device.allowedSources
    : [];
  const selectedSource = device.requested?.source ?? observed.source;
  const selectedAllowedSource = allowedSources.includes(selectedSource)
    ? selectedSource
    : '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = allowedSources.length
    ? 'Välj källa'
    : 'Inga källor tillåtna';
  placeholder.selected = !selectedAllowedSource;
  sourceSelect.append(placeholder);
  for (const source of allowedSources) {
    const option = document.createElement('option');
    option.value = source;
    option.textContent = source;
    option.selected = source === selectedAllowedSource;
    sourceSelect.append(option);
  }
  sourceSelect.disabled =
    unavailable ||
    allowedSources.length === 0 ||
    musicPropertyPending(sourceCommand, sourceKey);
  sourceSelect.addEventListener('change', () => {
    if (!sourceSelect.value) return;
    void invokeCapability(
      'music.selectSource',
      { target, source: sourceSelect.value },
      sourceKey,
    );
  });
  sourceControl.append(sourceSelect);
  sourceControl.append(renderMusicRequest(device, 'source', sourceCommand));
  controls.append(sourceControl);
  article.append(controls);
  return article;
}

function latestMusicCommand(commands, target, property) {
  // Bolt optimization: Iterating backward avoids O(N) allocation overhead compared to [...arr].reverse().find()
  for (let i = commands.length - 1; i >= 0; i--) {
    const command = commands[i];
    if (command.target === target && command.requested?.property === property) {
      return command;
    }
  }
  return undefined;
}

function musicPropertyPending(command, actionKey) {
  return pendingActions.has(actionKey) || command?.status === 'pending';
}

function renderMusicRequest(device, property, command) {
  const requested = device.requested?.[property];
  const line = node('p', 'music-request');
  if (requested === undefined) {
    line.textContent = 'Inget önskemål registrerat';
    return line;
  }

  const requestedLabel =
    property === 'playback'
      ? requested === 'playing'
        ? 'Spela'
        : 'Pausa'
      : property === 'volume'
        ? musicVolumeLabel(requested)
        : requested;
  const status = command?.status ?? 'unknown';
  const statusLabels = {
    pending: 'Väntar på rapport',
    confirmed: 'Bekräftad av rapport',
    unconfirmed: 'Ingen bekräftelse',
    superseded: 'Ersatt av ny begäran',
    failed: 'Misslyckades',
    unknown: 'Status saknas',
  };
  line.dataset.tone =
    status === 'confirmed'
      ? 'good'
      : status === 'failed'
        ? 'bad'
        : status === 'pending' || status === 'unconfirmed'
          ? 'warn'
          : 'neutral';
  line.textContent = `Lugn begär: ${requestedLabel} · ${statusLabels[status]}`;
  return line;
}

function musicPlaybackLabel(playback) {
  const labels = {
    playing: 'Spelar',
    paused: 'Pausad',
    idle: 'Inaktiv',
    off: 'Av',
    unknown: 'Okänt',
  };
  return labels[playback] ?? 'Okänt';
}

function musicVolumeLabel(volume) {
  return typeof volume === 'number' && Number.isFinite(volume)
    ? `${Math.round(volume * 100)}%`
    : 'Okänd';
}

function renderLights(devices, presenceState) {
  lightList.replaceChildren();
  const entries = Object.entries(devices).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (entries.length === 0) {
    lightList.append(
      node('p', 'empty-note', 'Inga lampor är mappade till Lugn ännu.'),
    );
    return;
  }
  for (const [target, device] of entries) {
    lightList.append(renderLight(target, device, presenceState));
  }
}

function appendGoveeReadings(readings, govee) {
  const intent = govee.intent;
  if (intent.effect)
    appendReading(readings, 'Begärd appanimation', intent.effect);
  if (intent.rotation)
    appendReading(
      readings,
      `Animationsloop · ${intent.rotation.intervalSeconds} s`,
      intent.rotation.effects.join(' → '),
    );
  if (govee.activeEffect)
    appendReading(
      readings,
      govee.status === 'pending'
        ? 'Skickar Govee-animation'
        : govee.status === 'failed'
          ? 'Senaste Govee-animation misslyckades'
          : 'Senast skickad Govee-animation',
      govee.activeEffect,
      govee.status === 'failed' ? 'bad' : 'warn',
    );
  if (intent.zones)
    appendReading(
      readings,
      'Begärda delar',
      intent.zones.main
        ? intent.zones.ring
          ? 'Huvudljus och ring'
          : 'Bara huvudljus'
        : 'Bara ring',
    );
}

function renderLight(target, device, presenceState) {
  const article = node('article', 'light-row');
  const glow = lampGlow(device);
  article.dataset.power = glow ? 'on' : 'off';
  if (glow) {
    article.style.setProperty('--lamp-color', glow.color);
    article.style.setProperty('--lamp-level', String(glow.level));
  }
  const identity = node('div', 'light-identity');
  identity.append(node('h3', '', displayTarget(target)));
  identity.append(node('code', '', target));
  const badges = node('div', 'light-badges');
  const availability = availabilityStatus(device.availability);
  badges.append(stateChip(availability.label, availability.tone));
  const convergence = convergenceStatus(device, presenceState);
  badges.append(stateChip(convergence.label, convergence.tone));
  identity.append(badges);
  article.append(identity);

  const readings = node('dl', 'light-readings');
  appendReading(
    readings,
    'Önskad ström',
    formatPower(device.effectiveDesired?.power),
    device.effectiveDesired?.power === undefined ? 'warn' : '',
  );
  appendReading(
    readings,
    'Rapporterad ström',
    formatPower(device.observed?.power),
    device.observed?.power === undefined ? 'warn' : '',
  );
  if (hasBrightness(device)) {
    appendReading(
      readings,
      'Önskad ljusstyrka',
      formatPercent(device.effectiveDesired?.brightness),
      device.effectiveDesired?.brightness === undefined ? 'warn' : '',
    );
    appendReading(
      readings,
      'Rapporterad ljusstyrka',
      formatPercent(device.observed?.brightness),
      device.observed?.brightness === undefined ? 'warn' : '',
    );
  }
  if (hasColorTemperature(device)) {
    appendReading(
      readings,
      'Önskad färgtemperatur',
      formatTemperature(device.effectiveDesired?.colorTemperature),
      device.effectiveDesired?.colorTemperature === undefined ? 'warn' : '',
    );
    appendReading(
      readings,
      'Rapporterad färgtemperatur',
      formatTemperature(device.observed?.colorTemperature),
      device.observed?.colorTemperature === undefined ? 'warn' : '',
    );
  }
  if (device.govee) appendGoveeReadings(readings, device.govee);
  article.append(readings);

  const controls = node('div', 'light-controls');
  const isPending = pendingActions.has(`light:${target}`);
  const unavailable = device.availability === 'unavailable';
  const knownPower = device.effectiveDesired?.power ?? device.observed?.power;
  const powerControl = node('div', 'power-control');
  const powerLabelId = `light-power-${target.replace(/[^a-zA-Z0-9_.-]/g, '-')}`;
  const labelElem = document.createElement('label');
  labelElem.className = 'power-label';
  labelElem.textContent = 'Ström';
  labelElem.htmlFor = powerLabelId;
  powerControl.append(labelElem);
  const powerLabel = node('label', 'power-toggle');
  const powerInput = document.createElement('input');
  powerInput.type = 'checkbox';
  powerInput.id = powerLabelId;
  powerInput.className = 'switch-input';
  powerInput.checked = knownPower === true;
  powerInput.indeterminate = knownPower === undefined;
  powerInput.disabled =
    isPending || (unavailable && !(device.govee && knownPower === true));
  powerInput.setAttribute(
    'aria-label',
    `Önskat strömläge för ${displayTarget(target)}`,
  );
  powerInput.dataset.focusKey = `power:${target}`;
  const switchTrack = node('span', 'switch-track');
  switchTrack.setAttribute('aria-hidden', 'true');
  powerLabel.append(powerInput, switchTrack);
  powerControl.append(powerLabel);
  powerInput.addEventListener('change', () => {
    void invokeCapability(
      'lighting.set',
      { target, values: { power: powerInput.checked } },
      `light:${target}`,
    );
  });
  controls.append(powerControl);

  if (hasBrightness(device)) {
    controls.append(
      renderBrightnessControl(target, device, unavailable || isPending),
    );
  }
  controls.append(
    node('p', 'ownership-note', ownershipLabel(device.ownership)),
  );
  article.append(controls);
  return article;
}

function renderBrightnessControl(target, device, disabled) {
  const wrap = node('div', 'brightness-control');
  const current =
    device.effectiveDesired?.brightness ?? device.observed?.brightness;
  const minus = node('button', 'adjust-button', '−10');
  minus.type = 'button';
  minus.disabled = disabled || !Number.isInteger(current) || current <= 0;
  if (minus.disabled) {
    if (disabled) {
      minus.title = 'Justering tillfälligt inaktiverad';
    } else if (!Number.isInteger(current)) {
      minus.title = 'Okänd ljusstyrka';
    } else {
      minus.title = 'Redan på lägsta nivån';
    }
  }
  minus.setAttribute(
    'aria-label',
    `Sänk ljusstyrkan för ${displayTarget(target)} med 10 procentenheter`,
  );
  minus.dataset.focusKey = `adjust-down:${target}`;
  minus.addEventListener('click', () => {
    void invokeCapability(
      'lighting.adjust',
      { target, brightnessDelta: -10 },
      `light:${target}`,
    );
  });

  const slider = document.createElement('input');
  slider.type = 'range';
  slider.id = `light-brightness-${target.replace(/[^a-zA-Z0-9_.-]/g, '-')}`;
  slider.min = '0';
  slider.max = '100';
  slider.step = '1';
  slider.value = String(Number.isInteger(current) ? current : 0);
  slider.disabled = disabled;
  slider.setAttribute(
    'aria-label',
    `Önskad ljusstyrka för ${displayTarget(target)}`,
  );
  slider.setAttribute('aria-valuetext', `${slider.value} procent`);
  slider.dataset.focusKey = `brightness:${target}`;
  const value = node(
    'output',
    'brightness-value',
    Number.isInteger(current) ? `${current}%` : 'Okänd',
  );
  value.htmlFor = slider.id;
  slider.addEventListener('input', () => {
    slider.setAttribute('aria-valuetext', `${slider.value} procent`);
    value.textContent = `Nytt önskemål ${slider.value}%`;
  });
  slider.addEventListener('change', () => {
    void invokeCapability(
      'lighting.set',
      { target, values: { brightness: Number(slider.value) } },
      `light:${target}`,
    );
  });

  const plus = node('button', 'adjust-button', '+10');
  plus.type = 'button';
  plus.disabled = disabled || !Number.isInteger(current) || current >= 100;
  if (plus.disabled) {
    if (disabled) {
      plus.title = 'Justering tillfälligt inaktiverad';
    } else if (!Number.isInteger(current)) {
      plus.title = 'Okänd ljusstyrka';
    } else {
      plus.title = 'Redan på högsta nivån';
    }
  }
  plus.setAttribute(
    'aria-label',
    `Höj ljusstyrkan för ${displayTarget(target)} med 10 procentenheter`,
  );
  plus.dataset.focusKey = `adjust-up:${target}`;
  plus.addEventListener('click', () => {
    void invokeCapability(
      'lighting.adjust',
      { target, brightnessDelta: 10 },
      `light:${target}`,
    );
  });

  wrap.append(minus, slider, value, plus);
  return wrap;
}

function appendReading(list, label, value, tone = '') {
  const item = node('div', 'reading');
  item.append(node('dt', '', label));
  const result = node('dd', '', value);
  if (tone) result.dataset.tone = tone;
  item.append(result);
  list.append(item);
}

function stateChip(label, tone) {
  const chip = node('span', 'state-chip', label);
  chip.dataset.tone = tone;
  return chip;
}

function renderMappingSummary(devices, presenceState) {
  if (presenceState === 'confirmed_empty') {
    const values = Object.values(devices);
    const unavailable = values.filter(
      (device) => device.availability === 'unavailable',
    ).length;
    const degraded = values.filter(
      (device) => device.availability === 'degraded',
    ).length;
    const parts = ['Lamporna hålls släckta medan rummet är tomt'];
    if (unavailable) parts.push(`${unavailable} otillgängliga`);
    if (degraded) parts.push(`${degraded} med degraderad status`);
    mappingSummary.textContent = parts.join(' · ');
    return;
  }
  const counts = {
    aligned: 0,
    waiting: 0,
    diverged: 0,
    unavailable: 0,
    empty: 0,
    degraded: 0,
    effects: 0,
  };
  for (const device of Object.values(devices)) {
    if (device.availability === 'unavailable') {
      counts.unavailable += 1;
      continue;
    }
    if (device.availability === 'degraded') {
      counts.degraded += 1;
      continue;
    }
    if (device.govee) {
      counts.effects += 1;
      continue;
    }
    const desired = device.effectiveDesired ?? {};
    const properties = Object.keys(desired);
    if (properties.length === 0) {
      counts.empty += 1;
      continue;
    }
    if (
      properties.some((property) => device.observed?.[property] === undefined)
    ) {
      counts.waiting += 1;
      continue;
    }
    if (
      properties.every((property) =>
        lightingFeedbackMatches(
          property,
          desired[property],
          device.observed[property],
        ),
      )
    ) {
      counts.aligned += 1;
    } else {
      counts.diverged += 1;
    }
  }
  const parts = [];
  if (counts.aligned)
    parts.push(`${counts.aligned} rapporterade värden stämmer`);
  if (counts.waiting) parts.push(`${counts.waiting} inväntar återrapportering`);
  if (counts.diverged)
    parts.push(`${counts.diverged} avviker från önskat läge`);
  if (counts.unavailable) parts.push(`${counts.unavailable} otillgängliga`);
  if (counts.degraded) parts.push(`${counts.degraded} med degraderad status`);
  if (counts.empty) parts.push(`${counts.empty} utan önskade värden`);
  if (counts.effects)
    parts.push(`${counts.effects} Govee-lägen utan effektåterrapportering`);
  mappingSummary.textContent = parts.length
    ? parts.join(' · ')
    : 'Inga lampor att visa';
}

function renderUpdatedAt(value) {
  if (!Number.isFinite(value) || value < 0) {
    updatedAt.textContent = 'Uppdateringstid saknas';
    return;
  }
  const date = new Date(value);
  updatedAt.textContent = Number.isNaN(date.getTime())
    ? 'Uppdateringstid saknas'
    : `Tillstånd ändrat ${timeFormat.format(date)}`;
}

function integrationLabel(name) {
  const labels = {
    home_assistant: 'Home Assistant',
    govee: 'Govee',
    mqtt: 'MQTT',
  };
  return (
    labels[name] ??
    name.replace(/[._-]+/g, ' ').replace(/^./, (letter) => letter.toUpperCase())
  );
}

function integrationStatus(status) {
  const statuses = {
    connected: ['Ansluten', 'good'],
    not_configured: ['Inte konfigurerad', 'neutral'],
    connecting: ['Ansluter', 'warn'],
    authenticating: ['Verifierar', 'warn'],
    subscribing: ['Startar', 'warn'],
    reconnecting: ['Återansluter', 'warn'],
    disconnected: ['Frånkopplad', 'bad'],
    stopped: ['Stoppad', 'bad'],
    failed: ['Fel', 'bad'],
  };
  return statuses[status] ?? ['Okänd status', 'neutral'];
}

function presenceTone(state) {
  if (state === 'occupied') return 'good';
  if (state === 'confirmed_empty') return 'neutral';
  return 'warn';
}

function availabilityStatus(availability) {
  const statuses = {
    available: { label: 'Tillgänglig', tone: 'good' },
    degraded: { label: 'Degraderad', tone: 'warn' },
    unavailable: { label: 'Otillgänglig', tone: 'bad' },
  };
  return statuses[availability] ?? { label: 'Status okänd', tone: 'neutral' };
}

function convergenceStatus(device, presenceState) {
  if (device.availability === 'unavailable')
    return { label: 'Ingen aktuell återrapportering', tone: 'bad' };
  if (device.availability === 'degraded')
    return { label: 'Återrapportering begränsad', tone: 'warn' };
  if (presenceState === 'confirmed_empty') {
    if (device.observed?.power === false)
      return { label: 'Av enligt tomt-rum-läge', tone: 'neutral' };
    if (device.observed?.power === true)
      return { label: 'Väntar på avstängning', tone: 'warn' };
    return { label: 'Inväntar avstängningsrapport', tone: 'warn' };
  }
  if (device.govee)
    return {
      label:
        device.govee.status === 'failed'
          ? 'Govee-begäran misslyckades'
          : device.govee.status === 'sent'
            ? 'Skickat till Govee; effekt ej återrapporterad'
            : 'Inväntar Govee',
      tone: device.govee.status === 'failed' ? 'bad' : 'warn',
    };
  const desired = device.effectiveDesired ?? {};
  const properties = Object.keys(desired);
  if (properties.length === 0)
    return { label: 'Inget önskat läge', tone: 'neutral' };
  if (properties.some((property) => device.observed?.[property] === undefined))
    return { label: 'Inväntar återrapportering', tone: 'warn' };
  if (
    properties.every((property) =>
      lightingFeedbackMatches(
        property,
        desired[property],
        device.observed[property],
      ),
    )
  )
    return { label: 'Rapporterat läge stämmer', tone: 'good' };
  return { label: 'Avviker från önskat läge', tone: 'warn' };
}

function ownershipLabel(ownership = {}) {
  const values = Object.values(ownership);
  const names = new Set();
  for (const item of values) {
    if (item.kind === 'scene') {
      names.add('Scenstyrd');
    } else if (item.kind === 'override') {
      names.add(
        item.actor?.type === 'home_assistant'
          ? 'Överstyrd via Home Assistant'
          : 'Manuell justering',
      );
    }
  }
  return names.size
    ? [...names].join(' · ')
    : 'Ingen aktiv scen- eller manuell ägare';
}

function displayTarget(target) {
  const label = target
    .replace(/^lighting\./, '')
    .replace(/[._-]+/g, ' ')
    .trim();
  return label
    ? label.replace(/^./, (letter) => letter.toLocaleUpperCase('sv-SE'))
    : target;
}

function displayMusicTarget(target) {
  const label = target
    .replace(/^music\./, '')
    .replace(/[._-]+/g, ' ')
    .trim();
  return label
    ? label.replace(/^./, (letter) => letter.toLocaleUpperCase('sv-SE'))
    : target;
}

function formatPower(value) {
  if (value === true) return 'På';
  if (value === false) return 'Av';
  return 'Okänt';
}

function formatPercent(value) {
  return Number.isInteger(value) ? `${value}%` : 'Okänd';
}

function formatTemperature(value) {
  return Number.isInteger(value) ? `${value} K` : 'Okänd';
}

function hasBrightness(device) {
  return (
    Number.isInteger(device.effectiveDesired?.brightness) ||
    Number.isInteger(device.observed?.brightness)
  );
}

function hasColorTemperature(device) {
  return (
    Number.isInteger(device.effectiveDesired?.colorTemperature) ||
    Number.isInteger(device.observed?.colorTemperature)
  );
}

// Lugn 2 editors keep local drafts separate from authoritative SSE snapshots.
function renderMusicArtwork(target) {
  const frame = node('div', 'music-artwork');
  frame.setAttribute('aria-label', 'Skivomslag');
  const fallback = node('span', '', '♪');
  fallback.setAttribute('aria-label', 'Omslag saknas');
  frame.append(fallback);
  const artwork = overview.artwork?.[target];
  if (artwork?.status !== 'available' || typeof artwork.url !== 'string')
    return frame;
  try {
    const url = new URL(artwork.url, location.origin);
    if (url.origin !== location.origin || !artwork.url.startsWith('/'))
      return frame;
    const image = node('img');
    image.alt = '';
    image.width = 72;
    image.height = 72;
    image.loading = 'lazy';
    image.addEventListener('error', () => {
      image.hidden = true;
      fallback.hidden = false;
    });
    image.addEventListener('load', () => {
      fallback.hidden = true;
    });
    image.src = url.href;
    frame.append(image);
  } catch {
    /* Malformed or external artwork keeps the fixed-size fallback. */
  }
  return frame;
}
// Only established scene IDs get pictograms, matching the Hub. User presets
// keep their names; user-controlled strings never enter SVG markup.
function sceneIcon(sceneId) {
  const paths = {
    'scene.all_off': '<path d="M12 3v9"/><path d="M6.3 5.7a8 8 0 1 0 11.4 0"/>',
    'scene.soft_light':
      '<path d="M20.2 15.6A8.6 8.6 0 0 1 8.4 3.8 8.6 8.6 0 1 0 20.2 15.6Z"/>',
    'scene.everyday_light':
      '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    'scene.focus_light':
      '<path d="M7 21h11M12.5 21v-4L7 11l4-5"/><circle cx="7" cy="11" r="1.5"/><path d="m11 6 4-3 6 6-3 4Z"/><path d="m15 10 2 2"/>',
    'scene.music':
      '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
    'scene.dynamic':
      '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8Z"/>',
    'scene.movie_light':
      '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/><path d="m10 8 5 2.5-5 2.5Z"/>',
  };
  if (!Object.hasOwn(paths, sceneId)) return null;
  const icon = node('span', 'scene-icon');
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = `<svg viewBox="0 0 24 24" focusable="false">${paths[sceneId]}</svg>`;
  return icon;
}

// Approximate lamp colour for a colour temperature, warm amber to cool white.
function kelvinColor(kelvin) {
  const stops = [
    [1800, [255, 138, 52]],
    [2700, [255, 178, 104]],
    [3500, [255, 210, 160]],
    [4500, [255, 233, 210]],
    [6500, [226, 236, 255]],
  ];
  const k = Math.min(6500, Math.max(1800, kelvin));
  let index = 1;
  while (index < stops.length - 1 && stops[index][0] < k) index += 1;
  const [k0, c0] = stops[index - 1];
  const [k1, c1] = stops[index];
  const t = (k - k0) / (k1 - k0);
  const [r, g, b] = c0.map((value, channel) =>
    Math.round(value + (c1[channel] - value) * t),
  );
  return `rgb(${r} ${g} ${b})`;
}

// Prefer the device's own report; fall back to Lugn's desired state.
function lampGlow(device) {
  const observedPower = device.observed?.power;
  const state =
    observedPower === undefined ? device.effectiveDesired : device.observed;
  if (state?.power !== true) return null;
  const brightness = Number.isInteger(state.brightness)
    ? state.brightness
    : 100;
  const kelvin = Number.isInteger(state.colorTemperature)
    ? state.colorTemperature
    : 2700;
  return {
    level: Math.max(0.08, brightness / 100),
    kelvin,
    color: kelvinColor(kelvin),
  };
}

function renderHeroLight(devices) {
  const lamps = Object.values(devices);
  const lit = lamps.filter((device) => lampGlow(device)).length;
  heroLight.textContent =
    lamps.length === 0
      ? 'Inga lampor är mappade'
      : lit === 0
        ? 'Alla lampor är släckta'
        : `${lit} av ${lamps.length} ${lamps.length === 1 ? 'lampa' : 'lampor'} tända`;
}

function renderHeroStatus(data) {
  const players = Object.values(data.state?.music?.devices ?? {});
  const music = document.getElementById('hero-music');
  music.hidden = players.length === 0;
  const playing = players.find(
    (device) => device.observed?.playback === 'playing',
  );
  const title = playing?.observed?.title?.trim();
  document.getElementById('hero-music-label').textContent = playing
    ? title
      ? `Spelar ${title}`
      : 'Musik spelas'
    : 'Ingen musik spelas';
  const status = data.health?.status;
  const health = document.getElementById('hero-health');
  health.dataset.tone =
    status === 'ok' ? 'good' : status === 'degraded' ? 'warn' : 'neutral';
  document.getElementById('hero-health-label').textContent =
    status === 'ok'
      ? 'Allt anslutet'
      : status === 'degraded'
        ? 'Begränsad drift'
        : 'Okänd status';
}

// Rows in the settings list show a short state and disappear when the
// server has not enabled that part.
function renderSettingsIndex(data) {
  const sections = {
    musikautomatik: 'music-settings-section',
    kameror: 'cameras-section',
    narvaro: 'presence-section',
    foton: 'photo-people-section',
    datorer: 'computer-section',
  };
  const presenceSection = document.getElementById('presence-section');
  if (presenceSection) presenceSection.hidden = !data.presenceSensorEnabled;
  const photoSection = document.getElementById('photo-people-section');
  if (photoSection) photoSection.hidden = !data.photoPeople;
  const presenceLabels = {
    occupied: 'Upptaget',
    confirmed_empty: 'Tomt',
  };
  const values = {
    musikautomatik: data.musicSettings?.enabled ? 'På' : 'Av',
    intelligens:
      data.intelligence?.settings?.optical?.enabled === true ? 'På' : 'Av',
    kameror: data.cameraDashboard?.settings?.enabled ? 'På' : 'Av',
    narvaro: exitPendingStatus()
      ? 'Släcker snart'
      : (presenceLabels[data.state?.presence?.state] ?? 'Okänt'),
    foton: photoPeopleValue(data.photoPeople),
    datorer: String(Object.keys(data.state?.computer?.devices ?? {}).length),
    anslutningar: healthChip.textContent,
  };
  for (const [page, value] of Object.entries(values)) {
    const element = document.getElementById(`settings-value-${page}`);
    element.textContent = value;
    const section = sections[page] && document.getElementById(sections[page]);
    element.closest('li').hidden = section ? section.hidden : false;
  }
}

function photoPeopleValue(info) {
  if (!info) return '';
  if (info.pending > 0) return `Analyserar ${info.pending}`;
  return info.people > 0
    ? `${info.people} ${info.people === 1 ? 'person' : 'personer'}`
    : 'Inga ännu';
}

function renderHeroClock() {
  const now = new Date();
  heroTime.textContent = heroClockFormat.format(now);
  heroTime.dateTime = now.toISOString();
  heroDate.textContent = heroDateFormat.format(now);
}

// Paint the filled part of every range track from its current value.
function syncRangeFill(input) {
  const min = Number(input.min || 0);
  const max = Number(input.max || 100);
  const ratio = max > min ? (Number(input.value) - min) / (max - min) : 0;
  input.style.setProperty('--fill', `${Math.round(ratio * 1000) / 10}%`);
}

// The header image: aurora curtains over a mountain lake, drawn in WebGL.
// Without WebGL the CSS night gradient behind the canvas stays.
function skyShader() {
  return `
    #ifdef GL_FRAGMENT_PRECISION_HIGH
    precision highp float;
    #else
    precision mediump float;
    #endif
    uniform vec2 uRes;
    uniform float uTime;

    float hash(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }
    float noise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
        mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
    }
    float fbm(vec2 p) {
      float v = 0.5 * noise(p);
      v += 0.25 * noise(p * 2.03 + 17.0);
      v += 0.125 * noise(p * 4.1 + 41.0);
      return v / 0.875;
    }
    vec3 aurora(vec2 uv, float aspect) {
      vec3 col = vec3(0.0);
      float slow = uTime * 0.01;
      float x = uv.x * aspect;
      for (int i = 0; i < 3; i++) {
        float fi = float(i);
        float fold = fbm(vec2(x * 0.6 + fi * 5.3 + slow, slow * 0.3 + fi));
        float swirl = sin(x * 2.3 + fold * 6.0 + fi * 2.0 + slow * 4.0);
        float edge = 0.48 + fi * 0.1 + (fold - 0.5) * 0.7 + 0.06 * swirl;
        float d = uv.y - edge;
        if (d < -0.05) continue;
        // Bright lower rim, then a curtain that fades upwards.
        float body = smoothstep(-0.006, 0.01, d) * exp(-max(d, 0.0) * (7.0 + fi * 3.0));
        float rim = exp(-abs(d) * 55.0);
        float rays = mix(0.5, 1.3, noise(vec2(x * 46.0 + fold * 14.0, uTime * 0.05 + fi * 7.0)));
        float along = smoothstep(0.3, 0.75, fbm(vec2(x * 0.8 - slow * 2.0, fi * 3.1)));
        vec3 c = mix(vec3(0.6, 1.0, 0.75), vec3(0.15, 0.95, 0.5), smoothstep(0.0, 0.05, d));
        c = mix(c, vec3(0.2, 0.6, 0.85), smoothstep(0.08, 0.22, d));
        c = mix(c, vec3(0.55, 0.25, 0.75), smoothstep(0.18, 0.4, d));
        col += c * (body * rays + rim * 0.18) * along * (1.0 - fi * 0.3);
      }
      return col;
    }
    vec3 sky(vec2 uv, float aspect) {
      vec3 col = mix(vec3(0.025, 0.06, 0.09), vec3(0.004, 0.01, 0.028), smoothstep(0.1, 0.95, uv.y));
      // Stars live on a pixel grid so they stay pin-sharp at any size.
      vec2 cell = floor(uv * uRes / 1.5);
      float star = hash(fract(cell * 0.0131) * 97.0 + floor(cell / 761.0));
      float twinkle = 0.55 + 0.45 * sin(uTime * 0.9 + star * 60.0);
      col += vec3(0.85, 0.9, 1.0) * step(0.9988, star) * twinkle * smoothstep(0.3, 0.7, uv.y);
      return col + aurora(uv, aspect) * 1.1;
    }
    float ridged(float x, float seed) {
      return 1.0 - abs(fbm(vec2(x, seed)) * 2.0 - 1.0);
    }
    // A distant range of peaks, then a near ridge with a fringe of spruce tops.
    vec3 scene(vec2 uv, float aspect) {
      float x = uv.x * aspect;
      float near = 0.15 + 0.035 * fbm(vec2(x * 2.5, 9.0)) + 0.024 * pow(noise(vec2(x * 90.0, 2.0)), 3.0);
      vec3 ground = vec3(0.004, 0.008, 0.012);
      if (uv.y < near - 0.002) return ground;
      float far = 0.19 + 0.16 * pow(ridged(x * 1.1, 4.0), 1.8);
      vec3 range = mix(vec3(0.02, 0.045, 0.06), vec3(0.04, 0.09, 0.1), smoothstep(far - 0.1, far, uv.y));
      vec3 col = uv.y < far - 0.002 ? range : sky(uv, aspect);
      col = mix(col, range, 1.0 - smoothstep(far - 0.002, far + 0.002, uv.y));
      return mix(col, ground, 1.0 - smoothstep(near - 0.0015, near + 0.0015, uv.y));
    }
    void main() {
      vec2 uv = gl_FragCoord.xy / uRes;
      float aspect = uRes.x / uRes.y;
      float lake = 0.12;
      vec3 col;
      if (uv.y > lake) {
        col = scene(uv, aspect);
      } else {
        float ripple = (noise(vec2(uv.x * aspect * 40.0, uv.y * 300.0 - uTime * 0.6)) - 0.5) * 0.006;
        vec2 mirror = vec2(uv.x + ripple, 2.0 * lake - uv.y);
        // The far shore hides the sky, so the lake borrows a faint aurora glow.
        vec3 glow = aurora(vec2(mirror.x, 0.5 + (lake - uv.y) * 1.5), aspect);
        col = scene(mirror, aspect) * 0.42 + glow * 0.22 * smoothstep(0.0, lake, uv.y);
      }
      col = 1.0 - exp(-col * 1.6);
      col += (hash(fract(gl_FragCoord.xy * 0.0173) * 61.0 + fract(uTime)) - 0.5) * 0.012;
      gl_FragColor = vec4(col, 1.0);
    }`;
}

function initializeSky() {
  const canvas = document.getElementById('sky-canvas');
  const gl = canvas?.getContext('webgl', { antialias: false, alpha: false });
  if (!gl) return;
  const shader = (type, source) => {
    const result = gl.createShader(type);
    gl.shaderSource(result, source);
    gl.compileShader(result);
    return result;
  };
  const program = gl.createProgram();
  gl.attachShader(
    program,
    shader(
      gl.VERTEX_SHADER,
      'attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }',
    ),
  );
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, skyShader()));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW,
  );
  const position = gl.getAttribLocation(program, 'p');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const resolution = gl.getUniformLocation(program, 'uRes');
  const time = gl.getUniformLocation(program, 'uTime');
  const offset = 300 + Math.random() * 600;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let slow = false;
  const draw = (now) => {
    gl.uniform2f(resolution, canvas.width, canvas.height);
    gl.uniform1f(time, offset + now / 1000);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    canvas.dataset.ready = 'true';
  };
  // The aurora is soft, so it renders below device resolution.
  const resize = () => {
    const scale = Math.min(window.devicePixelRatio || 1, 2) * 0.5;
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * scale));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * scale));
    gl.viewport(0, 0, canvas.width, canvas.height);
    draw(performance.now());
  };
  // A slow first frame means software rendering: keep the still image.
  const started = performance.now();
  resize();
  gl.finish();
  slow = performance.now() - started > 60;
  new ResizeObserver(resize).observe(canvas);
  if (still || slow) return;
  let onScreen = true;
  new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
  }).observe(canvas);
  let last = 0;
  const loop = (now) => {
    if (onScreen && !document.hidden && now - last > 50) {
      last = now;
      draw(now);
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

function initializeAmbience() {
  // Installed as an app, Lugn can then say when the server is out of reach.
  navigator.serviceWorker
    ?.register('/ui/sw.js', { scope: '/ui/' })
    .catch(() => {});
  renderHeroClock();
  window.setInterval(renderHeroClock, 15000);
  // Counts the exit grace down; nothing else needs a one-second render.
  window.setInterval(() => {
    if (!overview || !exitPendingStatus()) return;
    renderRoomStatus(overview);
    document.dispatchEvent(new CustomEvent('lugn:exit-tick'));
  }, 1000);
  // The image is decoration; the panel must start without it.
  try {
    initializeSky();
  } catch {
    /* The CSS night gradient behind the canvas stays. */
  }
  const markScrolled = () => {
    document.documentElement.dataset.scrolled = String(window.scrollY > 24);
  };
  window.addEventListener('scroll', markScrolled, { passive: true });
  markScrolled();
  document.addEventListener('input', (event) => {
    if (
      event.target instanceof HTMLInputElement &&
      event.target.type === 'range'
    )
      syncRangeFill(event.target);
  });
  let pending = false;
  new MutationObserver(() => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      for (const input of document.querySelectorAll('input[type="range"]'))
        syncRangeFill(input);
    });
  }).observe(document.body, { childList: true, subtree: true });
}

function l2(id) {
  return document.getElementById(id);
}
function clone(value) {
  return structuredClone(value);
}
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function routineDirty() {
  return routineDraft !== null && !same(routineDraft, routineOriginal);
}
function intelligenceDirty() {
  return (
    intelligenceDraft !== null &&
    (!same(intelligenceDraft, intelligenceOriginal) ||
      !same(
        mappingDraft,
        Object.entries(
          intelligenceOriginal?.suggestions?.sceneMappings ?? {},
        ).map(([activity, scene]) => ({ activity, scene })),
      ))
  );
}
function initializeLugn2() {
  const pages = {
    oversikt: 'Hem',
    belysning: 'Ljus',
    musik: 'Musik',
    rutiner: 'Rutiner',
    installningar: 'Inställningar',
    musikautomatik: 'Musikautomatik',
    intelligens: 'Intelligens',
    kameror: 'Kameror',
    narvaro: 'Närvaro',
    foton: 'Foton',
    datorer: 'Datorer',
    anslutningar: 'Anslutningar',
    system: 'System',
  };
  // Settings sub pages keep the Inställningar tab highlighted.
  const settingsPages = [
    'installningar',
    'musikautomatik',
    'intelligens',
    'kameror',
    'narvaro',
    'foton',
    'datorer',
    'anslutningar',
    'system',
  ];
  const navigate = (focus = false) => {
    const page = Object.hasOwn(pages, location.hash.slice(1))
      ? location.hash.slice(1)
      : 'oversikt';
    const settings = settingsPages.includes(page);
    dashboardView.dataset.page = page;
    dashboardView.dataset.section = settings ? 'settings' : page;
    l2('page-title').textContent = pages[page];
    for (const link of document.querySelectorAll('.section-nav a')) {
      if (
        link.dataset.page === page ||
        (settings && link.dataset.page === 'installningar')
      )
        link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    for (const link of document.querySelectorAll('.settings-row')) {
      if (link.dataset.settingsPage === page)
        link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    for (const section of document.querySelectorAll('[data-pages]'))
      section.classList.toggle(
        'page-inactive',
        !section.dataset.pages.split(' ').includes(page),
      );
    if (focus) l2('page-title').focus();
    if (overview?.cameraDashboard) renderCameraWeb();
  };
  window.addEventListener('hashchange', () => navigate(true));
  initializeWake();
  navigate();
  l2('routine-new').addEventListener('click', () => openRoutine());
  l2('routine-night').addEventListener('click', () =>
    openRoutine(null, 'good_night'),
  );
  l2('routine-morning').addEventListener('click', () =>
    openRoutine(null, 'good_morning'),
  );
  for (const id of ['name', 'kind', 'enabled', 'scheduled', 'time']) {
    l2(`routine-${id}`).addEventListener(
      id === 'name' || id === 'time' ? 'input' : 'change',
      () => {
        if (!routineDraft) return;
        routineDraft.name = l2('routine-name').value;
        routineDraft.kind = l2('routine-kind').value;
        routineDraft.enabled = l2('routine-enabled').checked;
        routineDraft.schedule = l2('routine-scheduled').checked
          ? {
              time: l2('routine-time').value,
              weekdays: routineDraft.schedule?.weekdays ?? [
                1, 2, 3, 4, 5, 6, 7,
              ],
            }
          : null;
        l2('routine-schedule').hidden = !routineDraft.schedule;
        updateWeekdays();
        routineChanged();
      },
    );
  }
  l2('routine-add').addEventListener('click', () => {
    if (!routineDraft) return;
    if (routineDraft.steps.length >= 32) {
      l2('routine-status').textContent = 'En rutin kan ha högst 32 steg.';
      return;
    }
    routineDraft.steps.push(defaultRoutineStep(l2('routine-add-type').value));
    renderRoutineSteps();
    routineChanged();
    l2('routine-steps')
      .lastElementChild?.querySelector('select, input')
      ?.focus();
  });
  l2('routine-form').addEventListener('submit', saveRoutine);
  l2('routine-preview').addEventListener('click', previewRoutine);
  l2('routine-delete').addEventListener('click', deleteRoutine);
  l2('routine-discard').addEventListener('click', () => {
    if (
      routineDirty() &&
      !window.confirm('Kasta osparade ändringar i rutinen?')
    )
      return;
    routineDraft = null;
    routineOriginal = null;
    l2('routine-form').hidden = true;
    l2('routine-new').focus();
  });
  l2('intelligence-form').addEventListener('input', readIntelligenceForm);
  l2('intelligence-form').addEventListener('change', readIntelligenceForm);
  l2('intelligence-form').addEventListener('submit', saveIntelligence);
  l2('intelligence-add-mapping').addEventListener('click', () => {
    mappingDraft.push({ activity: '', scene: overview.scenes?.[0]?.id ?? '' });
    renderMappings();
    intelligenceChanged();
    l2('intelligence-mappings')
      .lastElementChild?.querySelector('input')
      ?.focus();
  });
  l2('intelligence-discard').addEventListener('click', async () => {
    if (
      intelligenceDirty() &&
      !window.confirm('Kasta osparade inställningar och hämta de sparade?')
    )
      return;
    await l2Operation('intelligence', 'intelligence-status', async () => {
      await fetchOverview();
      intelligenceDraft = null;
      renderLugn2();
      l2('intelligence-status').textContent =
        'Visar senast sparade inställningar.';
    });
  });
  window.addEventListener('beforeunload', (event) => {
    if (routineDirty() || intelligenceDirty() || l2Pending.size) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
}
function l2Button(label, action, disabled = false) {
  const button = node('button', 'button button-quiet', label);
  button.type = 'button';
  button.disabled = disabled;
  button.addEventListener('click', action);
  return button;
}
function l2Select(options, value, onChange, label) {
  const select = node('select');
  select.setAttribute('aria-label', label);
  const entries = options.map((item) =>
    typeof item === 'string' ? [item, item] : item,
  );
  // A removed mapping stays visible in an unsaved draft, never silently replaced.
  if (value && !entries.some(([key]) => key === value))
    entries.push([value, `${value} (saknas i senaste status)`]);
  for (const [key, title] of entries) {
    const option = node('option', '', title);
    option.value = key;
    select.append(option);
  }
  select.value = value;
  select.addEventListener('change', () => onChange(select.value));
  return select;
}
function l2Field(label, input) {
  const field = node('label', 'editor-field', label);
  field.append(input);
  return field;
}
function l2Input(
  value,
  change,
  { type = 'text', min, max, step = '1', required = true } = {},
) {
  const input = node('input');
  input.type = type;
  input.value = value;
  input.required = required;
  if (min !== undefined) input.min = min;
  if (max !== undefined) input.max = max;
  if (type === 'number') input.step = step;
  input.addEventListener('input', () => {
    change(type === 'number' ? input.valueAsNumber : input.value);
    routineChanged();
  });
  return input;
}
function sceneOptions() {
  return (overview.scenes ?? []).map((scene) => [scene.id, scene.name]);
}
function musicTargets() {
  return Object.keys(overview.state?.music?.devices ?? {});
}
function lightTargets() {
  return Object.keys(overview.state?.lighting?.devices ?? {});
}
function defaultRoutineStep(type) {
  const target = musicTargets()[0] ?? '';
  const defaults = {
    scene: { type, sceneId: overview.scenes?.[0]?.id ?? '' },
    light: { type, targets: lightTargets(), brightness: 0, durationMs: 600000 },
    volume: { type, target, volume: 0.2, durationMs: 30000 },
    delay: { type, durationMs: 60000 },
    playback: { type, target, state: 'paused' },
    source: {
      type,
      target,
      source:
        overview.state?.music?.devices?.[target]?.allowedSources?.[0] ?? '',
    },
    preset: { type, target, preset: 'optical' },
    condition: { type, condition: 'occupied' },
  };
  return defaults[type];
}
function openRoutine(definition = null, template = null) {
  if (!overview.routines || l2Pending.has('routine')) return;
  if (routineDirty()) {
    l2('routine-status').textContent =
      'Spara eller kasta ditt utkast innan du väljer en annan rutin.';
    l2('routine-name').focus();
    return;
  }
  routineOriginal = definition ? clone(definition) : null;
  routineGeneration = overview.routines.generation;
  routineDraft = definition
    ? clone(definition)
    : {
        id: `routine-${crypto.randomUUID()}`,
        name:
          template === 'good_night'
            ? 'God natt'
            : template === 'good_morning'
              ? 'God morgon'
              : '',
        kind: template ?? 'custom',
        enabled: false,
        schedule: null,
        steps: [],
      };
  if (template) {
    const scenes = overview.scenes ?? [];
    const cozy =
      scenes.find((scene) => /mys|cozy/i.test(scene.name)) ?? scenes[0];
    routineDraft.steps =
      template === 'good_night'
        ? [
            ...(cozy ? [{ type: 'scene', sceneId: cozy.id }] : []),
            {
              type: 'light',
              targets: lightTargets(),
              brightness: 0,
              durationMs: 600000,
            },
          ]
        : [
            {
              type: 'light',
              targets: lightTargets(),
              brightness: 40,
              durationMs: 600000,
            },
          ];
  }
  fillRoutineForm();
  l2('routine-name').focus();
}
function fillRoutineForm() {
  l2('routine-form').hidden = false;
  l2('routine-name').value = routineDraft.name;
  l2('routine-kind').value = routineDraft.kind;
  l2('routine-enabled').checked = routineDraft.enabled;
  l2('routine-scheduled').checked = !!routineDraft.schedule;
  l2('routine-time').value = routineDraft.schedule?.time ?? '22:30';
  l2('routine-schedule').hidden = !routineDraft.schedule;
  l2('routine-delete').hidden = !routineOriginal;
  l2('routine-status').textContent = routineDraft.enabled
    ? 'Aktiverad i utkastet. Ändringar gäller efter Spara.'
    : 'Avstängd. Spara ändrar inte rummets aktuella läge.';
  updateWeekdays();
  renderRoutineSteps();
  routineChanged();
}
function updateWeekdays() {
  const container = l2('routine-weekdays');
  container.replaceChildren(node('legend', '', 'Dagar'));
  ['Mån', 'Tis', 'Ons', 'Tor', 'Fre', 'Lör', 'Sön'].forEach((day, index) => {
    const input = node('input');
    input.type = 'checkbox';
    input.checked =
      routineDraft?.schedule?.weekdays.includes(index + 1) ?? false;
    input.addEventListener('change', () => {
      if (!routineDraft.schedule) return;
      const days = new Set(routineDraft.schedule.weekdays);
      if (input.checked) days.add(index + 1);
      else days.delete(index + 1);
      routineDraft.schedule.weekdays = [...days].sort((a, b) => a - b);
      routineChanged();
    });
    container.append(l2Field(day, input));
  });
}
function renderRoutineSteps() {
  const list = l2('routine-steps');
  list.replaceChildren();
  const names = {
    scene: 'Ljusscen',
    light: 'Dimma / släck',
    volume: 'Volym',
    delay: 'Vänta',
    playback: 'Uppspelning',
    source: 'Musikkälla',
    preset: 'Musikpreset',
    condition: 'Villkor',
  };
  routineDraft.steps.forEach((step, index) => {
    const row = node('li', 'routine-step');
    const heading = node('div', 'step-heading');
    heading.append(node('h4', '', `${index + 1}. ${names[step.type]}`));
    const actions = node('div', 'inline-actions');
    for (const [label, offset] of [
      ['Flytta upp', -1],
      ['Flytta ned', 1],
    ])
      actions.append(
        l2Button(
          label,
          () => {
            const next = index + offset;
            [routineDraft.steps[index], routineDraft.steps[next]] = [
              routineDraft.steps[next],
              routineDraft.steps[index],
            ];
            renderRoutineSteps();
            routineChanged();
            l2('routine-steps')
              .children[next]?.querySelector('select, input')
              ?.focus();
          },
          index + offset < 0 || index + offset >= routineDraft.steps.length,
        ),
      );
    actions.append(
      l2Button('Ta bort steg', () => {
        routineDraft.steps.splice(index, 1);
        renderRoutineSteps();
        routineChanged();
        l2('routine-add').focus();
      }),
    );
    heading.append(actions);
    row.append(heading);
    const fields = node('div', 'form-grid');
    const choose = (key, label, options) =>
      fields.append(
        l2Field(
          label,
          l2Select(
            options,
            step[key] ?? '',
            (value) => {
              step[key] = value;
              routineChanged();
            },
            label,
          ),
        ),
      );
    if (step.type === 'scene') choose('sceneId', 'Ljusscen', sceneOptions());
    if ('target' in step && step.type !== 'condition')
      choose('target', 'Musikspelare', musicTargets());
    if (step.type === 'light') {
      const targets = node('fieldset', 'step-targets');
      targets.append(node('legend', '', 'Lampor'));
      const available = [...new Set([...lightTargets(), ...step.targets])];
      if (!available.length)
        targets.append(
          node('p', 'field-help', 'Inga lampor är konfigurerade.'),
        );
      for (const target of available) {
        const input = node('input');
        input.type = 'checkbox';
        input.checked = step.targets.includes(target);
        input.addEventListener('change', () => {
          step.targets = input.checked
            ? [...new Set([...step.targets, target])]
            : step.targets.filter((item) => item !== target);
          routineChanged();
        });
        targets.append(l2Field(displayTarget(target), input));
      }
      fields.append(
        targets,
        l2Field(
          'Ljusstyrka (%)',
          l2Input(
            step.brightness,
            (value) => {
              step.brightness = value;
            },
            { type: 'number', min: 0, max: 100 },
          ),
        ),
      );
    }
    if (step.type === 'volume')
      fields.append(
        l2Field(
          'Volym (%)',
          l2Input(
            step.volume * 100,
            (value) => {
              step.volume = value / 100;
            },
            { type: 'number', min: 0, max: 100, step: 'any' },
          ),
        ),
      );
    if ('durationMs' in step) {
      const volume = step.type === 'volume';
      const unit = volume ? 1000 : 60000;
      fields.append(
        l2Field(
          volume
            ? 'Förändringstid (sekunder)'
            : step.type === 'delay'
              ? 'Vänta (minuter)'
              : 'Förändringstid (minuter)',
          l2Input(
            step.durationMs / unit,
            (value) => {
              step.durationMs = Math.round(value * unit);
            },
            {
              type: 'number',
              min: 0,
              max: volume ? 120 : 60,
              step: 'any',
            },
          ),
        ),
      );
      if (volume)
        fields.append(
          node(
            'p',
            'field-help',
            '0 sekunder ändrar direkt. Annars 1–120 sekunder. Manuellt ägd volym kan blockera steget; serverns körningsstatus visar utfallet.',
          ),
        );
    }
    if (step.type === 'playback')
      choose('state', 'Uppspelning', [
        ['playing', 'Spela'],
        ['paused', 'Pausa'],
      ]);
    if (step.type === 'preset')
      choose('preset', 'Preset', [
        ['spotify_dj', 'Spotify DJ'],
        ['optical', 'Optical'],
      ]);
    if (step.type === 'source')
      fields.append(
        l2Field(
          'Exakt källnamn',
          l2Input(step.source, (value) => {
            step.source = value;
          }),
        ),
      );
    if (step.type === 'condition') {
      choose('condition', 'Fortsätt bara om', [
        ['occupied', 'Någon är i rummet'],
        ['home', 'Hemma'],
        ['music_idle', 'Musiken är inaktiv'],
      ]);
      choose('target', 'Spelare (valfri)', [
        ['', 'Ingen särskild spelare'],
        ...musicTargets().map((target) => [target, target]),
      ]);
    }
    row.append(fields);
    list.append(row);
  });
  if (!routineDraft.steps.length)
    list.append(node('li', 'empty-note', 'Lägg till det första steget nedan.'));
}
function routineChanged() {
  routinePreviewRevision += 1;
  l2('routine-preview-summary').textContent =
    'Utkastet behöver förhandsvisas. Inga kommandon skickas vid förhandsvisning.';
  l2('routine-timeline').replaceChildren();
  updateLugn2Controls();
}
function validateRoutine() {
  if (!routineDraft.name.trim()) throw new Error('Ge rutinen ett namn.');
  if (!routineDraft.steps.length) throw new Error('Lägg till minst ett steg.');
  if (routineDraft.steps.length > 32)
    throw new Error('En rutin kan ha högst 32 steg.');
  if (
    routineDraft.steps.reduce(
      (total, step) => total + (step.durationMs ?? 0),
      0,
    ) > 21600000
  )
    throw new Error('Stegens sammanlagda tid får vara högst 6 timmar.');
  if (
    routineDraft.schedule &&
    (!/^\d{2}:\d{2}$/.test(routineDraft.schedule.time) ||
      !routineDraft.schedule.weekdays.length)
  )
    throw new Error('Välj en tid och minst en veckodag.');
  for (const step of routineDraft.steps) {
    if (step.type === 'scene' && !step.sceneId)
      throw new Error('Välj ljusscen för varje scensteg.');
    if (
      step.type === 'light' &&
      (!step.targets.length ||
        !Number.isFinite(step.brightness) ||
        step.brightness < 0 ||
        step.brightness > 100)
    )
      throw new Error('Välj lampor och en ljusstyrka mellan 0 och 100 %.');
    if (
      'durationMs' in step &&
      (!Number.isFinite(step.durationMs) || step.durationMs < 0)
    )
      throw new Error('Ange en giltig tid som är minst 0.');
    if (
      (step.type === 'light' || step.type === 'delay') &&
      step.durationMs > 3600000
    )
      throw new Error('Ett ljus- eller väntesteg får ta högst 60 minuter.');
    if (
      step.type === 'volume' &&
      (step.durationMs > 120000 ||
        (step.durationMs > 0 && step.durationMs < 1000))
    )
      throw new Error(
        'Volymändring måste vara direkt (0 sekunder) eller ta 1–120 sekunder.',
      );
    if (step.type !== 'condition' && 'target' in step && !step.target)
      throw new Error('Välj musikspelare för varje musiksteg.');
    if (step.type === 'source' && !step.source.trim())
      throw new Error('Ange ett exakt källnamn.');
    if (
      step.type === 'volume' &&
      (!Number.isFinite(step.volume) || step.volume < 0 || step.volume > 1)
    )
      throw new Error('Volym måste vara mellan 0 och 100 %.');
  }
  const result = clone(routineDraft);
  for (const step of result.steps)
    if (step.type === 'condition' && !step.target) delete step.target;
  return result;
}
async function l2Request(path, body) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(`${API_ROOT}/${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'X-Lugn-CSRF': csrfToken },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 409) {
        try {
          await fetchOverview();
          render();
        } catch {
          /* Keep the draft if the recovery read also fails. */
        }
        throw new Error(
          'Ändrat på annat håll. Ditt utkast finns kvar. Kasta utkastet och öppna den sparade versionen innan du sparar igen.',
        );
      }
      if (response.status === 401 || response.status === 403)
        throw new Error(
          'Sessionen har gått ut eller ändrats. Logga in igen. Ditt utkast finns kvar.',
        );
      if (response.status === 404 || response.status === 501)
        throw new Error(
          'Funktionen är inte tillgänglig på den här servern ännu. Ditt utkast finns kvar.',
        );
      const details = Array.isArray(result.issues)
        ? result.issues.map((issue) => issue.message).join(' ')
        : null;
      throw new Error(
        details ||
          result.message ||
          'Begäran misslyckades. Ditt utkast finns kvar. Försök igen.',
      );
    }
    return result;
  } catch (error) {
    if (error.name === 'AbortError' || error instanceof TypeError)
      throw new Error(
        'Servern svarar inte. Utfallet är okänt; kontrollera serverstatus innan du försöker igen. Utkastet finns kvar.',
      );
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}
async function l2Mutation(path, body, key) {
  const previous = overview[key];
  const result = await l2Request(path, body);
  const valid =
    typeof result.generation === 'string' &&
    (key === 'routines'
      ? result.version === 1 &&
        Array.isArray(result.definitions) &&
        Array.isArray(result.runs) &&
        Array.isArray(result.next)
      : result.settings?.version === 1 &&
        Array.isArray(result.suggestions) &&
        Array.isArray(result.optical));
  if (!valid)
    throw new Error(
      'Servern tog emot begäran men returnerade ett ogiltigt status. Ditt utkast finns kvar. Hämta aktuell status innan du försöker igen.',
    );
  if (overview[key] === previous || same(overview[key], result))
    overview[key] = result;
  else {
    // Never overwrite a snapshot received while the request was pending with an older response.
    try {
      await fetchOverview();
    } catch {
      throw new Error(
        'Servern tog emot begäran men senaste status kunde inte hämtas. Ditt utkast finns kvar. Kontrollera anslutningen innan du försöker igen.',
      );
    }
  }
  return result;
}
async function l2Operation(key, statusId, work) {
  if (l2Pending.has(key)) return;
  l2Pending.add(key);
  updateLugn2Controls();
  l2(statusId).textContent = 'Väntar på serverns svar…';
  try {
    await work();
  } catch (error) {
    l2(statusId).textContent = error.message;
  } finally {
    l2Pending.delete(key);
    updateLugn2Controls();
  }
}
async function saveRoutine(event) {
  event.preventDefault();
  await l2Operation('routine', 'routine-status', async () => {
    const definition = validateRoutine();
    const saved = await l2Mutation(
      'routines/save',
      {
        definition,
        expectedGeneration: routineGeneration,
      },
      'routines',
    );
    routineDraft = clone(
      saved.definitions.find((item) => item.id === definition.id) ?? definition,
    );
    routineOriginal = clone(routineDraft);
    routineGeneration = saved.generation;
    render();
    l2('routine-delete').hidden = false;
    l2('routine-status').textContent = routineDraft.enabled
      ? 'Sparad och aktiverad. Enhetsläge bekräftas separat.'
      : 'Sparad och avstängd.';
  });
}
async function previewRoutine() {
  if (l2Pending.has('routine-preview')) return;
  const revision = routinePreviewRevision;
  await l2Operation('routine-preview', 'routine-status', async () => {
    const result = await l2Request('routines/preview', {
      definition: validateRoutine(),
    });
    if (revision !== routinePreviewRevision) {
      l2('routine-status').textContent =
        'Utkastet ändrades. Förhandsvisa igen.';
      return;
    }
    if (
      !Array.isArray(result.timeline) ||
      !Array.isArray(result.warnings) ||
      !Number.isFinite(result.durationMs)
    )
      throw new Error('Servern returnerade ett ogiltigt förlopp.');
    l2('routine-timeline').replaceChildren(
      ...result.timeline.map((entry, index) =>
        node(
          'li',
          '',
          `${formatRoutineDuration(entry.atMs)} · ${routineStepLabel(routineDraft.steps[index]) ?? entry.label}`,
        ),
      ),
    );
    l2('routine-preview-summary').textContent =
      `Total tid: ${formatRoutineDuration(result.durationMs)}. ${result.warnings.map(routineWarningLabel).join(' ')}`;
    l2('routine-status').textContent =
      'Förhandsvisning klar. Inga enhetskommandon har skickats.';
  });
}
function routineStepLabel(step) {
  if (!step) return null;
  const target = step.target ? displayMusicTarget(step.target) : '';
  const duration =
    'durationMs' in step && step.durationMs > 0
      ? ` under ${formatRoutineDuration(step.durationMs)}`
      : '';
  switch (step.type) {
    case 'scene':
      return `Välj ${overview.scenes.find((scene) => scene.id === step.sceneId)?.name ?? 'ljusscenen'}`;
    case 'light':
      return `${step.brightness === 0 ? 'Släck' : 'Dimma'} ${step.targets.map(displayTarget).join(', ')}${step.brightness === 0 ? '' : ` till ${step.brightness} %`}${duration}`;
    case 'volume':
      return `Ändra volymen för ${target} till ${Math.round(step.volume * 100)} %${duration}`;
    case 'delay':
      return `Vänta ${formatRoutineDuration(step.durationMs)}`;
    case 'playback':
      return `${step.state === 'playing' ? 'Spela' : 'Pausa'} ${target}`;
    case 'source':
      return `Välj ${step.source} på ${target}`;
    case 'preset':
      return `Välj ${step.preset === 'optical' ? 'Optical' : 'Spotify DJ'} på ${target}`;
    case 'condition':
      return {
        occupied: 'Fortsätt om någon är i rummet',
        home: 'Fortsätt om du är hemma',
        music_idle: `Fortsätt om ${target} inte spelar`,
      }[step.condition];
    default:
      return null;
  }
}
function routineWarningLabel(warning) {
  return (
    {
      'Routine is disabled; enable it explicitly before starting.':
        'Rutinen är avstängd. Aktivera och spara innan du startar.',
      'Europe/Stockholm: missing DST times are skipped; repeated times run once.':
        'Svensk tid: överhoppade klockslag vid sommartid hoppas över; upprepade klockslag körs en gång.',
      'Preview shows requested timing, not device confirmation. Policy and availability are rechecked during execution.':
        'Tiderna visar det planerade förloppet. Enhetsläge och tillåtelse kontrolleras när rutinen körs.',
    }[warning] ?? warning
  );
}
async function deleteRoutine() {
  if (!routineOriginal || !window.confirm(`Radera ”${routineDraft.name}”?`))
    return;
  await l2Operation('routine', 'routines-availability', async () => {
    await l2Mutation(
      'routines/delete',
      {
        id: routineDraft.id,
        expectedGeneration: routineGeneration,
      },
      'routines',
    );
    routineDraft = null;
    routineOriginal = null;
    l2('routine-form').hidden = true;
    render();
    l2('routines-availability').textContent = 'Rutinen är raderad.';
    l2('routine-new').focus();
  });
}
function formatRoutineDuration(ms) {
  return ms < 60000
    ? `${Math.round(ms / 1000)} s`
    : `${Math.round(ms / 6000) / 10} min`;
}
async function routineAction(id, action) {
  await l2Operation(`action:${id}`, 'routines-availability', async () => {
    await l2Mutation(
      'routines/action',
      {
        id,
        action,
        requestId: crypto.randomUUID(),
        ...(action === 'snooze' ? { minutes: 10 } : {}),
      },
      'routines',
    );
    render();
    l2('routines-availability').textContent =
      'Begäran mottagen. Körningsstatus visas från servern; enheternas rapporter bekräftar läget.';
  });
}
const WAKE_DAYS = [
  'Måndag',
  'Tisdag',
  'Onsdag',
  'Torsdag',
  'Fredag',
  'Lördag',
  'Söndag',
];
const wakeDayFormat = new Intl.DateTimeFormat('sv-SE', {
  weekday: 'long',
  day: 'numeric',
  month: 'short',
  timeZone: 'Europe/Stockholm',
});
const wakeClockFormat = new Intl.DateTimeFormat('sv-SE', {
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Stockholm',
});
const WAKE_REASONS = {
  'Condition false: occupied': 'ingen var i rummet',
  'Condition false: home': 'ingen var hemma',
  'Scheduled context unavailable': 'borta eller tomt rum',
  'Human intervention': 'avbruten av en manuell ändring',
  'Cancelled explicitly': 'avbruten',
  'Occurrence skipped': 'överhoppad',
  'Occurrence snoozed': 'snoozad',
  'Clock changed': 'klockan ändrades',
  bedtime_lights_unavailable: 'lamporna svarade inte',
  'Definition changed or disabled': 'inställningarna ändrades',
};
function wakeData() {
  const value = overview?.routines?.bedtime;
  return value && typeof value === 'object' && value.settings ? value : null;
}
function wakeDirty() {
  return wakeDraft !== null && !same(wakeDraft, wakeOriginal);
}
function capitalized(text) {
  return text.replace(/^./, (letter) => letter.toLocaleUpperCase('sv-SE'));
}
function wakeDateLabel(date) {
  const [year, month, day] = date.split('-').map(Number);
  return wakeDayFormat.format(Date.UTC(year, month - 1, day, 12));
}
function fillWakeForm(data) {
  const settings = wakeDraft;
  l2('wake-schedule-enabled').checked = settings.schedule.enabled;
  const days = l2('wake-days');
  if (!days.children.length)
    WAKE_DAYS.forEach((name, index) => {
      const row = node('div', 'wake-day');
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.id = `wake-day-${index}`;
      const label = node('label', '', name);
      label.htmlFor = toggle.id;
      const time = document.createElement('input');
      time.type = 'time';
      time.id = `wake-day-time-${index}`;
      time.setAttribute('aria-label', `Väcktid ${name.toLowerCase()}`);
      row.append(toggle, label, time);
      days.append(row);
    });
  settings.schedule.days.forEach((time, index) => {
    l2(`wake-day-${index}`).checked = time !== null;
    const input = l2(`wake-day-time-${index}`);
    // An unchecked day keeps a suggested time ready for when it is turned on.
    input.value = time ?? (input.value || (index < 5 ? '07:00' : '09:00'));
  });
  l2('wake-mode').value = settings.mode;
  l2('wake-timing').value = settings.light.timing;
  l2('wake-sunrise').value = String(settings.light.sunriseMinutes);
  l2('wake-brightness').value = String(settings.light.brightness);
  l2('wake-temperature').value = String(settings.light.colorTemperature);
  const lights = l2('wake-lights');
  const chosen = new Set(settings.light.targets ?? data.defaultTargets);
  const choices = [...new Set([...data.lightChoices, ...chosen])];
  lights.replaceChildren(node('legend', '', 'Lampor'));
  for (const target of choices) {
    const label = node('label', 'settings-toggle');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = target;
    input.checked = chosen.has(target);
    label.append(input, ` ${displayTarget(target)}`);
    lights.append(label);
  }
  l2('wake-music').checked = settings.music.enabled;
  l2('wake-music-at').value = settings.music.at;
  l2('wake-music-offset').value = String(settings.music.offsetMinutes);
  l2('wake-music-volume').value =
    settings.music.volume === null
      ? ''
      : String(Math.round(settings.music.volume * 100));
  l2('wake-after').checked = settings.after?.enabled !== false;
  l2('wake-after-minutes').value = String(settings.after?.minutes ?? 30);
  l2('wake-occupied').checked = settings.rules.requireOccupied;
  l2('wake-grace').value = String(settings.rules.graceMinutes);
  l2('wake-night').value = String(settings.night.fadeMinutes);
}
function readWakeForm() {
  const data = wakeData();
  if (!data || !wakeOriginal) return;
  const number = (id) => Number(l2(id).value);
  const checked = [...l2('wake-lights').querySelectorAll('input:checked')].map(
    (input) => input.value,
  );
  const volume = l2('wake-music-volume').value.trim();
  wakeDraft = {
    schedule: {
      enabled: l2('wake-schedule-enabled').checked,
      days: WAKE_DAYS.map((_, index) =>
        l2(`wake-day-${index}`).checked
          ? l2(`wake-day-time-${index}`).value || ''
          : null,
      ),
    },
    mode: l2('wake-mode').value,
    light: {
      // The configured default stays implicit so it follows the evening scene.
      targets:
        wakeOriginal.light.targets === null &&
        same([...checked].sort(), [...data.defaultTargets].sort())
          ? null
          : checked,
      brightness: number('wake-brightness'),
      colorTemperature: number('wake-temperature'),
      sunriseMinutes: number('wake-sunrise'),
      timing: l2('wake-timing').value,
    },
    music: {
      enabled: l2('wake-music').checked,
      at: l2('wake-music-at').value,
      offsetMinutes: number('wake-music-offset'),
      volume: volume === '' ? null : Number(volume) / 100,
    },
    after: {
      enabled: l2('wake-after').checked,
      minutes: number('wake-after-minutes'),
    },
    rules: {
      requireOccupied: l2('wake-occupied').checked,
      graceMinutes: number('wake-grace'),
    },
    night: { fadeMinutes: number('wake-night') },
  };
  renderWake();
}
function wakeProblem(settings) {
  const whole = (value, min, max) =>
    Number.isInteger(value) && value >= min && value <= max;
  if (settings.schedule.days.some((time) => time === ''))
    return 'Ange en tid för varje vald dag.';
  if (settings.light.targets && !settings.light.targets.length)
    return 'Välj minst en lampa.';
  if (!whole(settings.light.sunriseMinutes, 0, 60))
    return 'Soluppgången ska vara 0–60 minuter.';
  if (!whole(settings.light.brightness, 1, 100))
    return 'Ljusstyrkan ska vara 1–100 %.';
  if (!whole(settings.light.colorTemperature, 2000, 6500))
    return 'Färgtemperaturen ska vara 2000–6500 K.';
  if (!whole(settings.music.offsetMinutes, 0, 30))
    return 'Musiken kan starta 0–30 minuter efter väcktiden.';
  if (
    settings.music.volume !== null &&
    !(settings.music.volume >= 0.02 && settings.music.volume <= 1)
  )
    return 'Volymen ska vara 2–100 % eller tom.';
  if (!whole(settings.after.minutes, 0, 120))
    return 'Dynamisk kan komma tillbaka 0–120 minuter efter väcktiden.';
  if (!whole(settings.rules.graceMinutes, 0, 30))
    return 'Sen start kan vara 0–30 minuter.';
  if (!whole(settings.night.fadeMinutes, 0, 60))
    return 'Godnatt kan släcka på 0–60 minuter.';
  return null;
}
function wakeSummary(settings) {
  const days = settings.schedule.days
    .map((time, index) =>
      time ? `${WAKE_DAYS[index].slice(0, 3).toLowerCase()} ${time}` : '',
    )
    .filter(Boolean);
  const schedule = settings.schedule.enabled
    ? days.length
      ? `Schema: ${days.join(', ')}.`
      : 'Schemat är på men ingen dag är vald.'
    : 'Schemat är avstängt; Godnatt kan fortfarande planera en morgon.';
  const light =
    settings.mode === 'button'
      ? 'Vid väcktiden visas God morgon-knappen i en timme; inget tänds förrän du trycker.'
      : settings.light.timing === 'reach'
        ? `Ljuset börjar ${settings.light.sunriseMinutes} min före väcktiden och når ${settings.light.brightness} % (${settings.light.colorTemperature} K) vid väcktiden.`
        : `Ljuset börjar vid väcktiden och når ${settings.light.brightness} % (${settings.light.colorTemperature} K) efter ${settings.light.sunriseMinutes} min.`;
  const music = !settings.music.enabled
    ? 'Ingen musik.'
    : settings.music.at === 'sunrise'
      ? 'Musiken startar när ljuset börjar.'
      : `Musiken startar ${settings.music.offsetMinutes ? `${settings.music.offsetMinutes} min efter` : 'vid'} väcktiden${settings.music.volume === null ? '' : ` på ${Math.round(settings.music.volume * 100)} %`}.`;
  const after =
    settings.after?.enabled === false
      ? 'Ljuset stannar tills du väljer en scen.'
      : `Rummet går tillbaka till Dynamisk ${settings.after?.minutes ? `${settings.after.minutes} min efter` : 'vid'} väcktiden.`;
  return `${schedule} ${light} ${music} ${after}`;
}
function renderWake() {
  const data = wakeData();
  const available =
    !!data && typeof overview?.routines?.generation === 'string';
  l2('wake-form').hidden = !available;
  l2('wake-skip').hidden = true;
  l2('wake-skips').replaceChildren();
  l2('wake-last').textContent = '';
  if (!available) {
    l2('wake-next').textContent =
      'Väckning är inte tillgänglig på den här servern ännu.';
    return;
  }
  const original = clone(data.settings);
  delete original.skipDates;
  const dirty = wakeDirty();
  wakeOriginal = original;
  if (!dirty) {
    wakeDraft = clone(original);
    if (!l2('wake-form').contains(document.activeElement)) fillWakeForm(data);
  }
  const plan = data.plan;
  const upcoming = data.upcoming;
  if (plan) {
    const wakeAt = plan.wakeAt ?? plan.at;
    l2('wake-next').textContent =
      `Nästa väckning: ${capitalized(wakeDayFormat.format(wakeAt))} kl. ${plan.time}${
        plan.mode === 'button'
          ? ' · God morgon-knappen visas'
          : wakeAt > plan.at
            ? ` · ljuset börjar ${wakeClockFormat.format(plan.at)}`
            : ' · ljuset börjar då'
      }${plan.music ? ' · musik' : ''}${plan.source === 'once' ? ' · engångsval från Godnatt' : ''}.`;
  } else if (upcoming) {
    l2('wake-next').textContent =
      `Nästa väckning: ${capitalized(wakeDayFormat.format(upcoming.wakeAt))} kl. ${upcoming.time}.`;
  } else
    l2('wake-next').textContent = data.settings.schedule.enabled
      ? 'Ingen väckning de närmaste dagarna.'
      : 'Ingen väckning planerad. Slå på schemat nedan eller välj Godnatt på Hubben.';
  l2('wake-skip').hidden = !(plan || upcoming);
  l2('wake-skip').disabled = overviewStale || l2Pending.has('wake-action');
  for (const date of data.settings.skipDates) {
    const item = node('li', '', `Hoppar över ${wakeDateLabel(date)}`);
    const undo = l2Button(
      'Ångra',
      () => void wakeAction('unskip', date),
      overviewStale || l2Pending.has('wake-action'),
    );
    undo.setAttribute('aria-label', `Väck ändå ${wakeDateLabel(date)}`);
    item.append(' ', undo);
    l2('wake-skips').append(item);
  }
  const last = data.lastWake;
  if (last)
    l2('wake-last').textContent =
      `Senaste väckning ${routineDateFormat.format(last.startedAt)}: ${
        {
          running: 'pågår',
          completed: 'klar',
          cancelled: 'stoppad',
          failed: 'misslyckades',
        }[last.status] ?? last.status
      }${last.reason ? ` – ${WAKE_REASONS[last.reason] ?? last.reason}` : ''}${
        last.warnings.length
          ? ` (${last.warnings.length} ${last.warnings.length === 1 ? 'varning' : 'varningar'})`
          : ''
      }.`;
  const problem = wakeProblem(wakeDraft);
  l2('wake-summary').textContent = problem ?? wakeSummary(wakeDraft);
  l2('wake-summary').classList.toggle('wake-problem', !!problem);
  l2('wake-music-fields').hidden = !wakeDraft.music.enabled;
  l2('wake-music-offset').disabled = wakeDraft.music.at !== 'wake';
  const busy = l2Pending.has('wake');
  l2('wake-fields').disabled = busy;
  l2('wake-save').disabled = overviewStale || busy || !wakeDirty() || !!problem;
  l2('wake-reset').disabled = busy || !wakeDirty();
  if (busy) l2('wake-save').setAttribute('aria-busy', 'true');
  else l2('wake-save').removeAttribute('aria-busy');
}
async function wakeAction(action, date) {
  await l2Operation('wake-action', 'wake-form-status', async () => {
    await l2Mutation(
      'routines/bedtime',
      {
        action,
        ...(date ? { date } : {}),
        expectedGeneration: overview.routines.generation,
        requestId: crypto.randomUUID(),
      },
      'routines',
    );
    render();
    l2('wake-form-status').textContent =
      action === 'skip'
        ? 'Hoppar över nästa väckning.'
        : 'Väckningen är tillbaka.';
  });
}
async function saveWake(event) {
  event.preventDefault();
  readWakeForm();
  const problem = wakeProblem(wakeDraft);
  if (problem) {
    l2('wake-form-status').textContent = problem;
    return;
  }
  await l2Operation('wake', 'wake-form-status', async () => {
    await l2Mutation(
      'routines/bedtime',
      {
        action: 'settings',
        settings: wakeDraft,
        expectedGeneration: overview.routines.generation,
        requestId: crypto.randomUUID(),
      },
      'routines',
    );
    wakeDraft = null;
    render();
    l2('wake-form-status').textContent = 'Sparat. Gäller på Hubbarna och här.';
  });
}
function initializeWake() {
  l2('wake-form').addEventListener('input', readWakeForm);
  l2('wake-form').addEventListener('change', readWakeForm);
  l2('wake-form').addEventListener('submit', saveWake);
  l2('wake-reset').addEventListener('click', () => {
    wakeDraft = null;
    l2('wake-form-status').textContent = '';
    renderWake();
    const data = wakeData();
    if (data) fillWakeForm(data);
  });
  l2('wake-skip').addEventListener('click', () => void wakeAction('skip'));
}
function renderRoutines() {
  const data = overview.routines;
  const available =
    data?.version === 1 &&
    typeof data.generation === 'string' &&
    Array.isArray(data.definitions) &&
    Array.isArray(data.runs) &&
    Array.isArray(data.next);
  l2('routines-availability').textContent = available
    ? 'Sparade rutiner. Nya rutiner och mallar är avstängda från början.'
    : 'Rutiner är inte tillgängliga på den här servern ännu. Befintliga ljus- och musikkontroller fungerar som vanligt.';
  for (const id of ['routine-new', 'routine-night', 'routine-morning'])
    l2(id).disabled = !available || overviewStale || l2Pending.has('routine');
  l2('routine-list').replaceChildren();
  l2('routine-runs').replaceChildren();
  if (!available) {
    l2('next-routine').textContent = 'Rutinstatus är inte tillgängligt ännu.';
    return;
  }
  const upcoming = data.next.slice().sort((a, b) => a.at - b.at)[0];
  l2('next-routine').textContent = upcoming
    ? `${data.definitions.find((item) => item.id === upcoming.routineId)?.name ?? 'Rutin'} · ${routineDateFormat.format(upcoming.at)} i Stockholm`
    : 'Ingen schemalagd rutin väntar. Du väljer när rummet ska förändras.';
  if (!data.definitions.length)
    l2('routine-list').append(
      node(
        'p',
        'empty-note',
        'Skapa en egen rutin eller börja med en avstängd mall.',
      ),
    );
  for (const definition of data.definitions) {
    const row = node('article', 'routine-row');
    const copy = node('div');
    copy.append(
      node('h3', '', definition.name),
      node(
        'p',
        'field-help',
        `${definition.enabled ? 'Aktiverad' : 'Avstängd'} · ${definition.steps.length} steg${definition.schedule ? ` · ${definition.schedule.time} Stockholm` : ' · startas manuellt'}`,
      ),
    );
    const actions = node('div', 'inline-actions');
    const disabled = overviewStale || l2Pending.has(`action:${definition.id}`);
    const edit = l2Button(
      'Redigera',
      () => openRoutine(definition),
      l2Pending.has('routine'),
    );
    edit.setAttribute('aria-label', `Redigera ${definition.name}`);
    actions.append(edit);
    actions.append(
      l2Button(
        'Starta',
        () => routineAction(definition.id, 'start'),
        disabled || !definition.enabled,
      ),
    );
    if (data.next.some((item) => item.routineId === definition.id)) {
      actions.append(
        l2Button(
          'Snooza 10 min',
          () => routineAction(definition.id, 'snooze'),
          disabled,
        ),
        l2Button(
          'Hoppa över nästa',
          () => routineAction(definition.id, 'skip'),
          disabled,
        ),
      );
    }
    for (const button of actions.children) {
      button.dataset.focusKey = `routine:${definition.id}:${button.textContent}`;
      button.dataset.l2Pending =
        button.textContent === 'Redigera'
          ? 'routine'
          : `action:${definition.id}`;
      button.dataset.l2Unavailable = String(
        button.textContent === 'Starta' && !definition.enabled,
      );
    }
    row.append(copy, actions);
    l2('routine-list').append(row);
  }
  const statusNames = {
    running: 'Pågår',
    completed: 'Slutförd',
    cancelled: 'Avbruten',
    failed: 'Misslyckad',
  };
  for (const run of data.runs) {
    const row = node('article', 'run-row');
    row.append(
      node(
        'h3',
        '',
        data.definitions.find((item) => item.id === run.routineId)?.name ??
          run.routineId,
      ),
      node(
        'p',
        '',
        `${statusNames[run.status] ?? run.status}${run.status === 'running' || run.status === 'failed' ? ` · steg ${run.stepIndex + 1}` : ''}${run.reason ? ` · ${run.reason}` : ''}`,
      ),
    );
    if (run.status === 'running') {
      const cancel = l2Button(
        'Avbryt körning',
        () => routineAction(run.routineId, 'cancel'),
        overviewStale || l2Pending.has(`action:${run.routineId}`),
      );
      cancel.dataset.focusKey = `run:${run.id}:cancel`;
      cancel.dataset.l2Pending = `action:${run.routineId}`;
      cancel.dataset.l2Unavailable = 'false';
      row.append(cancel);
    }
    l2('routine-runs').append(row);
  }
  // A clean editor may track a new generation; a dirty editor retains its original concurrency token.
  if (routineDraft && !routineDirty() && !l2Pending.has('routine')) {
    const latest = data.definitions.find((item) => item.id === routineDraft.id);
    if (
      latest &&
      (!same(latest, routineDraft) || routineGeneration !== data.generation)
    ) {
      routineOriginal = clone(latest);
      routineDraft = clone(latest);
      routineGeneration = data.generation;
      fillRoutineForm();
    }
  }
}
function fillIntelligence() {
  const data = overview.intelligence;
  intelligenceDraft = clone(data.settings);
  intelligenceOriginal = clone(data.settings);
  intelligenceGeneration = data.generation;
  const settings = intelligenceDraft;
  l2('intelligence-optical-enabled').checked = settings.optical.enabled;
  l2('intelligence-mode').value = settings.optical.mode;
  const fillSelect = (id, options, value) => {
    const select = l2(id);
    select.replaceChildren(node('option', '', 'Välj…'));
    select.firstElementChild.value = '';
    const values = [...new Set([...options, ...(value ? [value] : [])])];
    for (const item of values) {
      const option = node('option', '', item);
      option.value = item;
      select.append(option);
    }
    select.value = value ?? '';
  };
  fillSelect(
    'intelligence-device',
    Object.keys(overview.state?.computer?.devices ?? {}),
    settings.optical.deviceId,
  );
  fillSelect('intelligence-target', musicTargets(), settings.optical.target);
  l2('intelligence-source').value = settings.optical.source ?? '';
  const sources = [
    ...new Set(
      Object.values(overview.state?.music?.devices ?? {}).flatMap(
        (device) => device.allowedSources ?? [],
      ),
    ),
  ];
  l2('intelligence-sources').replaceChildren(
    ...sources.map((source) => {
      const option = node('option');
      option.value = source;
      return option;
    }),
  );
  l2('intelligence-stability').value = settings.optical.stabilityMs / 1000;
  l2('intelligence-optical-cooldown').value =
    settings.optical.cooldownMs / 60000;
  l2('intelligence-activities').value =
    settings.optical.allowedActivities.join(', ');
  l2('intelligence-suggestions-enabled').checked = settings.suggestions.enabled;
  l2('intelligence-suggestions-cooldown').value =
    settings.suggestions.cooldownMs / 60000;
  mappingDraft = Object.entries(settings.suggestions.sceneMappings).map(
    ([activity, scene]) => ({ activity, scene }),
  );
  renderMappings();
}
function renderMappings() {
  l2('intelligence-mappings').replaceChildren();
  mappingDraft.forEach((mapping, index) => {
    const row = node('div', 'mapping-row');
    const input = node('input');
    input.value = mapping.activity;
    input.required = true;
    input.placeholder = 'Aktivitet, till exempel gaming';
    input.addEventListener('input', () => {
      mapping.activity = input.value;
      intelligenceChanged();
    });
    row.append(
      l2Field('Rapporterad aktivitet', input),
      l2Field(
        'Ljusscen',
        l2Select(
          sceneOptions(),
          mapping.scene,
          (value) => {
            mapping.scene = value;
            intelligenceChanged();
          },
          'Ljusscen för aktiviteten',
        ),
      ),
      l2Button('Ta bort koppling', () => {
        mappingDraft.splice(index, 1);
        renderMappings();
        intelligenceChanged();
        l2('intelligence-add-mapping').focus();
      }),
    );
    l2('intelligence-mappings').append(row);
  });
}
function readIntelligenceForm() {
  if (!intelligenceDraft) return;
  const optical = intelligenceDraft.optical;
  optical.enabled = l2('intelligence-optical-enabled').checked;
  optical.mode = l2('intelligence-mode').value;
  optical.deviceId = l2('intelligence-device').value || null;
  optical.target = l2('intelligence-target').value || null;
  optical.source = l2('intelligence-source').value.trim() || null;
  optical.stabilityMs = Math.round(
    l2('intelligence-stability').valueAsNumber * 1000,
  );
  optical.cooldownMs = Math.round(
    l2('intelligence-optical-cooldown').valueAsNumber * 60000,
  );
  optical.allowedActivities = [
    ...new Set(
      l2('intelligence-activities')
        .value.split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  optical.respectManual = true;
  intelligenceDraft.suggestions.enabled = l2(
    'intelligence-suggestions-enabled',
  ).checked;
  intelligenceDraft.suggestions.cooldownMs = Math.round(
    l2('intelligence-suggestions-cooldown').valueAsNumber * 60000,
  );
  intelligenceChanged();
}
function intelligenceChanged() {
  intelligenceDraft.suggestions.sceneMappings = Object.fromEntries(
    mappingDraft.map(({ activity, scene }) => [activity.trim(), scene]),
  );
  l2('intelligence-status').textContent = intelligenceDirty()
    ? 'Osparade ändringar. Sparade regler gäller tills du sparar.'
    : 'Inga osparade ändringar.';
  updateLugn2Controls();
}
async function saveIntelligence(event) {
  event.preventDefault();
  await l2Operation('intelligence', 'intelligence-status', async () => {
    readIntelligenceForm();
    const settings = clone(intelligenceDraft);
    if (
      !Number.isInteger(settings.optical.stabilityMs) ||
      settings.optical.stabilityMs < 1000 ||
      settings.optical.stabilityMs > 300000 ||
      [settings.optical.cooldownMs, settings.suggestions.cooldownMs].some(
        (value) => !Number.isInteger(value) || value < 1000 || value > 86400000,
      )
    )
      throw new Error(
        'Stabil aktivitet måste vara 1–300 sekunder. Pausen mellan beslut eller förslag måste vara 1 sekund–24 timmar.',
      );
    if (
      settings.optical.enabled &&
      (!settings.optical.deviceId ||
        !settings.optical.target ||
        !settings.optical.source ||
        !settings.optical.allowedActivities.length)
    )
      throw new Error(
        'Välj dator, spelare, exakt källa och tillåtna aktiviteter innan du aktiverar Optical.',
      );
    const activities = new Set([
      'gaming',
      'video',
      'music',
      'desktop',
      'idle',
      'unknown',
    ]);
    if (
      settings.optical.allowedActivities.some(
        (activity) => !activities.has(activity),
      ) ||
      mappingDraft.some((mapping) => !activities.has(mapping.activity.trim()))
    )
      throw new Error(
        'Välj en rapporterad aktivitet: gaming, video, music, desktop, idle eller unknown.',
      );
    if (
      mappingDraft.some(
        (mapping) => !mapping.activity.trim() || !mapping.scene,
      ) ||
      new Set(mappingDraft.map((mapping) => mapping.activity.trim())).size !==
        mappingDraft.length
    )
      throw new Error(
        'Varje scenkoppling behöver en unik aktivitet och en ljusscen.',
      );
    const saved = await l2Mutation(
      'intelligence/settings',
      {
        settings,
        expectedGeneration: intelligenceGeneration,
      },
      'intelligence',
    );
    intelligenceDraft = clone(saved.settings);
    intelligenceOriginal = clone(saved.settings);
    intelligenceGeneration = saved.generation;
    render();
    l2('intelligence-status').textContent =
      'Inställningarna är sparade. Serverns beslut visas ovan.';
  });
}
async function suggestionAction(id, action) {
  await l2Operation(
    `suggestion:${id}`,
    'intelligence-availability',
    async () => {
      await l2Mutation(
        'intelligence/suggestion',
        { id, action },
        'intelligence',
      );
      render();
      l2('intelligence-availability').textContent =
        action === 'accept'
          ? 'Begäran mottagen. Servern kontrollerar tillgänglighet och gällande regler; enhetens rapport bekräftar läget.'
          : 'Förslaget har hanterats. Servern avgör när ett nytt förslag kan visas.';
    },
  );
}
function renderIntelligence() {
  const data = overview.intelligence;
  const available =
    data?.settings?.version === 1 &&
    typeof data.generation === 'string' &&
    data.settings.optical &&
    data.settings.suggestions &&
    Array.isArray(data.suggestions) &&
    Array.isArray(data.optical);
  l2('intelligence-form').hidden = !available;
  l2('intelligence-availability').textContent = available
    ? 'Optical och förslag är frivilliga. Inget nytt aktiveras utan ditt sparade val.'
    : 'Intelligensinställningar är inte tillgängliga på den här servern ännu.';
  l2('intelligence-suggestions').replaceChildren();
  l2('optical-decisions').replaceChildren();
  l2('optical-evidence').hidden = !available;
  if (!available) return;
  if (
    !intelligenceDraft ||
    (!intelligenceDirty() &&
      intelligenceGeneration !== data.generation &&
      !l2Pending.has('intelligence'))
  )
    fillIntelligence();
  if (!data.suggestions.length)
    l2('intelligence-suggestions').append(
      node(
        'p',
        'empty-note',
        'Inga aktuella förslag. Bara konfigurerade scenkopplingar kan ge scenförslag.',
      ),
    );
  for (const suggestion of data.suggestions) {
    const row = node('article', 'suggestion-row');
    row.append(
      node('h3', '', suggestion.title),
      node('p', '', suggestion.reason),
      node(
        'p',
        'field-help',
        `Dator: ${suggestion.deviceId ?? 'okänd'}${suggestion.target ? ` · spelare: ${suggestion.target}` : ''}${suggestion.source ? ` · källa: ${suggestion.source}` : ''}`,
      ),
    );
    const actions = node('div', 'inline-actions');
    for (const [label, action] of [
      ['Acceptera', 'accept'],
      ['Avvisa', 'reject'],
      ['Stäng förslaget', 'dismiss'],
    ])
      actions.append(
        l2Button(
          label,
          () => suggestionAction(suggestion.id, action),
          overviewStale || l2Pending.has(`suggestion:${suggestion.id}`),
        ),
      );
    for (const button of actions.children) {
      button.dataset.focusKey = `suggestion:${suggestion.id}:${button.textContent}`;
      button.dataset.l2Pending = `suggestion:${suggestion.id}`;
      button.dataset.l2Unavailable = 'false';
    }
    row.append(actions);
    l2('intelligence-suggestions').append(row);
  }
  if (!data.optical.length)
    l2('optical-decisions').append(
      node(
        'p',
        'field-help',
        'Inget Optical-beslut är rapporterat. Uppspelning från PipeWire bevisar inte att ljud hörs.',
      ),
    );
  for (const decision of data.optical) {
    const row = node('div', 'evidence-row');
    row.append(
      node(
        'p',
        '',
        `${decision.deviceId ?? 'Dator'} · ${decision.status ?? decision.state ?? 'Bedömning'}${decision.reason ? ` · ${decision.reason}` : ''}`,
      ),
    );
    const details = node('details');
    details.append(
      node('summary', '', 'Serverns underlag'),
      node('pre', 'evidence-data', JSON.stringify(decision, null, 2)),
    );
    row.append(details);
    l2('optical-decisions').append(row);
  }
}
function updateLugn2Controls() {
  l2('routine-add').disabled =
    !routineDraft ||
    routineDraft.steps.length >= 32 ||
    l2Pending.has('routine');
  for (const button of document.querySelectorAll('[data-l2-pending]')) {
    button.disabled =
      overviewStale ||
      button.dataset.l2Unavailable === 'true' ||
      l2Pending.has(button.dataset.l2Pending);
  }
  const routinesAvailable =
    overview?.routines?.version === 1 &&
    typeof overview.routines.generation === 'string';
  l2('routine-fields').disabled = l2Pending.has('routine');
  l2('routine-save').disabled =
    !routinesAvailable ||
    overviewStale ||
    !routineDirty() ||
    l2Pending.has('routine');
  if (l2Pending.has('routine'))
    l2('routine-save').setAttribute('aria-busy', 'true');
  else l2('routine-save').removeAttribute('aria-busy');
  l2('routine-delete').disabled =
    !routinesAvailable || overviewStale || l2Pending.has('routine');
  l2('routine-preview').disabled =
    !routinesAvailable ||
    overviewStale ||
    l2Pending.has('routine-preview') ||
    l2Pending.has('routine');
  if (l2Pending.has('routine-preview'))
    l2('routine-preview').setAttribute('aria-busy', 'true');
  else l2('routine-preview').removeAttribute('aria-busy');
  l2('intelligence-fields').disabled = l2Pending.has('intelligence');
  l2('intelligence-save').disabled =
    !overview?.intelligence ||
    overviewStale ||
    !intelligenceDirty() ||
    l2Pending.has('intelligence');
  if (l2Pending.has('intelligence'))
    l2('intelligence-save').setAttribute('aria-busy', 'true');
  else l2('intelligence-save').removeAttribute('aria-busy');
}
function renderLugn2() {
  l2('snapshot-notice').hidden = !overviewStale;
  l2('snapshot-notice').textContent =
    'Anslutningen är osäker. Senast kända värden visas. Nya rutiner och intelligensändringar väntar tills kontakten är återställd.';
  l2('system-snapshot').textContent =
    `Tillståndsrevision ${overview.state.revision}. ${overviewStale ? 'Inaktuellt tillstånd.' : 'Senaste mottagna serverstatus.'}`;
  renderRoutines();
  renderWake();
  renderIntelligence();
  updateLugn2Controls();
}

function settingsElement(id) {
  return document.getElementById(`settings-${id}`);
}
function volumeSettingsDirty() {
  return (
    volumeSettingsDraft !== null &&
    JSON.stringify(volumeSettingsDraft) !==
      JSON.stringify(volumeSettingsOriginal)
  );
}
function volumePercent(value) {
  return value === null ? 'okänd' : `${Math.round(value * 1000) / 10} %`;
}
function volumeOffset(value) {
  return `${Math.round(value * 1000) / 10} pp`;
}
function volumeOwner(owner) {
  return { manual: 'manuell', lugn: 'Lugn', none: 'ingen' }[owner] ?? 'okänd';
}
function settingsMinute(value) {
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}
function settingsTime(minute) {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}
function renderMusicSettings() {
  const available =
    overview.musicSettingsEnabled &&
    Object.keys(overview.state?.music?.devices ?? {}).length > 0;
  document.getElementById('music-settings-section').hidden = !available;
  if (!available) return;
  const targets = Object.keys(overview.state.music.devices);
  const select = settingsElement('preview-target');
  if (
    Array.from(select.options)
      .map((option) => option.value)
      .join() !== targets.join()
  ) {
    select.replaceChildren(
      ...targets.map((target) => {
        const option = document.createElement('option');
        option.value = target;
        option.textContent = target;
        return option;
      }),
    );
  }
  const target = select.value;
  const policy = overview.musicVolumePolicies?.[target];
  const current =
    !overviewStale &&
    overview.musicObservationTrust?.[target] !== false &&
    overview.state.music.devices[target]?.availability === 'available' &&
    (overview.health?.integrations?.home_assistant === undefined ||
      overview.health.integrations.home_assistant === 'connected');
  document.getElementById('music-settings-current').textContent = policy
    ? `${current ? 'Nu' : 'Senast rapporterat'} · Rapporterad volym ${volumePercent(overview.state.music.devices[target].observed.volume)} · Läge: ${policy.mode === 'manual' ? 'Manuellt' : 'Auto'} · Sparad Auto-bas ${volumePercent(policy.configuredBaseline ?? policy.baseline)} · Manuell referens ${volumePercent(policy.manualReference ?? null)} · Dygn ${volumeOffset(policy.dailyOffset)} · Personer ${volumeOffset(policy.personOffset)} · Optical ${volumeOffset(policy.sourceOffset ?? 0)} · Automatiskt mål ${volumePercent(policy.target)} · Aktivt mål ${volumePercent(policy.effectiveTarget ?? null)} · ${settingsVolumeReason(policy.activityReason)}`
    : 'Väntar på volympolicy.';
  if (
    !volumeSettingsDraft ||
    (!volumeSettingsBusy &&
      !volumeSettingsDirty() &&
      JSON.stringify(volumeSettingsOriginal) !==
        JSON.stringify(overview.musicSettings))
  ) {
    volumeSettingsOriginal = structuredClone(overview.musicSettings);
    volumeSettingsDraft = structuredClone(volumeSettingsOriginal);
    fillMusicSettings();
  }
}
function fillMusicSettings() {
  settingsElement('enabled').checked = volumeSettingsDraft.enabled;
  settingsElement('passive-reduction').checked =
    volumeSettingsDraft.passiveMultiPersonReductionEnabled === true;
  const bases = settingsElement('auto-bases');
  bases.replaceChildren();
  for (const target of Object.keys(overview.state.music.devices)) {
    const label = document.createElement('label');
    label.textContent = `${target} · Auto-bas (%)`;
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.max = '100';
    input.step = '0.1';
    input.required = true;
    input.value =
      Math.round(
        (volumeSettingsDraft.autoBaseVolumes?.[target] ?? 0.3) * 1000,
      ) / 10;
    input.addEventListener('input', () => {
      volumeSettingsDraft.autoBaseVolumes ??= {};
      volumeSettingsDraft.autoBaseVolumes[target] = Number.isFinite(
        input.valueAsNumber,
      )
        ? input.valueAsNumber / 100
        : null;
      updateVolumeSettingsStatus();
    });
    label.append(input);
    bases.append(label);
  }
  for (const [id, key] of [
    ['person', 'personOffset'],
    ['minimum', 'minimum'],
    ['maximum', 'maximum'],
  ])
    settingsElement(id).value =
      Math.round(volumeSettingsDraft[key] * 1000) / 10;
  fillOpticalOffsets();
  renderVolumePoints();
  updateVolumeSettingsStatus();
}
function fillOpticalOffsets() {
  const container = settingsElement('optical-offsets');
  container.replaceChildren();
  for (const [target, device] of Object.entries(overview.state.music.devices)) {
    const saved = volumeSettingsDraft.opticalOffsets?.[target];
    const sources = [
      ...new Set([
        ...(device.allowedSources ?? []),
        ...(saved?.source ? [saved.source] : []),
      ]),
    ];
    const group = document.createElement('div');
    group.className = 'settings-grid optical-offset-row';
    group.dataset.target = target;
    const toggleLabel = document.createElement('label');
    toggleLabel.className = 'settings-toggle';
    const enabled = document.createElement('input');
    enabled.type = 'checkbox';
    enabled.checked = saved?.enabled === true;
    enabled.setAttribute('aria-describedby', 'settings-optical-help');
    toggleLabel.append(enabled);
    const toggleText = document.createElement('span');
    toggleText.textContent = `Kompensera Optical · ${target}`;
    toggleLabel.append(toggleText);
    const sourceLabel = document.createElement('label');
    sourceLabel.textContent = 'Optical-ingång';
    const source = document.createElement('select');
    source.setAttribute('aria-label', `Optical-ingång för ${target}`);
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Välj ingång';
    source.append(placeholder);
    for (const name of sources) {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = name;
      source.append(option);
    }
    source.value =
      saved?.source ??
      sources.find((name) => /^optical(?: in)?$/i.test(name)) ??
      '';
    sourceLabel.append(source);
    const offsetLabel = document.createElement('label');
    offsetLabel.textContent = 'Tillägg på Optical (procentenheter)';
    const offset = document.createElement('input');
    offset.type = 'number';
    offset.min = '0';
    offset.max = '20';
    offset.step = '0.1';
    offset.required = true;
    offset.value = Math.round((saved?.offset ?? 0.07) * 1000) / 10;
    offset.setAttribute(
      'aria-label',
      `Optical-tillägg för ${target} (procentenheter)`,
    );
    offsetLabel.append(offset);
    const sync = () => {
      enabled.disabled = !source.value;
      offset.disabled = !source.value;
    };
    const update = () => {
      sync();
      if (!source.value) {
        enabled.checked = false;
        if (volumeSettingsDraft.opticalOffsets)
          delete volumeSettingsDraft.opticalOffsets[target];
      } else {
        volumeSettingsDraft.opticalOffsets ??= {};
        volumeSettingsDraft.opticalOffsets[target] = {
          enabled: enabled.checked,
          source: source.value,
          offset: Number.isFinite(offset.valueAsNumber)
            ? offset.valueAsNumber / 100
            : null,
        };
      }
      updateVolumeSettingsStatus();
    };
    enabled.addEventListener('change', update);
    source.addEventListener('change', update);
    offset.addEventListener('input', update);
    sync();
    group.append(toggleLabel, sourceLabel, offsetLabel);
    container.append(group);
  }
}
function settingsVolumeReason(reason) {
  return (
    {
      active: 'Auto styr volymen',
      manual_hold:
        'Manuellt läge · välj Auto för att lämna tillbaka styrningen',
      automation_disabled: 'Volymautomatiken är av',
      presence_unknown: 'Volymstyrningen väntar på närvaro',
      person_count_unknown:
        'Manuellt läge · personsänkningen väntar på antal personer',
      confirmed_empty: 'Volymstyrningen väntar · rummet tomt',
      home_away: 'Volymstyrningen väntar · borta',
      fade_active: 'Volymen tonas',
      volume_unavailable: 'Inväntar tillförlitlig spelarvolym',
    }[reason] ?? 'Inväntar volymstatus'
  );
}
function renderVolumePoints() {
  const container = settingsElement('points');
  container.replaceChildren();
  volumeSettingsDraft.dailyCurve.forEach((point, index, points) => {
    const row = document.createElement('div');
    row.className = 'settings-point';
    const timeLabel = document.createElement('label');
    timeLabel.textContent = `Tidpunkt ${index + 1}`;
    const time = document.createElement('input');
    time.type = index === points.length - 1 ? 'text' : 'time';
    time.value = settingsTime(point.minute);
    time.required = true;
    time.disabled = index === 0 || index === points.length - 1;
    timeLabel.append(time);
    const numberLabel = document.createElement('label');
    numberLabel.textContent = 'Tillägg (pp)';
    const number = document.createElement('input');
    number.type = 'number';
    number.min = '-100';
    number.max = '100';
    number.step = '0.1';
    number.required = true;
    number.value = Math.round(point.offset * 1000) / 10;
    numberLabel.append(number);
    const sliderLabel = document.createElement('label');
    sliderLabel.className = 'settings-point-slider';

    const sliderLabelText = document.createElement('span');
    sliderLabelText.textContent = `Justera tillägg vid ${settingsTime(point.minute)}`;
    sliderLabel.append(sliderLabelText);

    const sliderId = `settings-point-slider-${index}`;
    const slider = document.createElement('input');
    slider.id = sliderId;
    slider.type = 'range';
    slider.min = '-100';
    slider.max = '100';
    slider.step = '0.1';
    slider.value = number.value;
    slider.setAttribute('aria-valuetext', `${slider.value} procentenheter`);

    sliderLabel.append(slider);
    function changeOffset(value) {
      point.offset = Number.isFinite(value) ? value / 100 : null;
      if (index === 0 || index === points.length - 1) {
        points[0].offset = point.offset;
        points.at(-1).offset = point.offset;
        for (const endpoint of [
          container.firstElementChild,
          container.lastElementChild,
        ]) {
          if (!endpoint) continue;
          endpoint.querySelector('input[type=number]').value = Number.isFinite(
            value,
          )
            ? value
            : '';
          const endSlider = endpoint.querySelector('input[type=range]');
          endSlider.value = Number.isFinite(value) ? value : 0;
          endSlider.setAttribute(
            'aria-valuetext',
            `${endSlider.value} procentenheter`,
          );
        }
      }
      slider.setAttribute('aria-valuetext', `${slider.value} procentenheter`);
      updateVolumeSettingsStatus();
    }
    number.addEventListener('input', () => {
      slider.value = number.value;
      slider.setAttribute('aria-valuetext', `${slider.value} procentenheter`);
      changeOffset(number.valueAsNumber);
    });
    slider.addEventListener('input', () => {
      number.value = slider.value;
      slider.setAttribute('aria-valuetext', `${slider.value} procentenheter`);
      changeOffset(slider.valueAsNumber);
    });
    time.addEventListener('input', () => {
      point.minute = time.value ? settingsMinute(time.value) : null;
      sliderLabel.firstChild.textContent = `Justera tillägg vid ${time.value || 'okänd tid'}`;
      updateVolumeSettingsStatus();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button button-quiet';
    remove.textContent = 'Ta bort';
    remove.setAttribute('aria-label', `Ta bort tidpunkt ${index + 1}`);
    remove.disabled = index === 0 || index === points.length - 1;
    remove.addEventListener('click', () => {
      points.splice(index, 1);
      renderVolumePoints();
      updateVolumeSettingsStatus();
    });
    row.append(timeLabel, numberLabel, sliderLabel, remove);
    container.append(row);
  });
}
function drawVolumeCurve() {
  const svg = settingsElement('curve');
  const points = volumeSettingsDraft.dailyCurve;
  const values = points.map((point) => point.offset).filter(Number.isFinite);
  const min = Math.min(-0.2, ...values),
    max = Math.max(0.05, ...values);
  const y = (value) => 140 - ((value - min) / (max - min)) * 100;
  const create = (tag, attributes) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes))
      node.setAttribute(key, value);
    svg.append(node);
    return node;
  };
  svg.replaceChildren();
  create('line', {
    x1: 40,
    x2: 680,
    y1: y(0),
    y2: y(0),
    stroke: 'currentColor',
    'stroke-opacity': 0.4,
  });
  create('polyline', {
    points: points
      .filter((p) => Number.isFinite(p.minute) && Number.isFinite(p.offset))
      .map((p) => `${40 + (p.minute / 1440) * 640},${y(p.offset)}`)
      .join(' '),
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2,
  });
  points.forEach((p) => {
    if (Number.isFinite(p.minute) && Number.isFinite(p.offset))
      create('circle', {
        cx: 40 + (p.minute / 1440) * 640,
        cy: y(p.offset),
        r: 4,
        fill: 'currentColor',
      });
  });
  for (const [hour, x] of [
    ['00', 40],
    ['06', 200],
    ['12', 360],
    ['18', 520],
    ['24', 680],
  ])
    create('text', {
      x,
      y: 185,
      'text-anchor': 'middle',
      fill: 'currentColor',
    }).textContent = `${hour}:00`;
  create('text', { x: 40, y: 25, fill: 'currentColor' }).textContent =
    `${Math.round(max * 100)} pp`;
  create('text', { x: 40, y: 160, fill: 'currentColor' }).textContent =
    `${Math.round(min * 100)} pp`;
}
function updateVolumeSettingsStatus() {
  volumePreviewRevision++;
  settingsElement('preview-result').textContent =
    'Förhandsvisningen behöver beräknas för detta utkast.';
  settingsElement('status').textContent = volumeSettingsDirty()
    ? 'Osparade ändringar. Spelarens volym har inte ändrats av utkastet.'
    : 'Inga osparade ändringar.';
  settingsElement('status').removeAttribute('data-tone');
  settingsElement('save').disabled =
    volumeSettingsBusy || !volumeSettingsDirty();
  settingsElement('cancel').disabled =
    volumeSettingsBusy || !volumeSettingsDirty();
  settingsElement('add-point').disabled =
    volumeSettingsDraft.dailyCurve.length >= 48;
  drawVolumeCurve();
}
async function musicSettingsRequest(path, body) {
  const response = await fetch(`${API_ROOT}/music-settings${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', 'X-Lugn-CSRF': csrfToken },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) {
    const messages = {
      volume_settings_changed:
        'Inställningarna har ändrats någon annanstans. Ditt utkast finns kvar. Avbryt ändringarna för att hämta senaste versionen.',
      volume_settings_save_failed:
        'Kunde inte lagra inställningarna. Ditt utkast finns kvar. Försök igen.',
      invalid_optical_offset_source:
        'Välj en ingång som finns på den valda spelaren. Ditt utkast finns kvar.',
      unauthorized:
        'Sessionen har gått ut. Logga in igen; utkastet finns kvar.',
      csrf_failed: 'Sessionen har ändrats. Försök igen eller logga in igen.',
    };
    const details = result.issues
      ?.map((issue) => `${issue.path}: ${issue.message}`)
      .join(' ');
    throw new Error(
      messages[result.error] ?? details ?? 'Begäran misslyckades. Försök igen.',
    );
  }
  return result;
}
for (const [id, key] of [
  ['person', 'personOffset'],
  ['minimum', 'minimum'],
  ['maximum', 'maximum'],
])
  settingsElement(id).addEventListener('input', (event) => {
    volumeSettingsDraft[key] = Number.isFinite(event.target.valueAsNumber)
      ? event.target.valueAsNumber / 100
      : null;
    updateVolumeSettingsStatus();
  });
settingsElement('enabled').addEventListener('change', (event) => {
  volumeSettingsDraft.enabled = event.target.checked;
  updateVolumeSettingsStatus();
});
settingsElement('passive-reduction').addEventListener('change', (event) => {
  volumeSettingsDraft.passiveMultiPersonReductionEnabled = event.target.checked;
  updateVolumeSettingsStatus();
});
settingsElement('add-point').addEventListener('click', () => {
  const points = volumeSettingsDraft.dailyCurve;
  let index = 1;
  for (let i = 2; i < points.length; i++)
    if (
      points[i].minute - points[i - 1].minute >
      points[index].minute - points[index - 1].minute
    )
      index = i;
  if (points[index].minute - points[index - 1].minute < 2) return;
  points.splice(index, 0, {
    minute: Math.floor((points[index].minute + points[index - 1].minute) / 2),
    offset: points[index - 1].offset,
  });
  renderVolumePoints();
  updateVolumeSettingsStatus();
});
settingsElement('cancel').addEventListener('click', () => {
  volumeSettingsOriginal = structuredClone(overview.musicSettings);
  volumeSettingsDraft = structuredClone(volumeSettingsOriginal);
  fillMusicSettings();
});
settingsElement('reset').addEventListener('click', () => {
  volumeSettingsDraft = structuredClone(overview.musicSettingsDefaults);
  fillMusicSettings();
  settingsElement('status').textContent =
    'Standardvärden i utkastet. Spara för att tillämpa dem, eller avbryt.';
});
for (const id of ['preview-target', 'preview-time', 'preview-people'])
  settingsElement(id).addEventListener('input', () => {
    volumePreviewRevision++;
    settingsElement('preview-result').textContent =
      'Förhandsvisningen behöver beräknas igen.';
  });
settingsElement('preview-button').addEventListener('click', async () => {
  const revision = ++volumePreviewRevision;
  settingsElement('preview-button').setAttribute('aria-busy', 'true');
  settingsElement('preview-button').disabled = true;
  settingsElement('preview-result').textContent = 'Beräknar…';
  try {
    const result = await musicSettingsRequest('/preview', {
      settings: volumeSettingsDraft,
      target: settingsElement('preview-target').value,
      minute: settingsElement('preview-time').value
        ? settingsMinute(settingsElement('preview-time').value)
        : null,
      personCount: settingsElement('preview-people').valueAsNumber,
    });
    if (revision !== volumePreviewRevision) return;
    settingsElement('preview-result').textContent =
      `Baslinje ${volumePercent(result.baseline)} + dygn ${volumeOffset(result.dailyOffset)} + personer ${volumeOffset(result.personOffset)} + Optical ${volumeOffset(result.sourceOffset ?? 0)} → automatiskt mål ${volumePercent(result.target)} (inom utkastets gränser). Rapporterad volym: ${volumePercent(result.observedVolume)}. Nuvarande volymägare: ${volumeOwner(result.activeOwner)}. ${result.enabled ? '' : 'Automatiken är avstängd i utkastet.'} Inga kommandon skickades.`;
  } catch (error) {
    if (revision === volumePreviewRevision)
      settingsElement('preview-result').textContent = error.message;
  } finally {
    settingsElement('preview-button').removeAttribute('aria-busy');
    settingsElement('preview-button').disabled = false;
  }
});
document
  .getElementById('music-settings-form')
  .addEventListener('submit', async (event) => {
    event.preventDefault();
    if (volumeSettingsBusy || !volumeSettingsDirty()) return;
    volumeSettingsBusy = true;
    settingsElement('fields').disabled = true;
    for (const id of ['save', 'cancel', 'reset', 'preview-button'])
      settingsElement(id).disabled = true;
    settingsElement('save').setAttribute('aria-busy', 'true');
    settingsElement('save').textContent = 'Sparar…';
    settingsElement('status').textContent = 'Sparar inställningar…';
    try {
      const result = await musicSettingsRequest('', {
        settings: volumeSettingsDraft,
        expectedSettings: volumeSettingsOriginal,
      });
      overview.musicSettings = result.settings;
      volumeSettingsOriginal = structuredClone(result.settings);
      volumeSettingsDraft = structuredClone(result.settings);
      volumeSettingsBusy = false;
      fillMusicSettings();
      settingsElement('status').textContent =
        'Sparat och tillämpat. Manuella volymhållningar behålls.';
    } catch (error) {
      settingsElement('status').textContent = error.message;
      settingsElement('status').dataset.tone = 'bad';
    } finally {
      volumeSettingsBusy = false;
      settingsElement('fields').disabled = false;
      settingsElement('save').removeAttribute('aria-busy');
      settingsElement('save').textContent = 'Spara och tillämpa';
      settingsElement('save').disabled = !volumeSettingsDirty();
      settingsElement('cancel').disabled = !volumeSettingsDirty();
      settingsElement('reset').disabled = false;
      settingsElement('preview-button').disabled = false;
    }
  });
window.addEventListener('beforeunload', (event) => {
  if (volumeSettingsDirty() || volumeSettingsBusy) {
    event.preventDefault();
    event.returnValue = '';
  }
});

// Camera settings keep an independent local draft while live room state changes.
function cameraWebDirty() {
  return (
    cameraWebDraft !== null &&
    JSON.stringify(cameraWebDraft) !== JSON.stringify(cameraWebOriginal)
  );
}
function cameraWebNow() {
  return Number.isFinite(overview?.generatedAt)
    ? overview.generatedAt + Date.now() - lastOverviewAt
    : Date.now();
}
function cameraWebSafeUrl(value) {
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
function stopCameraWebMedia() {
  cameraWebMediaEpoch += 1;
  window.clearTimeout(cameraWebImageTimer);
  window.clearTimeout(cameraWebImageTimeout);
  cameraWebController?.abort();
  cameraWebController = null;
  const image = l2('camera-web-image');
  image.onload = null;
  image.onerror = null;
  image.removeAttribute('src');
  image.hidden = true;
  if (cameraWebObjectUrl) URL.revokeObjectURL(cameraWebObjectUrl);
  cameraWebObjectUrl = null;
  cameraWebMediaKey = null;
}
function cameraWebCanRun(epoch) {
  return (
    epoch === cameraWebMediaEpoch &&
    !overviewStale &&
    csrfToken &&
    !dashboardView.hidden &&
    document.visibilityState !== 'hidden' &&
    !l2('camera-web-panel').hidden &&
    ['oversikt', 'kameror'].includes(dashboardView.dataset.page) &&
    overview?.cameraDashboard?.active?.expiresAt > cameraWebNow()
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
      // Chrome keeps a detached image whose src attribute was only removed;
      // an empty src lets it go.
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

function startCameraWebMedia(active) {
  stopCameraWebMedia();
  const epoch = cameraWebMediaEpoch;
  cameraWebMediaKey = `${active.id}|${active.imageUrl ?? ''}`;
  const image = l2('camera-web-image');
  const placeholder = l2('camera-web-placeholder');
  const status = l2('camera-web-media-status');
  placeholder.hidden = false;
  placeholder.textContent = 'Hämtar kamerabild …';
  status.textContent = 'Tyst kameravy · uppdateras varje sekund';
  const imageUrl = cameraWebSafeUrl(active.imageUrl);
  if (!imageUrl) {
    placeholder.textContent = 'Kamerabilden är inte tillgänglig.';
    return;
  }
  let failures = 0;
  const frame = async () => {
    if (!cameraWebCanRun(epoch)) return;
    const controller = new AbortController();
    cameraWebController = controller;
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    cameraWebImageTimeout = timeout;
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
      if (!cameraWebCanRun(epoch)) return;
      if (blob.size > 8 * 1024 * 1024) throw new Error('image_too_large');
      candidateUrl = URL.createObjectURL(blob);
      await decodeCameraFrame(candidateUrl, controller.signal);
      if (!cameraWebCanRun(epoch)) return;
      const previousUrl = cameraWebObjectUrl;
      cameraWebObjectUrl = candidateUrl;
      candidateUrl = null;
      image.src = cameraWebObjectUrl;
      if (previousUrl) URL.revokeObjectURL(previousUrl);
      failures = 0;
      image.hidden = false;
      placeholder.hidden = true;
      status.textContent = `Uppdaterad bild kl. ${new Date().toLocaleTimeString('sv-SE')}`;
      cameraWebImageTimer = window.setTimeout(frame, 1000);
    } catch {
      if (!cameraWebCanRun(epoch)) return;
      failures += 1;
      status.textContent =
        failures < 3
          ? 'Ingen ny bild. Försöker igen …'
          : 'Kameran svarar inte. Stäng och öppna vyn för att försöka igen.';
      if (!image.hidden) status.textContent += ' Bilden är inaktuell.';
      if (failures < 3) cameraWebImageTimer = window.setTimeout(frame, 2000);
    } finally {
      if (candidateUrl) URL.revokeObjectURL(candidateUrl);
      window.clearTimeout(timeout);
      if (cameraWebController === controller) cameraWebController = null;
    }
  };
  void frame();
}
function cameraWebCheckbox(container, label, value, checked, onChange) {
  const row = node('label', 'check-label');
  const input = node('input');
  input.type = 'checkbox';
  input.value = value;
  input.checked = checked;
  input.addEventListener('change', () => {
    onChange(input.checked);
    updateCameraWebControls();
  });
  row.append(input, node('span', '', label));
  container.append(row);
  return row;
}
function fillCameraWebSettings(data) {
  cameraWebOriginal = structuredClone(data.settings);
  cameraWebDraft = structuredClone(data.settings);
  cameraWebGeneration = data.generation;
  l2('camera-enabled').checked = cameraWebDraft.enabled;
  l2('camera-automatic').checked = cameraWebDraft.automaticEnabled;
  l2('camera-duration').value = String(cameraWebDraft.durationSeconds);
  const cameras = l2('camera-camera-fields');
  cameras.replaceChildren();
  for (const camera of data.definitions) {
    const row = cameraWebCheckbox(
      cameras,
      `${camera.name}${camera.available ? '' : ' (otillgänglig)'}`,
      camera.id,
      cameraWebDraft.cameras[camera.id] === true,
      (checked) => {
        cameraWebDraft.cameras[camera.id] = checked;
      },
    );
    row.dataset.cameraId = camera.id;
  }
  const triggers = l2('camera-trigger-fields');
  triggers.replaceChildren();
  for (const trigger of data.triggers)
    cameraWebCheckbox(
      triggers,
      trigger.name,
      trigger.id,
      cameraWebDraft.triggers[trigger.id] === true,
      (checked) => {
        cameraWebDraft.triggers[trigger.id] = checked;
      },
    );
  if (!data.triggers.length)
    triggers.append(node('p', '', 'Inga kamerahändelser är konfigurerade.'));
  const viewers = l2('camera-viewer-fields');
  viewers.replaceChildren();
  for (const [id, label] of [
    ['bed', 'Bed'],
    ['desk', 'Desk'],
    ['web', 'Webb'],
  ])
    cameraWebCheckbox(
      viewers,
      label,
      id,
      cameraWebDraft.viewers.includes(id),
      (checked) => {
        cameraWebDraft.viewers = checked
          ? [...cameraWebDraft.viewers, id]
          : cameraWebDraft.viewers.filter((item) => item !== id);
      },
    );
}
function updateCameraWebControls() {
  const dirty = cameraWebDirty();
  l2('camera-save').disabled = !dirty || cameraWebBusy || overviewStale;
  l2('camera-discard').disabled = !dirty || cameraWebBusy;
  l2('camera-fields').disabled = cameraWebBusy;
  l2('camera-save').textContent = cameraWebBusy
    ? 'Sparar …'
    : 'Spara kamerainställningar';
  if (cameraWebBusy) l2('camera-save').setAttribute('aria-busy', 'true');
  else l2('camera-save').removeAttribute('aria-busy');
}
function renderCameraWeb() {
  const data = overview?.cameraDashboard;
  l2('cameras-section').hidden = !data;
  if (!data) {
    if (cameraWebMediaKey) stopCameraWebMedia();
    return;
  }
  if (
    !cameraWebDraft ||
    (!cameraWebDirty() &&
      !cameraWebBusy &&
      cameraWebGeneration !== data.generation)
  )
    fillCameraWebSettings(data);
  for (const row of l2('camera-camera-fields').children) {
    const camera = data.definitions.find(
      (item) => item.id === row.dataset.cameraId,
    );
    if (camera && row.children[1])
      row.children[1].textContent = `${camera.name}${camera.available ? '' : ' (otillgänglig)'}`;
  }
  l2('camera-web-summary').textContent = !data.settings.enabled
    ? 'Kameravisning är avstängd.'
    : data.settings.automaticEnabled
      ? `Händelsestyrd kameravy är på · ${data.settings.durationSeconds} sekunder`
      : 'Manuell kameravisning är på. Automatisk visning är avstängd.';
  const choices = l2('camera-web-choices');
  const definitions = data.definitions.filter(
    (item) => item.enabled && item.available,
  );
  const key = JSON.stringify(definitions);
  if (cameraWebChoicesKey !== key) {
    cameraWebChoicesKey = key;
    choices.replaceChildren(
      ...definitions.map((camera) => {
        const button = node(
          'button',
          'button button-quiet',
          `Visa ${camera.name}`,
        );
        button.type = 'button';
        button.addEventListener('click', () => {
          void cameraWebAction('show', camera.id);
        });
        return button;
      }),
    );
  }
  choices.hidden =
    !data.settings.enabled || !data.settings.viewers.includes('web');
  for (const button of choices.children)
    button.disabled =
      cameraWebActionPending || cameraWebActionRequests > 0 || overviewStale;
  if (data.active?.id && cameraWebCloseHoldUntil > cameraWebNow()) {
    cameraWebDismissedIds.add(data.active.id);
    if (cameraWebDismissedIds.size > 32)
      cameraWebDismissedIds.delete(cameraWebDismissedIds.values().next().value);
  }
  const showingPending =
    cameraWebActionPending &&
    cameraWebPendingShow &&
    cameraWebCloseHoldUntil <= cameraWebNow() &&
    data.settings.enabled &&
    data.settings.viewers.includes('web');
  const active =
    data.settings.enabled &&
    data.settings.viewers.includes('web') &&
    cameraWebCloseHoldUntil <= cameraWebNow() &&
    !cameraWebDismissedIds.has(data.active?.id) &&
    data.active?.expiresAt > cameraWebNow()
      ? data.active
      : null;
  l2('camera-web-panel').hidden = !active && !showingPending;
  if (active) {
    l2('camera-web-name').textContent = active.name;
    l2('camera-web-reason').textContent = active.reason || 'Manuellt öppnad';
    l2('camera-web-countdown').textContent =
      `${Math.max(0, Math.ceil((active.expiresAt - cameraWebNow()) / 1000))} s`;
    l2('camera-web-image').alt = `${active.name}, senast hämtade kamerabild`;
  }
  const keyActive = active ? `${active.id}|${active.imageUrl ?? ''}` : null;
  if (!active || !cameraWebCanRun(cameraWebMediaEpoch)) {
    if (cameraWebMediaKey) stopCameraWebMedia();
    if (showingPending && !active) {
      l2('camera-web-name').textContent =
        definitions.find((item) => item.id === cameraWebPendingShow)?.name ||
        'Kamera';
      l2('camera-web-reason').textContent = 'Väntar på servern';
      l2('camera-web-countdown').textContent = '';
      l2('camera-web-placeholder').hidden = false;
      l2('camera-web-placeholder').textContent = 'Öppnar kameravyn …';
      l2('camera-web-media-status').textContent =
        'Du kan stänga vyn medan den öppnas.';
    }
    if (active && overviewStale)
      l2('camera-web-media-status').textContent =
        'Kontakten med Lugn bröts. Kameran har stoppats.';
  } else if (cameraWebMediaKey !== keyActive) startCameraWebMedia(active);
  updateCameraWebControls();
}
async function cameraWebRequest(path, method, body) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`${API_ROOT}/cameras/${path}`, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'X-Lugn-CSRF': csrfToken },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 409)
        throw new Error(
          'Ändrat på annat håll eller inte tillgängligt. Ditt utkast finns kvar. Kasta utkastet för att hämta de sparade inställningarna.',
        );
      if (response.status === 401 || response.status === 403)
        throw new Error(
          'Sessionen saknar åtkomst. Logga in igen. Ditt utkast finns kvar.',
        );
      throw new Error(
        'Kameran eller servern är inte tillgänglig. Försök igen.',
      );
    }
    return result;
  } catch (error) {
    if (error.name === 'AbortError' || error instanceof TypeError)
      throw new Error(
        'Servern svarar inte. Utfallet är okänt; kontrollera anslutningen innan du försöker igen.',
      );
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}
async function cameraWebAction(action, cameraId) {
  if (
    !csrfToken ||
    (action === 'show' &&
      (cameraWebActionPending || cameraWebActionRequests > 0 || overviewStale))
  )
    return;
  cameraWebActionRequests += 1;
  const operation = ++cameraWebActionEpoch;
  if (action === 'hide') {
    cameraWebCloseHoldUntil = cameraWebNow() + 60000;
    if (overview?.cameraDashboard?.active?.id)
      cameraWebDismissedIds.add(overview.cameraDashboard.active.id);
    cameraWebPendingShow = null;
    stopCameraWebMedia();
    l2('camera-web-panel').hidden = true;
    l2('camera-web-choices').children[0]?.focus?.();
  } else {
    cameraWebCloseHoldUntil = 0;
    cameraWebDismissedIds.clear();
    cameraWebPendingShow = cameraId;
  }
  cameraWebActionPending = true;
  renderCameraWeb();
  try {
    const result = await cameraWebRequest('action', 'POST', {
      action,
      ...(cameraId ? { cameraId } : {}),
    });
    if (operation !== cameraWebActionEpoch) {
      if (action === 'show' && cameraWebCloseHoldUntil > cameraWebNow()) {
        await cameraWebRequest('action', 'POST', { action: 'hide' });
      }
      return;
    }
    if (result.cameraDashboard && overview)
      overview.cameraDashboard = result.cameraDashboard;
  } catch (error) {
    if (operation === cameraWebActionEpoch)
      setActionMessage(error.message, 'bad');
  } finally {
    cameraWebActionRequests -= 1;
    if (operation === cameraWebActionEpoch) {
      cameraWebActionPending = false;
      cameraWebPendingShow = null;
    }
    renderCameraWeb();
  }
}
function initializeCameraWeb() {
  if (!l2('camera-form')) return;
  l2('camera-enabled').addEventListener('change', () => {
    if (cameraWebDraft) cameraWebDraft.enabled = l2('camera-enabled').checked;
    updateCameraWebControls();
  });
  l2('camera-automatic').addEventListener('change', () => {
    if (cameraWebDraft)
      cameraWebDraft.automaticEnabled = l2('camera-automatic').checked;
    updateCameraWebControls();
  });
  l2('camera-duration').addEventListener('input', () => {
    if (cameraWebDraft)
      cameraWebDraft.durationSeconds = Number(l2('camera-duration').value);
    updateCameraWebControls();
  });
  l2('camera-discard').addEventListener('click', async () => {
    try {
      await fetchOverview();
      fillCameraWebSettings(overview.cameraDashboard);
      l2('camera-settings-status').textContent = 'Utkastet är borttaget.';
      renderCameraWeb();
    } catch {
      l2('camera-settings-status').textContent =
        'De sparade inställningarna kunde inte hämtas. Utkastet finns kvar.';
    }
  });
  l2('camera-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (
      !cameraWebDirty() ||
      cameraWebBusy ||
      !l2('camera-form').checkValidity()
    )
      return;
    cameraWebBusy = true;
    updateCameraWebControls();
    const status = l2('camera-settings-status');
    status.textContent = 'Sparar kamerainställningar …';
    status.dataset.tone = 'neutral';
    try {
      const result = await cameraWebRequest('settings', 'PUT', {
        generation: cameraWebGeneration,
        settings: structuredClone(cameraWebDraft),
      });
      if (
        !result.cameraDashboard?.settings ||
        typeof result.cameraDashboard.generation !== 'string'
      )
        throw new Error(
          'Servern kunde inte bekräfta inställningarna. Utkastet finns kvar.',
        );
      overview.cameraDashboard = result.cameraDashboard;
      fillCameraWebSettings(result.cameraDashboard);
      status.textContent = 'Kamerainställningarna är sparade.';
    } catch (error) {
      status.textContent = error.message;
      status.dataset.tone = 'bad';
    } finally {
      cameraWebBusy = false;
      renderCameraWeb();
    }
  });
  l2('camera-web-close').addEventListener('click', () => {
    void cameraWebAction('hide');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stopCameraWebMedia();
    else renderCameraWeb();
  });
  window.addEventListener('pagehide', stopCameraWebMedia);
  window.addEventListener('beforeunload', (event) => {
    if (cameraWebDirty() || cameraWebBusy) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  window.setInterval(() => {
    if (overview?.cameraDashboard?.active) renderCameraWeb();
  }, 1000);
}
