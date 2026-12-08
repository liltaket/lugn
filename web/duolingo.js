// Duolingo: the reminder's status, its switch and a test (docs/DUOLINGO.md).
// app.js owns the session; this module borrows its CSRF token and the
// overview through window.lugnPanel and talks only to Lugn.

const API = '/ui/api/duolingo/action';

const STATUS = {
  done: ['Dagens lektion är gjord', 'ok'],
  pending: ['Dagens lektion är inte gjord', 'warn'],
  unknown: ['Lektionen går inte att läsa just nu', 'warn'],
};
const GATE = {
  off: 'Påminnelserna är avstängda',
  unknown: 'Inget visas: Duolingo svarar inte',
  done: 'Inget visas: lektionen är gjord',
  outside: 'Utanför kvällens tider',
  dismissed: 'Inte ikväll (valt på Hubben)',
  snoozed: 'Pausad en stund',
  away: 'Ingen är hemma',
  room: 'Ingen i rummet',
  watching: 'Film eller spel pågår',
  scene: 'Ljusläget håller Duo tyst',
  ready: 'Duo får titta in',
};
const LIGHT = {
  unavailable: 'lampan svarar inte',
  effect_running: 'en effekt styr lampan',
  no_scene: 'inget ljusläge är valt',
  dynamic_scene: 'Dynamisk styr lamporna',
  not_in_scene: 'lampan ingår inte i ljusläget',
  lamp_off: 'lampan är släckt',
  adjusted: 'lampan är ändrad för hand',
  refused: 'Lugn tillät inte ändringen',
};

const el = (id) => document.getElementById(id);
function node(tag, className = '', text = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}
const time = (ms) =>
  new Date(ms).toLocaleTimeString('sv-SE', {
    hour: '2-digit',
    minute: '2-digit',
  });

let pending = false;

function data() {
  const value = window.lugnPanel?.overview()?.duolingo;
  return value?.version === 1 ? value : null;
}

function message(text) {
  el('duolingo-message').textContent = text;
}

function reading(list, label, value) {
  const wrapper = node('div', 'reading');
  wrapper.append(node('dt', '', label), node('dd', '', value));
  list.append(wrapper);
}

function render() {
  const section = el('duolingo-section');
  const info = data();
  section.hidden = !info;
  if (!info) return;
  const [label, tone] = STATUS[info.status] ?? STATUS.unknown;
  const row = node('article', 'computer-row');
  const heading = node('header', 'computer-device-heading');
  heading.append(
    node(
      'h3',
      '',
      info.source === 'homeAssistant' ? 'Från Home Assistant' : 'Från Duolingo',
    ),
  );
  const chips = node('div', 'computer-status-chips');
  chips.append(node('span', `state-chip ${tone}`, label));
  heading.append(chips);
  row.append(heading);
  const lines = node('dl', 'computer-readings');
  if (typeof info.streak === 'number' && info.streak > 0)
    reading(lines, 'Svit', `${info.streak} dagar`);
  reading(lines, 'Just nu', GATE[info.gate] ?? info.gate);
  reading(lines, 'Kvällens tider', `${info.window.from}–${info.window.until}`);
  if (info.nudge)
    reading(
      lines,
      info.nudge.test ? 'Test pågår' : 'Duo visas',
      `${info.nudge.message} (till ${time(info.nudge.until)})`,
    );
  else if (info.nextAt && info.nextAt > Date.now())
    reading(lines, 'Nästa titt', `tidigast ${time(info.nextAt)}`);
  if (info.snoozedUntil) reading(lines, 'Pausad till', time(info.snoozedUntil));
  if (info.light)
    reading(
      lines,
      `Lampa ${info.light.target}`,
      info.light.state === 'tinted'
        ? 'röd just nu'
        : info.light.state === 'skipped'
          ? `lämnades ifred: ${LIGHT[info.light.reason] ?? info.light.reason}`
          : 'som ljusläget',
    );
  if (info.checkedAt) reading(lines, 'Senast kollat', time(info.checkedAt));
  if (info.error) reading(lines, 'Fel', info.error);
  row.append(lines);
  el('duolingo-status').replaceChildren(row);

  el('duolingo-enabled').checked = info.enabled;
  el('duolingo-fields').disabled = pending;
  el('duolingo-stop').disabled = !info.nudge;
  el('duolingo-resume').disabled = !info.snoozedUntil && !info.dismissedToday;
  el('duolingo-check').disabled = info.source !== 'duolingo';
}

async function act(body, done) {
  if (pending) return;
  pending = true;
  render();
  message('');
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(API, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        'X-Lugn-CSRF': window.lugnPanel.csrfToken(),
      },
      body: JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 403)
      throw new Error('Sessionen har gått ut. Logga in igen.');
    if (!response.ok) throw new Error('Lugn kunde inte göra det just nu.');
    const result = await response.json();
    message(done(result.duolingo));
    await window.lugnPanel.refresh();
  } catch (error) {
    message(
      error?.name === 'AbortError'
        ? 'Lugn svarade inte.'
        : error?.message || 'Det gick inte.',
    );
  } finally {
    window.clearTimeout(timeout);
    pending = false;
    render();
  }
}

function init() {
  el('duolingo-form').addEventListener('submit', (event) =>
    event.preventDefault(),
  );
  el('duolingo-enabled').addEventListener('change', (event) => {
    const value = event.target.checked;
    void act({ action: 'enable', value }, () =>
      value ? 'Påminnelserna är på.' : 'Påminnelserna är av.',
    );
  });
  el('duolingo-test').addEventListener('click', () => {
    const stage = Number(el('duolingo-stage').value);
    void act({ action: 'test', stage }, (info) =>
      info?.light?.state === 'skipped'
        ? `Duo visas. Lampan lämnades ifred: ${LIGHT[info.light.reason] ?? info.light.reason}.`
        : 'Duo visas på Hubbarna i två minuter.',
    );
  });
  el('duolingo-stop').addEventListener('click', () => {
    void act({ action: 'stop' }, () => 'Duo har gått.');
  });
  el('duolingo-check').addEventListener('click', () => {
    void act({ action: 'check' }, (info) =>
      info?.status === 'done'
        ? 'Dagens lektion är gjord.'
        : info?.status === 'pending'
          ? 'Dagens lektion är inte gjord än.'
          : 'Duolingo gick inte att läsa.',
    );
  });
  el('duolingo-resume').addEventListener('click', () => {
    void act({ action: 'resume' }, () => 'Duo får påminna igen ikväll.');
  });
  document.addEventListener('lugn:render', render);
  render();
}

init();
