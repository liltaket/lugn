// Väckning: the recurring wake and what a morning does, on every Hub. It
// reads payload.routines.bedtime (src/application/bedtime.ts) and sends whole
// settings to display-api/bedtime; the web panel edits the same document.
// A change is shown at once and saved shortly after the last tap.
(() => {
  'use strict';

  const root = document.querySelector(
    ".hub-page[data-page='vackning'] .wake-page",
  );
  if (!root) return;

  const URL = `${BASE_PATH}display-api/bedtime`;
  const SAVE_DELAY_MS = 900;
  const DAYS = ['Mån', 'Tis', 'Ons', 'Tor', 'Fre', 'Lör', 'Sön'];
  const DAY_NAMES = [
    'Måndag',
    'Tisdag',
    'Onsdag',
    'Torsdag',
    'Fredag',
    'Lördag',
    'Söndag',
  ];
  const dayFormat = new Intl.DateTimeFormat('sv-SE', {
    weekday: 'long',
    day: 'numeric',
    month: 'short',
    timeZone: 'Europe/Stockholm',
  });
  const clockFormat = new Intl.DateTimeFormat('sv-SE', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Stockholm',
  });
  const weekdayFormat = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    timeZone: 'Europe/Stockholm',
  });
  const ISO_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  // Each card steps through these; a value set elsewhere is placed among them.
  const CARDS = [
    {
      id: 'sunrise',
      label: 'Soluppgång',
      values: [0, 5, 10, 15, 20, 30, 45, 60],
      get: (s) => s.light.sunriseMinutes,
      set: (s, v) => {
        s.light.sunriseMinutes = v;
      },
      show: (v) => (v ? `${v} min` : 'Direkt'),
    },
    {
      id: 'brightness',
      label: 'Ljusstyrka',
      values: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
      get: (s) => s.light.brightness,
      set: (s, v) => {
        s.light.brightness = v;
      },
      show: (v) => `${v} %`,
    },
    {
      id: 'temperature',
      label: 'Färgton',
      values: [2200, 2700, 3000, 3500, 4000, 5000],
      get: (s) => s.light.colorTemperature,
      set: (s, v) => {
        s.light.colorTemperature = v;
      },
      show: (v) => `${v} K`,
    },
    {
      id: 'music',
      label: 'Musik',
      values: [-1, -2, 0, 5, 10, 15],
      get: (s) =>
        !s.music.enabled
          ? -1
          : s.music.at === 'sunrise'
            ? -2
            : s.music.offsetMinutes,
      set: (s, v) => {
        s.music.enabled = v !== -1;
        if (v === -2) s.music.at = 'sunrise';
        else if (v >= 0) {
          s.music.at = 'wake';
          s.music.offsetMinutes = v;
        }
      },
      show: (v) =>
        v === -1
          ? 'Ingen'
          : v === -2
            ? 'Med ljuset'
            : v === 0
              ? 'Vid väcktid'
              : `+${v} min`,
      ordered: false,
    },
    {
      // After the wake the room goes back to Dynamisk; -1 keeps the morning light.
      id: 'after',
      label: 'Till Dynamisk',
      values: [-1, 0, 15, 30, 45, 60, 90, 120],
      get: (s) =>
        s.after && s.after.enabled === false ? -1 : (s.after?.minutes ?? 30),
      set: (s, v) => {
        s.after =
          v === -1
            ? { enabled: false, minutes: s.after?.minutes ?? 30 }
            : { enabled: true, minutes: v };
      },
      show: (v) =>
        v === -1 ? 'Stannar' : v === 0 ? 'Vid väcktid' : `+${v} min`,
    },
    {
      id: 'mode',
      label: 'Morgonen',
      values: ['auto', 'button'],
      get: (s) => s.mode,
      set: (s, v) => {
        s.mode = v;
      },
      show: (v) => (v === 'auto' ? 'Tänd ljus' : 'Bara knapp'),
      ordered: false,
    },
  ];

  let dom = null;
  let timer = 0;
  let draft = null;
  let saveTimer = 0;
  let saving = false;
  let saveAgain = false;
  let selectedDay = null;
  let note = '';
  let noteTimer = 0;
  let actionBusy = false;

  const payload = () =>
    typeof latestPayload === 'undefined' ? undefined : latestPayload;
  const offline = () => typeof isUnavailable === 'function' && isUnavailable();
  const now = () =>
    typeof estimatedServerNow === 'function'
      ? estimatedServerNow()
      : Date.now();

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(className, text, onClick, label) {
    const node = el('button', className, text);
    node.type = 'button';
    if (label) node.setAttribute('aria-label', label);
    node.addEventListener('click', onClick);
    return node;
  }
  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }
  // The Hub's browser may predate structuredClone.
  const copy = (value) => JSON.parse(JSON.stringify(value));
  function wake() {
    const value = payload()?.routines?.bedtime;
    return value && typeof value === 'object' && value.settings ? value : null;
  }
  function saved() {
    const settings = copy(wake().settings);
    delete settings.skipDates;
    return settings;
  }
  function current() {
    return draft ?? saved();
  }
  function capital(text) {
    return text.replace(/^./, (c) => c.toLocaleUpperCase('sv-SE'));
  }
  function dateLabel(date) {
    const [year, month, day] = date.split('-').map(Number);
    return dayFormat.format(Date.UTC(year, month - 1, day, 12));
  }
  function todayIndex() {
    return Math.max(0, ISO_DAYS.indexOf(weekdayFormat.format(now())));
  }
  function shiftTime(time, minutes) {
    const [h, m] = time.split(':').map(Number);
    const total = (((h * 60 + m + minutes) % 1440) + 1440) % 1440;
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }
  function flash(text) {
    note = text;
    window.clearTimeout(noteTimer);
    noteTimer = window.setTimeout(() => {
      note = '';
      draw();
    }, 4000);
  }

  function change(mutate) {
    if (offline() || !wake()) return;
    const next = copy(current());
    mutate(next);
    draft = next;
    draw();
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => void save(), SAVE_DELAY_MS);
  }
  async function save(retry = true) {
    if (!draft) return;
    if (saving) {
      saveAgain = true;
      return;
    }
    saving = true;
    const sent = draft;
    draw();
    try {
      const result = await postJson(
        URL,
        {
          action: 'settings',
          settings: sent,
          expectedGeneration: payload().routines.generation,
          requestId: requestId(),
        },
        true,
      );
      if (result?.snapshot?.state && typeof acceptPayload === 'function')
        acceptPayload(result.snapshot);
      if (draft === sent) draft = null;
      flash('Sparat på alla skärmar');
    } catch (error) {
      if (error?.status === 409 && retry) {
        // Someone else saved in between; the whole settings are resent on top.
        saving = false;
        if (typeof refresh === 'function') await refresh(true).catch(() => {});
        return save(false);
      }
      draft = null;
      if (typeof showToast === 'function')
        showToast('Det gick inte att spara väckningen.', 'error');
    } finally {
      saving = false;
      if (saveAgain) {
        saveAgain = false;
        void save();
      }
      draw();
    }
  }
  async function act(action, date) {
    if (actionBusy || offline() || !wake()) return;
    actionBusy = true;
    draw();
    try {
      const result = await postJson(
        URL,
        {
          action,
          ...(date ? { date } : {}),
          expectedGeneration: payload().routines.generation,
          requestId: requestId(),
        },
        true,
      );
      if (result?.snapshot?.state && typeof acceptPayload === 'function')
        acceptPayload(result.snapshot);
      flash(
        action === 'skip'
          ? 'Nästa väckning hoppas över'
          : 'Väckningen är tillbaka',
      );
    } catch {
      if (typeof showToast === 'function')
        showToast('Det gick inte att ändra väckningen.', 'error');
    } finally {
      actionBusy = false;
      draw();
    }
  }

  function card(spec) {
    const node = el('div', 'wp-card wp-choice');
    const value = el('strong', 'wp-value');
    value.setAttribute('aria-live', 'polite');
    const less = el('button', 'wp-step', '−');
    const more = el('button', 'wp-step', '+');
    for (const [control, label, step] of [
      [less, 'Minska', -1],
      [more, 'Öka', 1],
    ]) {
      control.type = 'button';
      control.setAttribute('aria-label', `${label}: ${spec.label}`);
      control.addEventListener('click', () => {
        const values = control.values;
        const next = values?.[control.index + step];
        if (next !== undefined) change((s) => spec.set(s, next));
      });
    }
    node.append(el('span', 'wp-label', spec.label), less, value, more);
    return {
      node,
      update(settings, disabled) {
        const shown = spec.get(settings);
        const values = spec.values.includes(shown)
          ? spec.values
          : spec.ordered === false
            ? [...spec.values, shown]
            : [...spec.values, shown].sort((a, b) => a - b);
        const index = values.indexOf(shown);
        setText(value, spec.show(shown));
        for (const [control, end] of [
          [less, 0],
          [more, values.length - 1],
        ]) {
          control.values = values;
          control.index = index;
          control.disabled = disabled || index === end;
        }
      },
    };
  }

  function ensureDom() {
    if (dom) return;
    const title = el('h1', 'wp-title', 'Väckning');
    const state = el('span', 'wp-state');
    state.setAttribute('role', 'status');

    const next = el('section', 'wp-card wp-next');
    const when = el('strong', 'wp-when');
    const day = el('span', 'wp-day');
    const detail = el('span', 'wp-detail');
    const skip = button('wp-pill', 'Hoppa över', () => void act('skip'));
    const skips = el('div', 'wp-skips');
    const last = el('span', 'wp-last');
    next.append(day, when, detail, skip, skips, last);

    const week = el('section', 'wp-card wp-week');
    const scheduleSwitch = button('wp-switch-row', '', () =>
      change((s) => {
        s.schedule.enabled = !s.schedule.enabled;
      }),
    );
    scheduleSwitch.setAttribute('role', 'switch');
    scheduleSwitch.append(
      el('span', 'wp-label', 'Väck enligt veckoschema'),
      el('span', 'wp-switch'),
    );
    const days = el('div', 'wp-days');
    const dayButtons = DAYS.map((name, index) => {
      const node = button('wp-daypill', '', () => {
        selectedDay = selectedDay === index ? null : index;
        draw();
      });
      node.append(el('span', 'wp-dayname', name), el('span', 'wp-daytime'));
      days.append(node);
      return node;
    });
    const edit = el('div', 'wp-dayedit');
    const editName = el('span', 'wp-label');
    const earlier = button('wp-step', '−', () =>
      change((s) => {
        const t = s.schedule.days[selectedDay];
        if (t) s.schedule.days[selectedDay] = shiftTime(t, -15);
      }),
    );
    const editTime = el('strong', 'wp-value');
    const later = button('wp-step', '+', () =>
      change((s) => {
        const t = s.schedule.days[selectedDay];
        if (t) s.schedule.days[selectedDay] = shiftTime(t, 15);
      }),
    );
    const onOff = button('wp-pill', '', () =>
      change((s) => {
        const t = s.schedule.days[selectedDay];
        s.schedule.days[selectedDay] = t
          ? null
          : (s.schedule.days.find(Boolean) ??
            (selectedDay < 5 ? '07:00' : '09:00'));
        if (!t) s.schedule.enabled = true;
      }),
    );
    edit.append(editName, earlier, editTime, later, onOff);
    week.append(scheduleSwitch, days, edit);

    const left = el('div', 'wp-column wp-left');
    left.append(next, week);
    const right = el('div', 'wp-column wp-right');
    const cards = CARDS.map((spec) => card(spec));
    right.append(...cards.map((c) => c.node));
    const empty = el(
      'p',
      'wp-empty',
      'Väckning är inte tillgänglig på den här servern ännu.',
    );
    root.replaceChildren(title, state, left, right, empty);
    dom = {
      state,
      left,
      right,
      empty,
      when,
      day,
      detail,
      skip,
      skips,
      last,
      scheduleSwitch,
      dayButtons,
      edit,
      editName,
      earlier,
      editTime,
      later,
      onOff,
      cards,
    };
  }

  function draw() {
    ensureDom();
    const data = wake();
    dom.left.hidden = dom.right.hidden = !data;
    dom.empty.hidden = !!data;
    if (!data) return;
    const settings = current();
    const disabled = offline();
    const plan = data.plan;
    const upcoming = data.upcoming;
    const shown = plan
      ? { wakeAt: plan.wakeAt ?? plan.at, at: plan.at, time: plan.time, plan }
      : upcoming
        ? { wakeAt: upcoming.wakeAt, at: upcoming.at, time: upcoming.time }
        : null;
    setText(dom.when, shown ? shown.time : '–');
    setText(
      dom.day,
      shown
        ? capital(dayFormat.format(shown.wakeAt))
        : settings.schedule.enabled
          ? 'Ingen väckning de närmaste dagarna'
          : 'Ingen väckning planerad',
    );
    setText(
      dom.detail,
      !shown
        ? 'Välj dagar nedan, eller Godnatt på sänghubben.'
        : shown.plan?.mode === 'button'
          ? 'God morgon-knappen visas en timme'
          : `Ljuset börjar ${clockFormat.format(shown.at)}${
              shown.plan?.music ? ' · musik' : ''
            }${shown.plan?.source === 'once' ? ' · från Godnatt' : ''}`,
    );
    dom.skip.hidden = !shown;
    dom.skip.disabled = disabled || actionBusy;
    const skips = data.settings.skipDates.slice(0, 2).map((date) => {
      const row = el('span', 'wp-skip', `Hoppar över ${dateLabel(date)}`);
      row.append(
        button(
          'wp-link',
          'Ångra',
          () => void act('unskip', date),
          `Väck ändå ${dateLabel(date)}`,
        ),
      );
      return row;
    });
    const key = data.settings.skipDates.join('|') + String(actionBusy);
    if (dom.skips.dataset.key !== key) {
      dom.skips.dataset.key = key;
      dom.skips.replaceChildren(...skips);
      for (const link of dom.skips.querySelectorAll('button'))
        link.disabled = disabled || actionBusy;
    }
    const last = data.lastWake;
    setText(
      dom.last,
      last
        ? `Senast: ${
            {
              running: 'pågår',
              completed: 'klar',
              cancelled: 'stoppad',
              failed: 'misslyckades',
            }[last.status] ?? last.status
          }${last.warnings.length ? ' med varningar' : ''}`
        : '',
    );

    dom.scheduleSwitch.setAttribute(
      'aria-checked',
      String(settings.schedule.enabled),
    );
    dom.scheduleSwitch.disabled = disabled;
    dom.dayButtons.forEach((node, index) => {
      const time = settings.schedule.days[index];
      setText(node.lastChild, time ?? 'av');
      node.dataset.on = String(time !== null && settings.schedule.enabled);
      node.setAttribute('aria-pressed', String(selectedDay === index));
      node.setAttribute(
        'aria-label',
        `${DAY_NAMES[index]}: ${time ? `väck ${time}` : 'ingen väckning'}`,
      );
      node.disabled = disabled;
    });
    const editing = selectedDay !== null;
    dom.edit.hidden = !editing;
    if (editing) {
      const time = settings.schedule.days[selectedDay];
      setText(dom.editName, DAY_NAMES[selectedDay]);
      setText(dom.editTime, time ?? 'Ingen');
      dom.earlier.disabled = dom.later.disabled = disabled || !time;
      dom.earlier.setAttribute(
        'aria-label',
        `15 minuter tidigare, ${DAY_NAMES[selectedDay]}`,
      );
      dom.later.setAttribute(
        'aria-label',
        `15 minuter senare, ${DAY_NAMES[selectedDay]}`,
      );
      setText(dom.onOff, time ? 'Stäng av' : 'Väck');
      dom.onOff.disabled = disabled;
    }
    for (const [index, c] of dom.cards.entries()) {
      c.update(settings, disabled);
      // Light details do not apply when only the button is shown.
      c.node.dataset.muted = String(settings.mode === 'button' && index < 3);
    }
    setText(
      dom.state,
      disabled ? 'Frånkopplad' : saving || draft ? 'Sparar …' : note,
    );
  }

  function stop() {
    window.clearInterval(timer);
    timer = 0;
  }

  if (globalThis.lugnPages?.define) {
    globalThis.lugnPages.define('vackning', {
      prepare: () => {
        selectedDay ??= todayIndex();
        draw();
      },
      enter() {
        stop();
        selectedDay ??= todayIndex();
        draw();
        timer = window.setInterval(draw, 1000);
      },
      leave: stop,
      sleep: stop,
    });
  } else {
    draw();
  }
})();
