import { z } from 'zod';
import { isHumanActor } from '../core/automation-holds.js';
import type { Clock } from '../core/clock.js';
import { ProvenanceSchema, type Provenance } from '../core/schemas.js';
import {
  BEDTIME_RECEIPT_RETENTION_MS,
  MAX_BEDTIME_RECEIPTS,
  RoutineError,
  tomorrowStockholm,
  RoutineDefinitionSchema,
  type BedtimeProjection,
  type RoutineDefinition,
  type RoutineDocument,
  type RoutineRun,
  type RoutineSnapshot,
  type RoutineStep,
} from '../core/routines.js';
import {
  defaultWakeSettings,
  nextScheduledWake,
  stockholmDate,
  WAKE_RETURN_SCENE_ID,
  WakeSettingsSchema,
  type WakeSettings,
} from '../core/wake.js';
import type { RoutineStore } from '../runtime/routine-store.js';
import type { LugnEngine } from './lugn-engine.js';

export const BEDTIME_NIGHT_ID = 'bedtime-night';
export const BEDTIME_MORNING_ID = 'bedtime-morning';
export type BedtimeOptions = {
  lightTargets: string[];
  musicTarget?: string;
  /** Settings used until a wake configuration is saved. */
  defaults?: WakeSettings;
};
type Plan = NonNullable<NonNullable<RoutineDefinition['bedtime']>['plan']>;
type Receipt = NonNullable<RoutineDocument['bedtimeReceipts']>[number];
/** Receipts still inside the retry window; undated ones predate it and count as expired. */
function liveReceipts(
  receipts: readonly Receipt[] | undefined,
  now: number,
): Receipt[] {
  return (receipts ?? []).filter(
    (r) => r.at !== undefined && now - r.at < BEDTIME_RECEIPT_RETENTION_MS,
  );
}
/**
 * Adds a committed request, dropping receipts whose retry window has passed.
 * A retry of a dropped id would also carry a stale generation, since this very
 * write replaces the document generation.
 */
function appendReceipt(
  receipts: readonly Receipt[] | undefined,
  receipt: Pick<Receipt, 'requestId' | 'fingerprint'>,
  now: number,
): Receipt[] {
  const live = liveReceipts(receipts, now);
  if (live.length >= MAX_BEDTIME_RECEIPTS)
    throw new RoutineError(429, 'routine_request_capacity');
  return [...live, { ...receipt, at: now }];
}
/** A one-off start never lands closer than this to the request. */
const MIN_START_MS = 5_000;
const common = {
  expectedGeneration: z.uuid(),
  requestId: z.string().trim().min(1).max(128),
};
const settings = {
  ...common,
  wakeTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  mode: z.enum(['auto', 'button', 'none']),
  music: z.boolean().default(false),
};
const CivilDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const BedtimeRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('start'), ...settings }).strict(),
  z.object({ action: z.literal('plan'), ...settings }).strict(),
  z.object({ action: z.literal('clear'), ...common }).strict(),
  z
    .object({
      action: z.literal('morning'),
      ...common,
      music: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      action: z.literal('settings'),
      ...common,
      settings: WakeSettingsSchema.omit({ skipDates: true }),
    })
    .strict(),
  z
    .object({
      action: z.literal('skip'),
      ...common,
      date: CivilDate.optional(),
    })
    .strict(),
  z
    .object({ action: z.literal('unskip'), ...common, date: CivilDate })
    .strict(),
]);

/** Persists owned definitions; scheduling and all device effects remain in RoutineService. */
export class BedtimeController {
  private buttonAt: number | undefined;
  private buttonOriginalAt: number | undefined;
  private readonly dismissed = new Set<number>();
  private readonly requests = new Map<
    string,
    {
      fingerprint: string;
      result: Promise<RoutineSnapshot>;
      at: number;
      settled: boolean;
    }
  >();
  private reconciling = false;
  private reconcileRetryAt = 0;
  constructor(
    private readonly clock: Clock,
    private readonly engine: LugnEngine,
    private readonly store: RoutineStore,
    private readonly options: BedtimeOptions,
    private readonly service: {
      snapshot(): RoutineSnapshot;
      validateStart(definition: RoutineDefinition): void;
      captureStartGuard(definition: RoutineDefinition): () => boolean;
      startDefinition(
        definition: RoutineDefinition,
        provenance: Provenance,
      ): void;
      /** True while a morning run, snooze, pending occurrence or button window owns the definition. */
      morningBusy?(): boolean;
      latestRun?(routineId: string): RoutineRun | undefined;
    },
  ) {
    store.beginSession();
  }

