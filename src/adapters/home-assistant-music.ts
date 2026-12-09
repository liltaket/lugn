import type { HomeAssistantArtworkMetadata } from '../core/artwork.js';
import { z } from 'zod';
import { stateEntityId } from './home-assistant-entity-filter.js';
import {
  HomeAssistantBaseUrlSchema,
  callHomeAssistantService,
  parseObservationTime,
  stateChangedReader,
} from './home-assistant-common.js';
import { ComputerDeviceIdSchema } from '../core/computer.js';
import type { Clock } from '../core/clock.js';
import {
  MusicRequestSchema,
  SemanticMusicIdSchema,
  type MusicObservationValues,
} from '../core/schemas.js';
import type {
  MusicAdapter,
  MusicCommand,
  MusicObservation,
} from './simulated-music.js';

export const HomeAssistantMusicMappingSchema = z
  .object({
    entityId: z.string().regex(/^media_player\.[a-z0-9_]+$/),
    computerAudio: z
      .object({
        deviceId: ComputerDeviceIdSchema,
        playbackControl: z.boolean().optional(),
        /** Opt in to the selected computer player's artwork (Spotify CDN or local thumbnail). */
        artwork: z.boolean().optional(),
        source: z.string().trim().min(1),
      })
      .strict()
      .optional(),
    sources: z.array(z.string().min(1)).default([]),
    presets: z
      .object({
        spotify_dj: z.number().int().min(1).max(99).default(1),
        optical: z.number().int().min(1).max(99).default(4),
      })
      .strict()
      .default({ spotify_dj: 1, optical: 4 }),
  })
  .strict()
  .superRefine((mapping, context) => {
    if (new Set(mapping.sources).size !== mapping.sources.length)
      context.addIssue({
        code: 'custom',
        path: ['sources'],
        message: 'Sources must be distinct',
      });
  });
export const HomeAssistantMusicMappingsSchema = z
  .record(SemanticMusicIdSchema, HomeAssistantMusicMappingSchema)
  .superRefine((mappings, context) => {
    const entities = Object.values(mappings).map((mapping) => mapping.entityId);
    if (new Set(entities).size !== entities.length)
      context.addIssue({
        code: 'custom',
        message: 'Each music target must map to a distinct media_player entity',
      });
  });
const ConfigSchema = z
  .object({
    baseUrl: HomeAssistantBaseUrlSchema,
    token: z.string().min(1),
    entities: HomeAssistantMusicMappingsSchema,
  })
  .strict();
