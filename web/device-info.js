// Om enheten: read-only details for devices Lugn talks to directly (today the
// Cleverio LB100 strip): firmware, uptime, Wi-Fi signal and chip temperature.
// app.js owns the overview; this module only renders `deviceInfo` from it.

const THERMAL = {
  0: ['Normal temperatur', 'good'],
  1: ['Varm: ljuset är dämpat', 'warn'],
  2: ['För varm: ljuset är avstängt', 'bad'],
};

const { el, node, chip, reading, deviceRow } = window.lugnKit;

/** Same readable name as the light list (app.js displayTarget). */
function displayTarget(target) {
  const label = target
    .replace(/^lighting\./, '')
    .replace(/[._-]+/g, ' ')
    .trim();
  return label
    ? label.replace(/^./, (letter) => letter.toLocaleUpperCase('sv-SE'))
    : target;
}

function uptimeText(seconds) {
  if (typeof seconds !== 'number' || seconds < 0) return null;
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes} min`;
  return `${minutes} min`;
}

function signalText(rssi) {
  if (typeof rssi !== 'number') return null;
  const words =
    rssi >= -55
      ? 'starkt'
      : rssi >= -67
        ? 'bra'
        : rssi >= -75
          ? 'svagt'
          : 'mycket svagt';
  return `${rssi} dBm (${words})`;
}

function seenText(ms) {
  if (typeof ms !== 'number') return 'Aldrig';
  return new Date(ms).toLocaleString('sv-SE', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function infoRow(info, label) {
  const chips = [
    info.reachable ? chip('Svarar', 'good') : chip('Svarar inte', 'bad'),
  ];
  const thermal = THERMAL[info.thermalState];
  if (thermal) chips.push(chip(thermal[0], thermal[1]));
  const lines = node('dl', 'computer-readings');
  if (info.firmware)
    reading(
      lines,
      'Firmware',
      info.confirmed === false
        ? `${info.firmware} (inte bekräftad än)`
        : info.firmware,
    );
  const uptime = uptimeText(info.uptimeS);
  if (uptime) reading(lines, 'Igång', uptime);
  const signal = signalText(info.rssiDbm);
  if (signal)
    reading(lines, 'Wi-Fi', signal, info.rssiDbm < -75 ? 'warn' : undefined);
  if (typeof info.temperatureC === 'number')
    reading(
      lines,
      'Temperatur',
      typeof info.temperatureMaxC === 'number'
        ? `${info.temperatureC.toFixed(1)} °C (högst ${info.temperatureMaxC.toFixed(1)} °C sedan start)`
        : `${info.temperatureC.toFixed(1)} °C`,
      info.thermalState > 0 ? 'warn' : undefined,
    );
  if (info.host) reading(lines, 'Adress', info.host);
  reading(lines, 'Senast hörd', seenText(info.lastSeenAt));
  return deviceRow(info.deviceId, label ?? info.deviceId, chips, lines);
}

function render() {
  const section = el('device-info-section');
  const list = el('device-info-list');
  if (!section || !list) return;
  const overview = window.lugnPanel?.overview();
  const devices = overview?.deviceInfo;
  const entries =
    devices && typeof devices === 'object' ? Object.values(devices) : [];
  section.hidden = entries.length === 0;
  if (entries.length === 0) {
    list.replaceChildren();
    return;
  }
  list.replaceChildren(
    ...entries.map((info) => infoRow(info, displayTarget(info.deviceId))),
  );
}

document.addEventListener('lugn:render', render);
