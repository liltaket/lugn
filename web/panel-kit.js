// Shared pieces for the panel's page modules (display-power.js,
// optical-switch.js, device-info.js and the photo pages). app.js owns the session; the modules
// borrow its CSRF token and the overview through window.lugnPanel and talk
// only to Lugn. Loaded before them, so it is ready when they start.

window.lugnKit = (() => {
  const API_ROOT = '/ui/api';
  const el = (id) => document.getElementById(id);
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function node(tag, className = '', text = '') {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  }

  function chip(label, tone) {
    const element = node('span', 'state-chip', label);
    element.dataset.tone = tone;
    return element;
  }

  function reading(list, label, value, tone) {
    const wrapper = node('div', 'reading');
    const dd = node('dd', '', value);
    if (tone) dd.dataset.tone = tone;
    wrapper.append(node('dt', '', label), dd);
    list.append(wrapper);
  }

  /** One device in a status list: its name, state chips and readings. */
  function deviceRow(id, title, chips, lines) {
    const row = node('article', 'computer-row');
    row.dataset.deviceId = id;
    const heading = node('header', 'computer-device-heading');
    const chipList = node('div', 'computer-status-chips');
    chipList.append(...chips);
    heading.append(node('h3', '', title), chipList);
    row.append(heading);
    if (lines.children.length) row.append(lines);
    return row;
  }

  /**
   * A per-computer settings form with live status above it: Skärmstyrning and
   * Datorljud till WiiM. Element ids are `${area}-section|status|form|message|fields`
   * and `${controls}-save|discard|reset|device|device-field`.
   */
  function computerSettingsPanel({
    area,
    controls,
    overviewKey,
    endpoint,
    statusRows,
    fill,
    readForm,
    updateFields = () => {},
  }) {
    const control = (name) => el(`${controls}-${name}`);
    const panel = () => window.lugnPanel;
    let draft = null;
    let original = null;
    let generation = null;
    let deviceId = null;
    let pending = false;

    function available() {
      const data = panel()?.overview()?.[overviewKey];
      return data?.version === 1 &&
        typeof data.generation === 'string' &&
        data.computers &&
        Object.keys(data.computers).length > 0
        ? data
        : null;
    }

    function dirty() {
      return draft !== null && !same(draft, original);
    }

    function load(entry) {
      draft = clone(entry.settings);
      original = clone(entry.settings);
      fill(entry.settings);
    }

    function message(text, tone = '') {
      el(`${area}-message`).textContent = text;
      el(`${area}-message`).dataset.tone = tone;
    }

    function updateControls(data) {
      const stale = !panel()?.overview();
      const current = data?.computers?.[deviceId];
      el(`${area}-fields`).disabled = pending;
      control('save').disabled = pending || stale || !dirty();
      control('discard').disabled = pending || !dirty();
      control('reset').disabled = pending || stale || !current?.customized;
      updateFields();
      if (pending) control('save').setAttribute('aria-busy', 'true');
      else control('save').removeAttribute('aria-busy');
    }

    function render() {
      const data = available();
      el(`${area}-section`).hidden = !data;
      if (!data) return;
      el(`${area}-status`).replaceChildren(
        ...statusRows(data, panel().overview()),
      );
      const ids = Object.keys(data.computers).sort();
      if (!deviceId || !ids.includes(deviceId)) {
        deviceId = ids[0];
        draft = null;
      }
      const select = control('device');
      if (
        !same(
          [...select.options].map((o) => o.value),
          ids,
        )
      ) {
        select.replaceChildren(
          ...ids.map((id) => {
            const option = node('option', '', id);
            option.value = id;
            return option;
          }),
        );
      }
      select.value = deviceId;
      control('device-field').hidden = ids.length < 2;
      if (!draft || (!dirty() && generation !== data.generation && !pending)) {
        generation = data.generation;
        load(data.computers[deviceId]);
      }
      updateControls(data);
    }

    async function post(body) {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await fetch(`${API_ROOT}/${endpoint}`, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            'X-Lugn-CSRF': panel().csrfToken(),
          },
          body: JSON.stringify(body),
        });
        const result = await response.json().catch(() => ({}));
        if (response.ok) return result;
        if (response.status === 409)
          throw new Error(
            'Ändrat på annat håll. Ditt utkast finns kvar. Ångra ändringarna för att hämta de sparade och försök igen.',
          );
        if (response.status === 401 || response.status === 403)
          throw new Error(
            'Sessionen har gått ut. Logga in igen. Ditt utkast finns kvar.',
          );
        if (response.status === 503)
          throw new Error(
            'Inställningarna kan inte sparas på servern just nu.',
          );
        throw new Error(
          'Servern kunde inte spara inställningarna. Ditt utkast finns kvar.',
        );
      } catch (error) {
        if (error?.name === 'AbortError')
          throw new Error('Servern svarade inte. Ditt utkast finns kvar.');
        throw error;
      } finally {
        window.clearTimeout(timeout);
      }
    }

    async function save(settings, doneText) {
      if (pending) return;
      const data = available();
      if (!data) return;
      pending = true;
      updateControls(data);
      message('Väntar på serverns svar…');
      try {
        const result = await post({
          deviceId,
          settings,
          // The generation the draft was made from, so a change made elsewhere
          // meanwhile is reported as a conflict instead of being overwritten.
          expectedGeneration: generation,
        });
        generation = result.generation;
        draft = null;
        await panel().refresh?.();
        message(doneText, 'ok');
      } catch (error) {
        message(error.message, 'bad');
      } finally {
        pending = false;
        render();
      }
    }

    const form = el(`${area}-form`);
    if (!form) return;
    const edited = () => {
      if (el(`${area}-message`).dataset.tone === 'bad') message('');
      const parsed = readForm();
      if (parsed.settings) draft = parsed.settings;
      updateControls(available());
    };
    form.addEventListener('input', edited);
    form.addEventListener('change', edited);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const parsed = readForm();
      if (parsed.error) return message(parsed.error, 'bad');
      void save(parsed.settings, 'Sparat. Gäller direkt.');
    });
    control('device').addEventListener('change', () => {
      if (
        dirty() &&
        !window.confirm('Kasta osparade ändringar för den här datorn?')
      ) {
        control('device').value = deviceId;
        return;
      }
      deviceId = control('device').value;
      draft = null;
      render();
    });
    control('discard').addEventListener('click', () => {
      const data = available();
      if (!data) return;
      load(data.computers[deviceId]);
      updateControls(data);
      message('Ändringarna är borttagna.');
    });
    control('reset').addEventListener('click', () => {
      if (
        !window.confirm(
          'Återställa till grundinställningen från konfigurationen?',
        )
      )
        return;
      void save(null, 'Grundinställningen gäller igen.');
    });
    document.addEventListener('lugn:render', render);
    window.addEventListener('beforeunload', (event) => {
      if (dirty() || pending) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
    render();
  }

  return { el, node, chip, reading, deviceRow, computerSettingsPanel };
})();