export type HomeAssistantMusicConfig = z.input<typeof ConfigSchema>;
const EntityIdSchema = z.string().regex(/^media_player\.[a-z0-9_]+$/);
const StateSchema = z.object({
  entity_id: EntityIdSchema,
  state: z.string(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  last_updated: z.string().optional(),
  last_changed: z.string().optional(),
});
const readStateChanged = stateChangedReader(EntityIdSchema, StateSchema);

/** Fixed media_player services with explicit target, source and preset mappings. */
export class HomeAssistantMusicAdapter implements MusicAdapter {
  private readonly config: z.output<typeof ConfigSchema>;
  private readonly semanticByEntity: Map<string, string>;
  private readonly listeners = new Set<
    (observation: MusicObservation) => void
  >();
  private nextArtworkGeneration = 0;
  private readonly artworkByTarget = new Map<
    string,
    HomeAssistantArtworkMetadata
  >();
  private readonly lastUpdatedByEntity = new Map<string, number>();
  constructor(
    config: HomeAssistantMusicConfig,
    private readonly transport: typeof fetch,
    private readonly clock: Clock,
  ) {
    this.config = ConfigSchema.parse(config);
    this.semanticByEntity = new Map(
      Object.entries(this.config.entities).map(([target, mapping]) => [
        mapping.entityId,
        target,
      ]),
    );
  }
  async dispatch(command: MusicCommand, signal?: AbortSignal): Promise<void> {
    const target = SemanticMusicIdSchema.parse(command.target);
    const requested = MusicRequestSchema.parse(command.requested);
    const mapping = this.config.entities[target];
    if (!mapping)
      throw new Error(
        `No Home Assistant music entity is configured for ${target}`,
      );
    let domain = 'media_player';
    let service: string;
    const body: Record<string, unknown> = { entity_id: mapping.entityId };
    switch (requested.property) {
      case 'playback':
        service = requested.value === 'playing' ? 'media_play' : 'media_pause';
        break;
      case 'volume':
        service = 'volume_set';
        body['volume_level'] = requested.value;
        break;
      case 'source':
        if (!mapping.sources.includes(requested.value))
          throw new Error(`Source is not allowed for ${target}`);
        service = 'select_source';
        body['source'] = requested.value;
        break;
      case 'track':
        service =
          requested.value === 'next'
            ? 'media_next_track'
            : 'media_previous_track';
        break;
      case 'seek':
        service = 'media_seek';
        body['seek_position'] = requested.value;
        break;
      case 'preset':
        // The WiiM integration exposes a dedicated action for hardware
        // presets. Using media_player.play_media can set the displayed media
        // title to the preset number without starting the saved preset.
        domain = 'wiim';
        service = 'play_preset';
        body['preset'] = mapping.presets[requested.value];
        break;
    }
    await callHomeAssistantService(
      this.transport,
      this.config,
      `${domain}/${service}`,
      body,
      signal
        ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000),
      `Home Assistant media_player.${service} failed for ${target}`,
    );
  }
  subscribe(listener: (observation: MusicObservation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Server-only; never include this object in public state or diagnostic logs. */
  artworkMetadata(target: string): HomeAssistantArtworkMetadata | null {
    const metadata = this.artworkByTarget.get(target);
    return metadata ? { ...metadata } : null;
  }
  async readStatus(
    rawTarget: string,
    signal?: AbortSignal,
  ): Promise<MusicObservation> {
    const target = SemanticMusicIdSchema.parse(rawTarget);
    const mapping = this.config.entities[target];
    if (!mapping)
      throw new Error('Music verification target is not configured');
    const response = await this.transport(
      `${this.config.baseUrl.replace(/\/+$/, '')}/api/states/${mapping.entityId}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          Accept: 'application/json',
        },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
          : AbortSignal.timeout(5_000),
        redirect: 'error',
      },
    );
    if (!response.ok) throw new Error('Music verification request failed');
    const state = StateSchema.parse(await response.json());
    const updatedAt = parseObservationTime(state.last_updated);
    const changedAt = parseObservationTime(state.last_changed);
    if (
      state.entity_id !== mapping.entityId ||
      updatedAt === undefined ||
      changedAt === undefined ||
      updatedAt < 0 ||
      changedAt < 0 ||
      updatedAt > this.clock.now() ||
      changedAt > this.clock.now() ||
      updatedAt < (this.lastUpdatedByEntity.get(mapping.entityId) ?? 0)
    )
      throw new Error('Music verification report is invalid or stale');
    // Pure read: do not emit, advance event watermarks, or invent a command ID.
    return this.normalizeState(target, state, 'home_assistant.status_read');
  }
  acceptState(payload: unknown): boolean {
    const entityId = stateEntityId(payload);
    if (entityId === undefined || !this.semanticByEntity.has(entityId))
      return false;
    const result = StateSchema.safeParse(payload);
    if (!result.success) return false;
    const target = this.semanticByEntity.get(result.data.entity_id);
    if (!target) return false;
    const lastUpdated = parseObservationTime(result.data.last_updated);
    const previousUpdate = this.lastUpdatedByEntity.get(result.data.entity_id);
    if (
      lastUpdated !== undefined &&
      previousUpdate !== undefined &&
      lastUpdated < previousUpdate
    )
      return true;
    if (lastUpdated !== undefined)
      this.lastUpdatedByEntity.set(result.data.entity_id, lastUpdated);
    const observation = this.normalizeState(
      target,
      result.data,
      'home_assistant.state_changed',
    );
    const attributes = result.data.attributes ?? {};
    const privateText = (key: string): string | null => {
      const value = attributes[key];
      return typeof value === 'string' && value.length <= 2048 ? value : null;
    };
    if (observation.available) {
      const metadata = {
        source: observation.values.source,
        title: observation.values.title,
        artist: observation.values.artist ?? null,
        album: observation.values.album ?? null,
        mediaContentId: privateText('media_content_id'),
        entityPicture: privateText('entity_picture'),
      };
      const previous = this.artworkByTarget.get(target);
      const { generation: previousGeneration, ...previousMetadata } =
        previous ?? {};
      this.artworkByTarget.set(target, {
        ...metadata,
        generation:
          previousGeneration !== undefined &&
          JSON.stringify(previousMetadata) === JSON.stringify(metadata)
            ? previousGeneration
            : ++this.nextArtworkGeneration,
      });
    } else this.artworkByTarget.delete(target);
    for (const listener of this.listeners)
      listener(structuredClone(observation));
    return true;
  }
  private normalizeState(
    target: string,
    payload: z.output<typeof StateSchema>,
    source: string,
  ): MusicObservation {
    const lastUpdated = parseObservationTime(payload.last_updated);
    const lastChanged = parseObservationTime(payload.last_changed);
    const { state, attributes = {} } = payload;
    const available = [
      'playing',
      'paused',
      'idle',
      'off',
      'on',
      'buffering',
    ].includes(state);
    const playback: MusicObservationValues['playback'] =
      state === 'playing' ||
      state === 'paused' ||
      state === 'idle' ||
      state === 'off'
        ? state
        : 'unknown';
    const volume = attributes['volume_level'];
    const text = (key: string): string | null =>
      typeof attributes[key] === 'string' ? attributes[key] : null;
    const boundedText = (key: string, limit: number): string | null => {
      const value = text(key);
      return value && value.length <= limit ? value : null;
    };
    const artist = available ? boundedText('media_artist', 1024) : null;
    const album = available ? boundedText('media_album_name', 1024) : null;
    const position = available ? mediaPosition(attributes) : null;
    const observation: MusicObservation = {
      target,
      available,
      observedAt: this.clock.now(),
      ...(lastUpdated === undefined ? {} : { sourceUpdatedAt: lastUpdated }),
      ...(lastChanged === undefined ? {} : { playbackChangedAt: lastChanged }),
      values: {
        playback,
        volume:
          available &&
          typeof volume === 'number' &&
          Number.isFinite(volume) &&
          volume >= 0 &&
          volume <= 1
            ? volume
            : null,
        source: available ? text('source') : null,
        title: available ? text('media_title') : null,
        ...(artist === null ? {} : { artist }),
        ...(album === null ? {} : { album }),
        ...(position ?? {}),
      },
      provenance: {
        actor: { type: 'home_assistant' },
        source,
      },
    };
    return observation;
  }
  acceptStateChangedEvent(payload: unknown): boolean {
    const state = readStateChanged(payload, (id) =>
      this.semanticByEntity.has(id),
    );
    return state !== undefined && this.acceptState(state);
  }
}

/** Home Assistant reports a position sample and when it was taken. */
function mediaPosition(attributes: Record<string, unknown>): {
  positionSeconds: number;
  durationSeconds: number;
  positionUpdatedAt: number;
} | null {
  const position = attributes['media_position'];
  const duration = attributes['media_duration'];
  const updated = attributes['media_position_updated_at'];
  if (
    typeof position !== 'number' ||
    typeof duration !== 'number' ||
    typeof updated !== 'string' ||
    !Number.isFinite(position) ||
    !Number.isFinite(duration) ||
    position < 0 ||
    duration <= 0 ||
    duration > 86_400
  )
    return null;
  const updatedAt = Date.parse(updated);
  if (!Number.isFinite(updatedAt) || updatedAt < 0) return null;
  return {
    positionSeconds: Math.min(position, duration),
    durationSeconds: duration,
    positionUpdatedAt: Math.round(updatedAt),
  };
}