  /** Saved settings, or the configured defaults before the first save. */
  settings(document: RoutineDocument = this.store.snapshot()): WakeSettings {
    return structuredClone(
      document.wake ?? this.options.defaults ?? defaultWakeSettings,
    );
  }
  /** How late a due morning may still start. */
  graceMs(): number {
    return this.settings().rules.graceMinutes * 60_000;
  }

  projection(): BedtimeProjection {
    const document = this.store.snapshot();
    const plan = document.definitions.find(
      (d) => d.id === BEDTIME_MORNING_ID && d.bedtime?.owner === 'bedtime',
    )?.bedtime?.plan;
    const now = this.clock.now();
    const readyAt =
      plan && this.buttonOriginalAt === plan.at ? this.buttonAt : undefined;
    if (plan && readyAt !== undefined && now >= readyAt + 3_600_000)
      this.dismiss(plan.at);
    const wake = this.settings(document);
    const { available, skipped } = this.lights(wake);
    const live =
      plan && plan.consumedAt === undefined && plan.at > now ? plan : null;
    const upcoming = nextScheduledWake(
      live
        ? {
            ...wake,
            skipDates: [
              ...wake.skipDates,
              stockholmDate(live.wakeAt ?? live.at),
            ],
          }
        : wake,
      live ? Math.max(now, live.at) : now,
    );
    const last = this.service.latestRun?.(BEDTIME_MORNING_ID);
    return {
      nightRoutineId: BEDTIME_NIGHT_ID,
      morningRoutineId: BEDTIME_MORNING_ID,
      nightAvailable: available.length > 0,
      morningAvailable: available.length > 0,
      musicAvailable: this.musicAvailable(),
      plan: live ? structuredClone(live) : null,
      ready:
        plan?.mode === 'button' &&
        !this.dismissed.has(plan.at) &&
        readyAt !== undefined &&
        now >= readyAt &&
        now < readyAt + 3_600_000
          ? { until: readyAt + 3_600_000, music: plan.music }
          : null,
      skippedTargets: skipped,
      settings: wake,
      defaultTargets: [...new Set(this.options.lightTargets)],
      lightChoices: Object.keys(this.engine.state.lighting.devices).sort(),
      upcoming,
      lastWake: last
        ? {
            startedAt: last.startedAt,
            status: last.status,
            reason: last.reason,
            warnings: [...(last.warnings ?? [])],
          }
        : null,
    };
  }
  readyOccurrence(): { routineId: string; at: number } | null {
    const ready = this.projection().ready;
    return ready
      ? { routineId: BEDTIME_MORNING_ID, at: ready.until - 3_600_000 }
      : null;
  }
  /** True while a God morgon button window is open. */
  buttonOpen(): boolean {
    return this.readyOccurrence() !== null;
  }
  openButton(at: number): void {
    this.buttonOriginalAt = this.store
      .snapshot()
      .definitions.find((d) => d.id === BEDTIME_MORNING_ID)?.bedtime?.plan?.at;
    this.buttonAt = at;
  }
  invalidateReady(): void {
    if (this.buttonAt !== undefined) this.dismissReady();
  }
  dismissReady(): void {
    const at = this.store
      .snapshot()
      .definitions.find((d) => d.id === BEDTIME_MORNING_ID)?.bedtime?.plan?.at;
    if (at !== undefined) this.dismiss(at);
  }
  /** Only the plan on file is ever asked about, so a few past ones are kept. */
  private dismiss(at: number): void {
    this.dismissed.add(at);
    if (this.dismissed.size > 16)
      this.dismissed.delete(this.dismissed.values().next().value!);
  }
  private configuredTargets(wake: WakeSettings): string[] {
    return [...new Set(wake.light.targets ?? this.options.lightTargets)];
  }
  private lights(wake: WakeSettings = this.settings()): {
    available: string[];
    skipped: string[];
  } {
    const targets = this.configuredTargets(wake);
    const available = targets.filter((target) => {
      const d = this.engine.state.lighting.devices[target];
      return (
        d !== undefined &&
        d.availability !== 'unavailable' &&
        (d.observed.power === false || d.observed.brightness !== undefined)
      );
    });
    return {
      available,
      skipped: targets.filter((t) => !available.includes(t)),
    };
  }
  private musicAvailable(): boolean {
    return (
      this.options.musicTarget !== undefined &&
      this.engine.state.music.devices[this.options.musicTarget]
        ?.availability === 'available'
    );
  }
  private lead(wake: WakeSettings, mode: Plan['mode']): number {
    return mode === 'auto' && wake.light.timing === 'reach'
      ? wake.light.sunriseMinutes * 60_000
      : 0;
  }
  /**
   * Explicitly chosen lights are the scope as saved. The configured default
   * keeps the established rule: lights without status when a plan is made are
   * left out and never silently added later.
   */
  private targetsFor(wake: WakeSettings, previous?: string[]): string[] {
    if (wake.light.targets) return [...wake.light.targets];
    if (previous?.length) return previous;
    const { available } = this.lights(wake);
    return available.length ? available : this.configuredTargets(wake);
  }
  private nightDefinition(
    wake: WakeSettings,
    targets: string[],
  ): RoutineDefinition {
    return RoutineDefinitionSchema.parse({
      id: BEDTIME_NIGHT_ID,
      name: 'God natt',
      kind: 'good_night',
      enabled: true,
      schedule: null,
      bedtime: { owner: 'bedtime', role: 'night', plan: null },
      steps: [
        {
          type: 'light',
          targets,
          brightness: 0,
          durationMs: wake.night.fadeMinutes * 60_000,
          colorTemperature: 3000,
        },
      ],
    });
  }
  /** Light and optional music in time order; music splits the fade when it starts mid-sunrise. */
  morningDefinition(
    wake: WakeSettings,
    plan: Plan | null,
    targets: string[],
    music: boolean,
  ): RoutineDefinition {
    const sunrise = wake.light.sunriseMinutes * 60_000;
    const light = (brightness: number, durationMs: number): RoutineStep => ({
      type: 'light',
      targets,
      brightness,
      durationMs,
      colorTemperature: wake.light.colorTemperature,
    });
    const target = this.options.musicTarget;
    const musicSteps: RoutineStep[] =
      music && target
        ? [
            ...(wake.music.volume === null
              ? []
              : [
                  {
                    type: 'volume' as const,
                    target,
                    volume: wake.music.volume,
                    durationMs: 0,
                  },
                ]),
            { type: 'playback', target, state: 'playing' },
          ]
        : [];
    const steps: RoutineStep[] = [
      { type: 'condition', condition: 'home' },
      ...(wake.rules.requireOccupied
        ? [{ type: 'condition' as const, condition: 'occupied' as const }]
        : []),
    ];
    const musicAt = !musicSteps.length
      ? null
      : wake.music.at === 'sunrise'
        ? 0
        : this.lead(wake, plan?.mode ?? 'auto') +
          wake.music.offsetMinutes * 60_000;
    const brightness = wake.light.brightness;
    if (musicAt === null) steps.push(light(brightness, sunrise));
    else if (musicAt <= 0)
      steps.push(...musicSteps, light(brightness, sunrise));
    else if (musicAt >= sunrise) {
      steps.push(light(brightness, sunrise));
      if (musicAt > sunrise)
        steps.push({ type: 'delay', durationMs: musicAt - sunrise });
      steps.push(...musicSteps);
    } else {
      steps.push(
        light(
          Math.max(1, Math.round((brightness * musicAt) / sunrise)),
          musicAt,
        ),
        ...musicSteps,
        light(brightness, sunrise - musicAt),
      );
    }
    // Hand the room back to Dynamisk a while after the wake time.
    if (wake.after.enabled && this.engine.scenes.has(WAKE_RETURN_SCENE_ID)) {
      const elapsed = steps.reduce(
        (sum, step) =>
          sum +
          (step.type === 'light' || step.type === 'delay'
            ? step.durationMs
            : 0),
        0,
      );
      let remaining =
        this.lead(wake, plan?.mode ?? 'auto') +
        wake.after.minutes * 60_000 -
        elapsed;
      while (remaining > 0) {
        const durationMs = Math.min(remaining, 60 * 60_000);
        steps.push({ type: 'delay', durationMs });
        remaining -= durationMs;
      }
      steps.push({ type: 'scene', sceneId: WAKE_RETURN_SCENE_ID });
    }
    return RoutineDefinitionSchema.parse({
      id: BEDTIME_MORNING_ID,
      name: 'God morgon',
      kind: 'good_morning',
      enabled: true,
      schedule: null,
      bedtime: { owner: 'bedtime', role: 'morning', plan, gate: 'home' },
      steps,
    });
  }
  /** The Stockholm date a plan wakes on. */
  private planDate(plan: Plan): string {
    return stockholmDate(plan.wakeAt ?? plan.at);
  }
  private scheduledOn(wake: WakeSettings, date: string): boolean {
    if (!wake.schedule.enabled) return false;
    const [year, month, day] = date.split('-').map(Number) as [
      number,
      number,
      number,
    ];
    return (
      wake.schedule.days[
        (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7
      ] !== null
    );
  }
  /**
   * Brings the owned definitions in line with the wake settings: a one-off
   * plan keeps priority, otherwise the next scheduled alarm is armed. Returns
   * the document unchanged when nothing needs writing, and never touches a
   * plan that is due, running, snoozed or showing its button.
   */
  reconcileDocument(
    document: RoutineDocument,
    now: number,
    busy: boolean,
    force = false,
  ): RoutineDocument {
    if (!document.wake && !force) return document;
    const wake = this.settings(document);
    const today = stockholmDate(now);
    const skipDates = wake.skipDates.filter((date) => date >= today).sort();
    const morning = document.definitions.find(
      (d) => d.id === BEDTIME_MORNING_ID,
    );
    const night = document.definitions.find((d) => d.id === BEDTIME_NIGHT_ID);
    if (
      (morning && morning.bedtime?.owner !== 'bedtime') ||
      (night && night.bedtime?.owner !== 'bedtime')
    )
      return document;
    const plan = morning?.bedtime?.plan ?? null;
    const unconsumed = plan && plan.consumedAt === undefined ? plan : null;
    if (unconsumed && unconsumed.at <= now) {
      // Due or overdue: the scheduler decides; an expired plan may be replaced.
      if (now - unconsumed.at <= Math.max(1_000, this.graceMs()) || busy)
        return document;
    } else if (busy) return document;
    const effective = { ...wake, skipDates };
    let desired: Plan | null = null;
    if (unconsumed && unconsumed.at > now && unconsumed.source !== 'schedule') {
      const wakeAt = unconsumed.wakeAt ?? unconsumed.at;
      const at = wakeAt - this.lead(wake, unconsumed.mode);
      desired = { ...unconsumed, wakeAt, at: at > now ? at : unconsumed.at };
    } else {
      const next = nextScheduledWake(effective, now);
      if (next)
        desired = {
          at: next.at,
          wakeAt: next.wakeAt,
          time: next.time,
          mode: wake.mode,
          music: wake.music.enabled && this.options.musicTarget !== undefined,
          source: 'schedule',
        };
    }
    const keep = !desired && (!unconsumed || unconsumed.at <= now);
    const nextPlan = desired ?? (keep ? plan : null);
    const previousTargets =
      plan && nextPlan && plan.at === nextPlan.at
        ? morning?.steps.find((s) => s.type === 'light')?.targets
        : undefined;
    const targets = this.targetsFor(wake, previousTargets);
    if (!targets.length) return document;
    const nextMorning =
      keep && morning
        ? morning
        : this.morningDefinition(
            wake,
            nextPlan,
            targets,
            nextPlan?.music ?? false,
          );
    const nextNight =
      night && !force
        ? night
        : this.nightDefinition(
            wake,
            this.targetsFor(
              wake,
              night?.steps.find((s) => s.type === 'light')?.targets,
            ),
          );
    if (
      JSON.stringify(nextMorning) === JSON.stringify(morning) &&
      JSON.stringify(nextNight) === JSON.stringify(night) &&
      JSON.stringify(skipDates) === JSON.stringify(wake.skipDates)
    )
      return document;
    return {
      ...document,
      ...(document.wake ? { wake: { ...wake, skipDates } } : {}),
      definitions: [
        ...document.definitions.filter(
          (d) => d.id !== BEDTIME_NIGHT_ID && d.id !== BEDTIME_MORNING_ID,
        ),
        nextNight,
        nextMorning,
      ],
    };
  }
  /** Heartbeat entry: arms the next scheduled alarm once nothing owns the morning. */
  reconcile(): void {
    const now = this.clock.now();
    if (this.reconciling || now < this.reconcileRetryAt) return;
    const document = this.store.snapshot();
    if (!document.wake) return;
    const busy = this.service.morningBusy?.() ?? false;
    if (this.reconcileDocument(document, now, busy) === document) return;
    this.reconciling = true;
    void this.store
      .update(document.generation, (current) =>
        this.reconcileDocument(
          current,
          this.clock.now(),
          this.service.morningBusy?.() ?? false,
        ),
      )
      .catch(() => {
        // A concurrent edit or failed write is retried shortly, never in a tight loop.
        this.reconcileRetryAt = this.clock.now() + 30_000;
      })
      .finally(() => {
        this.reconciling = false;
      });
  }
  request(raw: unknown, rawProvenance: Provenance): Promise<RoutineSnapshot> {
    const input = BedtimeRequestSchema.parse(raw);
    const provenance = ProvenanceSchema.parse(rawProvenance);
    if (!isHumanActor(provenance.actor))
      throw new RoutineError(403, 'human_actor_required');
    const fingerprint = JSON.stringify({ input, actor: provenance.actor });
    const previous = this.requests.get(input.requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new RoutineError(409, 'routine_request_reused');
      return previous.result;
    }
    const receipt = this.store
      .snapshot()
      .bedtimeReceipts?.find((r) => r.requestId === input.requestId);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint)
        throw new RoutineError(409, 'routine_request_reused');
      // Committed requests never restart their night or morning after a process restart.
      return Promise.resolve(this.service.snapshot());
    }
    const now = this.clock.now();
    this.pruneRequests(now);
    if (
      liveReceipts(this.store.snapshot().bedtimeReceipts, now).length >=
        MAX_BEDTIME_RECEIPTS ||
      this.requests.size >= MAX_BEDTIME_RECEIPTS
    )
      throw new RoutineError(429, 'routine_request_capacity');
    const result = Promise.resolve().then(async () => {
      if (input.expectedGeneration !== this.store.snapshot().generation)
        throw new RoutineError(409, 'routines_changed');
      const definitions = this.store.snapshot().definitions;
      for (const id of [BEDTIME_NIGHT_ID, BEDTIME_MORNING_ID]) {
        const existing = definitions.find((d) => d.id === id);
        if (existing && existing.bedtime?.owner !== 'bedtime')
          throw new RoutineError(409, 'bedtime_id_in_use');
      }
      if (
        input.action === 'settings' ||
        input.action === 'skip' ||
        input.action === 'unskip'
      )
        return this.configure(input, fingerprint);
      const wake = this.settings();
      const lights = this.lights(wake).available;
      const music = 'music' in input && input.music;
      if (music && !this.musicAvailable())
        throw new RoutineError(409, 'bedtime_music_unavailable');
      if (input.action !== 'clear' && !lights.length)
        throw new RoutineError(409, 'bedtime_lights_unavailable');
      const now = this.clock.now();
      const existing = definitions.find((d) => d.id === BEDTIME_MORNING_ID)
        ?.bedtime?.plan;
      let plan: Plan | null = null;
      let skipDate: string | undefined;
      if (input.action === 'start' || input.action === 'plan') {
        const wakeAt = tomorrowStockholm(input.wakeTime, now);
        // The one-off replaces (or with `none`, cancels) that morning's alarm.
        skipDate = stockholmDate(wakeAt);
        if (input.mode !== 'none')
          plan = {
            at: Math.max(
              wakeAt - this.lead(wake, input.mode),
              now + MIN_START_MS,
            ),
            time: input.wakeTime,
            mode: input.mode,
            music,
            wakeAt,
            source: 'once',
          };
      } else if (
        existing &&
        existing.consumedAt === undefined &&
        existing.at > now &&
        // Clear removes that morning's wake; a manual morning only covers today.
        (input.action === 'clear' ||
          this.planDate(existing) === stockholmDate(now))
      )
        skipDate = this.planDate(existing);
      const targets = this.targetsFor(
        wake,
        wake.light.targets ? undefined : lights,
      );
      const night =
        input.action !== 'clear'
          ? this.nightDefinition(wake, targets)
          : undefined;
      const morning =
        input.action !== 'clear'
          ? this.morningDefinition(wake, plan, targets, music)
          : undefined;
      const start =
        input.action === 'start'
          ? night
          : input.action === 'morning'
            ? morning
            : undefined;
      const validate = () => {
        if (start) this.service.validateStart(start);
      };
      validate();
      const canStart = start
        ? this.service.captureStartGuard(start)
        : undefined;
      await this.store.update(
        input.expectedGeneration,
        (document) => {
          const skips =
            skipDate &&
            document.wake &&
            this.scheduledOn(document.wake, skipDate) &&
            !document.wake.skipDates.includes(skipDate)
              ? [...document.wake.skipDates, skipDate].sort().slice(-14)
              : document.wake?.skipDates;
          const next: RoutineDocument = {
            ...document,
            ...(document.wake && skips
              ? { wake: { ...document.wake, skipDates: skips } }
              : {}),
            definitions:
              input.action === 'clear'
                ? document.definitions.map((d) =>
                    d.id === BEDTIME_MORNING_ID && d.bedtime
                      ? { ...d, bedtime: { ...d.bedtime, plan: null } }
                      : d,
                  )
                : [
                    ...document.definitions.filter(
                      (d) =>
                        d.id !== BEDTIME_NIGHT_ID &&
                        d.id !== BEDTIME_MORNING_ID,
                    ),
                    night!,
                    morning!,
                  ],
            bedtimeReceipts: appendReceipt(
              document.bedtimeReceipts,
              { requestId: input.requestId, fingerprint },
              this.clock.now(),
            ),
          };
          // A manual morning owns the definition from here; the scheduler waits for it.
          return input.action === 'morning'
            ? next
            : this.reconcileDocument(
                next,
                this.clock.now(),
                this.service.morningBusy?.() ?? false,
              );
        },
        validate,
      );
      if (start && canStart?.()) {
        this.service.startDefinition(start, provenance);
        if (input.action === 'morning') this.dismissReady();
      }
      return this.service.snapshot();
    });
    this.requests.set(input.requestId, {
      fingerprint,
      result,
      at: now,
      settled: false,
    });
    void result.then(
      () => {
        const entry = this.requests.get(input.requestId);
        if (entry) entry.settled = true;
      },
      () => this.requests.delete(input.requestId),
    );
    return result;
  }
  /** Forgets settled requests whose retry window has passed; their receipts expire alongside. */
  private pruneRequests(now: number): void {
    for (const [id, entry] of this.requests)
      if (entry.settled && now - entry.at >= BEDTIME_RECEIPT_RETENTION_MS)
        this.requests.delete(id);
  }
  /** Settings, skip and unskip: durable changes that never start anything. */
  private async configure(
    input: Extract<
      z.infer<typeof BedtimeRequestSchema>,
      { action: 'settings' | 'skip' | 'unskip' }
    >,
    fingerprint: string,
  ): Promise<RoutineSnapshot> {
    if (input.action === 'settings') {
      const known = this.engine.state.lighting.devices;
      if (input.settings.light.targets?.some((target) => !known[target]))
        throw new RoutineError(400, 'bedtime_target_unknown');
      if (
        !input.settings.light.targets &&
        !this.configuredTargets(this.settings()).length
      )
        throw new RoutineError(409, 'bedtime_lights_unavailable');
      if (input.settings.music.enabled && !this.options.musicTarget)
        throw new RoutineError(409, 'bedtime_music_unavailable');
    }
    await this.store.update(input.expectedGeneration, (document) => {
      const now = this.clock.now();
      const wake = this.settings(document);
      const plan = document.definitions.find((d) => d.id === BEDTIME_MORNING_ID)
        ?.bedtime?.plan;
      const live =
        plan && plan.consumedAt === undefined && plan.at > now ? plan : null;
      let next: RoutineDocument = document;
      if (input.action === 'settings') {
        next = {
          ...document,
          wake: { ...input.settings, skipDates: wake.skipDates },
        };
      } else {
        const upcoming = nextScheduledWake(
          live
            ? {
                ...wake,
                skipDates: [...wake.skipDates, this.planDate(live)],
              }
            : wake,
          live ? live.at : now,
        );
        const date =
          input.date ??
          (live ? this.planDate(live) : upcoming?.date) ??
          undefined;
        if (!date) throw new RoutineError(409, 'wake_nothing_to_skip');
        const skipDates =
          input.action === 'skip'
            ? [...new Set([...wake.skipDates, date])].sort().slice(-14)
            : wake.skipDates.filter((d) => d !== date);
        next = {
          ...document,
          wake: { ...wake, skipDates },
          definitions:
            input.action === 'skip' && live && this.planDate(live) === date
              ? document.definitions.map((d) =>
                  d.id === BEDTIME_MORNING_ID && d.bedtime
                    ? { ...d, bedtime: { ...d.bedtime, plan: null } }
                    : d,
                )
              : document.definitions,
        };
      }
      next = {
        ...next,
        bedtimeReceipts: appendReceipt(
          next.bedtimeReceipts,
          { requestId: input.requestId, fingerprint },
          now,
        ),
      };
      return this.reconcileDocument(
        next,
        now,
        this.service.morningBusy?.() ?? false,
        input.action === 'settings',
      );
    });
    return this.service.snapshot();
  }
}
