// Datorljud till WiiM: status and settings for switching the WiiM to its
// optical input as soon as the computer plays sound. The computer's agent does
// the switching; this panel only edits what Lugn tells it. app.js owns the
// session; this module borrows its CSRF token and the overview through
// window.lugnPanel and talks only to Lugn.

const PHASES = {
  disabled: ['Av', 'warn'],
  searching: ['Letar efter WiiM', 'warn'],
  idle: ['Redo', 'ok'],
  sound: ['Datorn spelar ljud', 'ok'],
};
const HOST_SOURCES = {
  config: 'från agentens egen konfiguration',
  lugn: 'inställd här',
  discovered: 'hittades automatiskt',
};

const { el, node, chip, reading, deviceRow, computerSettingsPanel } =
  window.lugnKit;

function clock(ms) {
  return new Date(ms).toLocaleTimeString('sv-SE', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function wiimText(wiim) {
  if (!wiim) return null;
  if (!wiim.reachable) return 'Svarar inte';
  if (wiim.optical) return 'Står på optisk ingång';
  return wiim.playing ? 'Spelar egen musik' : 'Står på annan ingång, pausad';
}

function statusRows(data) {
  const rows = [];
  for (const [id, entry] of Object.entries(data.computers)) {
    const agent = data.agents?.[id];
    const state = agent?.state ?? null;
    const chips = [];
    if (!entry.settings.enabled)
      chips.push(chip('Av i inställningarna', 'warn'));
    else if (!agent || agent.contact !== 'live')
      chips.push(chip('Ingen kontakt med datorns agent', 'warn'));
    else {
      const phase = PHASES[state.phase] ?? ['Okänt', 'warn'];
      chips.push(chip(phase[0], phase[1]));
      if (state.capture === 'unavailable')
        chips.push(chip('Kan inte lyssna på ljudutgången', 'warn'));
    }
    const lines = node('dl', 'computer-readings');
    if (agent?.contact === 'live' && state && entry.settings.enabled) {
      if (state.host)
        reading(
          lines,
          'WiiM',
          `${state.host} (${HOST_SOURCES[state.hostSource] ?? 'okänt'})`,
        );
      else if (state.phase === 'searching')
        reading(
          lines,
          'WiiM',
          state.discovered.length > 1
            ? `Hittade flera: ${state.discovered.join(', ')}. Ange vilken som ska användas.`
            : 'Ingen hittad än. Ange adressen om det inte går av sig självt.',
        );
      const wiim = wiimText(state.wiim);
      if (wiim) reading(lines, 'WiiM just nu', wiim);
      if (state.lastSwitch)
        reading(
          lines,
          'Senaste byte',
          state.lastSwitch.outcome === 'switched'
            ? `Lyckades kl ${clock(state.lastSwitch.at)} (${state.lastSwitch.latencyMs} ms efter att ljudet började)`
            : `Misslyckades kl ${clock(state.lastSwitch.at)}`,
        );
      if (state.settingsSource !== 'lugn')
        reading(
          lines,
          'Inställningar',
          'Agenten använder sina egna. Kontrollera att den har MQTT-inloggning och rätt behörighet.',
        );
      else if (state.settingsGeneration !== data.generation)
        reading(lines, 'Inställningar', 'Väntar på att agenten tar emot dem');
    }
    rows.push(deviceRow(id, id, chips, lines));
  }
  return rows;
}

function fill(settings) {
  el('optical-enabled').checked = settings.enabled;
  el('optical-host').value = settings.wiimHost ?? '';
  el('optical-sink').value = settings.audioSink ?? '';
  el('optical-min').value = String(settings.minAudibleMs);
  el('optical-release').value = String(settings.releaseMs);
  el('optical-level').value = String(settings.levelDb);
}

const PRIVATE = [
  /^10\./,
  /^172\.(1[6-9]|2[0-9]|3[01])\./,
  /^192\.168\./,
  /^169\.254\./,
];

/** The settings the form describes, or an error message in Swedish. */
function readForm() {
  const number = (id) => Number(el(id).value);
  const min = number('optical-min');
  const release = number('optical-release');
  const level = number('optical-level');
  const host = el('optical-host').value.trim();
  const sink = el('optical-sink').value.trim();
  if (!(Number.isInteger(min) && min >= 200 && min <= 5000))
    return { error: 'Ljudets längd måste vara 200–5000 millisekunder.' };
  if (!(Number.isInteger(release) && release >= 500 && release <= 10000))
    return {
      error:
        'Tystnaden som avslutar ett ljud måste vara 500–10000 millisekunder.',
    };
  if (!(Number.isInteger(level) && level >= -80 && level <= -20))
    return {
      error: 'Känsligheten måste vara ett heltal mellan -80 och -20 dB.',
    };
  if (host) {
    const name = host.split(':')[0];
    const port = host.includes(':') ? Number(host.split(':')[1]) : 443;
    const okName =
      PRIVATE.some((pattern) => pattern.test(name)) ||
      (name.endsWith('.local') && name.length > 6);
    if (
      !/^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(host) ||
      !okName ||
      !(port >= 1 && port <= 65535)
    )
      return {
        error:
          'WiiM-adressen måste vara en IP-adress på det lokala nätverket (till exempel 192.168.1.50) eller ett namn som slutar på .local.',
      };
  }
  if (sink && !/^[A-Za-z0-9._:-]{1,128}$/.test(sink))
    return {
      error:
        'Ljudutgångens namn får bara innehålla bokstäver, siffror och . _ : -',
    };
  return {
    settings: {
      enabled: el('optical-enabled').checked,
      wiimHost: host || null,
      audioSink: sink || null,
      minAudibleMs: min,
      releaseMs: release,
      levelDb: level,
    },
  };
}

computerSettingsPanel({
  area: 'optical',
  controls: 'optical',
  overviewKey: 'opticalSwitch',
  endpoint: 'optical/settings',
  statusRows,
  fill,
  readForm,
});
