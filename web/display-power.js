// Skärmstyrning: status and settings for putting a computer's display to sleep
// and waking it. app.js owns the session; this module borrows its CSRF token
// and the overview through window.lugnPanel and talks only to Lugn.

const MINUTE = 60_000;

const HELD_BY = {
  video: 'Film spelas',
  game: 'Spel pågår',
  fullscreen_playback: 'Helskärm med uppspelning',
  other_blocker: 'Något håller datorn vaken',
  unexplained_inhibitor: 'Något spärrar vila utan förklaring',
  computer_unknown: 'Datorns status är okänd',
  blockers_unknown: 'Kan inte läsa vad som håller datorn vaken',
  no_feedback: 'Datorn rapporterar inte skärmläget',
  keeps_waking: 'Skärmen tänds om hela tiden',
  off_failed: 'Släckningen lyckades inte',
};
const INHIBITED = {
  recent_input: 'Du använder datorn',
  recent_activity: 'Datorn är aktiv',
  video_or_game: 'Film eller spel pågår',
};
const PROBLEMS = {
  off_failed: 'Släckningen lyckades inte',
  keeps_waking: 'Skärmen tänds om hela tiden',
  wake_failed: 'Tändningen lyckades inte',
  wake_unavailable: 'Ingen skärm ansluten',
};
const POWER = {
  on: ['Skärmen är på', 'ok'],
  off: ['Skärmen är släckt', 'ok'],
  partial: ['Skärmarna är delvis på', 'warn'],
  none: ['Ingen skärm ansluten', 'warn'],
  unknown: ['Skärmläget är okänt', 'warn'],
};
const OUTCOMES = {
  applied: 'lyckades',
  rejected: 'avvisades',
  uncertain: 'gav ingen märkbar effekt',
  failed: 'fick inget svar',
};

const { el, node, chip, reading, deviceRow, computerSettingsPanel } =
  window.lugnKit;

function minutes(ms) {
  return Math.round((ms / MINUTE) * 100) / 100;
}

function clock(ms) {
  return new Date(ms).toLocaleTimeString('sv-SE', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function statusRows(data, overview) {
  const displays = overview.state?.computer?.displays;
  const now = Date.now();
  const rows = [];
  for (const [id, entry] of Object.entries(data.computers)) {
    const display = displays?.[id];
    const chips = [];
    if (!entry.settings.enabled)
      chips.push(chip('Av i inställningarna', 'warn'));
    else if (!display || display.control !== 'available')
      chips.push(chip('Ingen kontakt med datorns agent', 'warn'));
    else {
      const power =
        POWER[display.observed?.power ?? 'unknown'] ?? POWER.unknown;
      chips.push(chip(power[0], power[1]));
    }
    const lines = node('dl', 'computer-readings');
    if (display && entry.settings.enabled) {
      if (display.inhibited)
        reading(
          lines,
          'Väntar',
          INHIBITED[display.inhibited] ?? display.inhibited,
        );
      if (display.problem)
        reading(lines, 'Problem', PROBLEMS[display.problem] ?? display.problem);
      const idle = display.idleSleep;
      if (idle) {
        if (idle.heldBy)
          reading(
            lines,
            'Släcks inte på inaktivitet',
            HELD_BY[idle.heldBy] ?? idle.heldBy,
          );
        else if (idle.dueAt)
          reading(
            lines,
            'Släcks vid inaktivitet',
            idle.dueAt <= now
              ? 'nu'
              : `om ${Math.max(1, Math.round((idle.dueAt - now) / MINUTE))} min (${clock(idle.dueAt)})`,
          );
      }
      if (
        display.nextAttemptAt &&
        display.desired === 'off' &&
        !display.inhibited
      )
        reading(
          lines,
          'Släcks',
          display.nextAttemptAt <= now
            ? 'nu'
            : `kl ${clock(display.nextAttemptAt)}`,
        );
      if (display.lastRequest)
        reading(
          lines,
          'Senaste kommando',
          `${display.lastRequest.action === 'off' ? 'Släck' : 'Tänd'} ${OUTCOMES[display.lastRequest.outcome] ?? ''} kl ${clock(display.lastRequest.at)}`,
        );
    }
    rows.push(deviceRow(id, id, chips, lines));
  }
  return rows;
}

function fill(settings) {
  el('display-enabled').checked = settings.enabled;
  el('display-away').checked = settings.ensureOffWhenAway;
  el('display-off-after').value = String(minutes(settings.offAfterEmptyMs));
  el('display-idle-enabled').checked = settings.idleSleepAfterMs !== null;
  el('display-idle-minutes').value = String(
    minutes(settings.idleSleepAfterMs ?? 30 * MINUTE),
  );
  el('display-inhibit').checked = settings.inhibitOnActivity;
  el('display-inhibit-max').value = String(
    minutes(settings.activeInhibitMaxMs),
  );
  el('display-ignore').value = settings.ignoreIdleBlockers.join(', ');
  el('display-wake').checked = settings.wakeOnEntry;
  el('display-wake-quiet').checked = settings.wakeInQuietHours;
  el('display-wake-quiet-max').value = String(
    minutes(settings.quietWakeMaxAbsenceMs),
  );
}

/** The settings the form describes, or an error message in Swedish. */
function readForm() {
  const number = (id) => Number(el(id).value);
  const offAfter = number('display-off-after');
  const idle = number('display-idle-minutes');
  const inhibitMax = number('display-inhibit-max');
  const quietMax = number('display-wake-quiet-max');
  if (!(offAfter >= 1 && offAfter <= 1440))
    return { error: 'Tomt rum måste vara 1–1440 minuter.' };
  if (el('display-idle-enabled').checked && !(idle >= 5 && idle <= 1440))
    return { error: 'Inaktivitet måste vara 5–1440 minuter.' };
  if (!(inhibitMax >= 0 && inhibitMax <= 1440))
    return { error: 'Väntetiden för film och spel måste vara 0–1440 minuter.' };
  if (!(quietMax >= 0 && quietMax <= 1440))
    return { error: 'Tiden för nattens tändning måste vara 0–1440 minuter.' };
  const ignore = [
    ...new Set(
      el('display-ignore')
        .value.split(',')
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ];
  if (ignore.length > 16 || ignore.some((name) => name.length > 64))
    return { error: 'Högst 16 appnamn, vardera högst 64 tecken.' };
  return {
    settings: {
      enabled: el('display-enabled').checked,
      offAfterEmptyMs: Math.round(offAfter * MINUTE),
      ensureOffWhenAway: el('display-away').checked,
      wakeOnEntry: el('display-wake').checked,
      wakeInQuietHours: el('display-wake-quiet').checked,
      quietWakeMaxAbsenceMs: Math.round(quietMax * MINUTE),
      inhibitOnActivity: el('display-inhibit').checked,
      activeInhibitMaxMs: Math.round(inhibitMax * MINUTE),
      idleSleepAfterMs: el('display-idle-enabled').checked
        ? Math.round(idle * MINUTE)
        : null,
      ignoreIdleBlockers: ignore,
    },
  };
}

computerSettingsPanel({
  area: 'display-power',
  controls: 'display',
  overviewKey: 'displayPower',
  endpoint: 'display/settings',
  statusRows,
  fill,
  readForm,
  updateFields() {
    el('display-idle-minutes').disabled = !el('display-idle-enabled').checked;
  },
});
