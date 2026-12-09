import type { RoomState } from '../core/schemas.js';

/** Decisions kept per music target: the Hub lists the latest eight. */
export const DISPLAY_DECISIONS_PER_TARGET = 8;

/**
 * Room state as a Hub page needs it. The page never reads the diagnostics
 * and fast-path timing logs, the automation holds or who owns a lamp
 * property, only asks the command ledger whether the current scene still
 * waits for a lamp, shows little of the music ledger and of the computers,
 * and gets covers from the artwork route, so the rest only costs transfer, a
 * JSON parse and a full redraw on every message. Everything else is passed
 * through unchanged.
 */
export function displayState(state: RoomState) {
  const { diagnostics, timings, intent, ...rest } = state;
  // Named only to leave them out.
  void diagnostics;
  void timings;
  void intent;
  const decisions = state.music.decisions;
  let music = rest.music;
  if (decisions && decisions.length > 0) {
    const seen = new Map<string, number>();
    const kept = [];
    for (let index = decisions.length - 1; index >= 0; index -= 1) {
      const decision = decisions[index]!;
      const count = seen.get(decision.target) ?? 0;
      if (count >= DISPLAY_DECISIONS_PER_TARGET) continue;
      seen.set(decision.target, count + 1);
      kept.push(decision);
    }
    music = { ...music, decisions: kept.reverse() };
  }
  const commands = shownMusicCommands(state.music);
  if (commands.length < state.music.commands.length)
    music = { ...music, commands };
  return {
    ...rest,
    lighting: withoutOwnership(rest.lighting),
    music: withSettledObservationTimes(music),
    computer: shownComputers(rest.computer),
    commands: awaitingLamps(state),
  };
}

/**
 * A page only asks whether a command for the current scene is still pending
 * (the scene tile's `Valt · väntar på lampor`). One such command stands for
 * all of them, so a lamp confirming while others still wait sends nothing.
 */
function awaitingLamps(state: RoomState) {
  const { sceneRevision } = state.lighting;
  return state.commands.some(
    (command) =>
      command.revision === sceneRevision && command.status === 'pending',
  )
    ? [{ revision: sceneRevision, status: 'pending' as const }]
    : [];
}

/**
 * A page compares a player's `observedAt` only with the read-back times
 * (`recovery.verifiedAt`) of that player's shown commands, to tell whether a
 * read-back is newer than the observation. Re-observing the same values moves
 * `observedAt` on every poll, so it is capped at the newest shown read-back
 * time (0 with none): every such comparison comes out the same, and an
 * unchanged player sends no new snapshot.
 */
function withSettledObservationTimes(music: RoomState['music']) {
  const newestReadBack = new Map<string, number>();
  for (const command of music.commands) {
    const verifiedAt = command.recovery?.verifiedAt;
    if (typeof verifiedAt !== 'number') continue;
    newestReadBack.set(
      command.target,
      Math.max(newestReadBack.get(command.target) ?? 0, verifiedAt),
    );
  }
  let devices: RoomState['music']['devices'] | undefined;
  for (const [target, device] of Object.entries(music.devices)) {
    if (device.observedAt === null) continue;
    const observedAt = Math.min(
      device.observedAt,
      newestReadBack.get(target) ?? 0,
    );
    if (observedAt === device.observedAt) continue;
    devices ??= { ...music.devices };
    devices[target] = { ...device, observedAt };
  }
  return devices ? { ...music, devices } : music;
}

/**
 * A Hub draws what each lamp reports and what it was asked to show, not the
 * baseline underneath or the record of who set each property.
 */
function withoutOwnership(lighting: RoomState['lighting']) {
  return {
    ...lighting,
    devices: Object.fromEntries(
      Object.entries(lighting.devices).map(([id, device]) => {
        const { ownership, baselineDesired, ...shown } = device;
        void ownership;
        void baselineDesired;
        return [id, shown];
      }),
    ),
  };
}

/**
 * The music commands a Hub page can show, in ledger order: those pending, the
 * latest request to each player (track steps and seeks are never shown), and
 * those whose read-back is newer than the player's last observation, which
 * the page uses to mark that observation as old.
 */
function shownMusicCommands(music: RoomState['music']) {
  const latest = new Map<string, RoomState['music']['commands'][number]>();
  for (const command of music.commands) {
    const { property } = command.requested;
    if (property === 'track' || property === 'seek') continue;
    const current = latest.get(command.target);
    // Of two issued at once, the later in the ledger counts.
    if (!current || command.issuedAt >= current.issuedAt)
      latest.set(command.target, command);
  }
  return music.commands.filter((command) => {
    if (command.status === 'pending') return true;
    if (latest.get(command.target) === command) return true;
    const verifiedAt = command.recovery?.reported
      ? command.recovery.verifiedAt
      : undefined;
    return (
      verifiedAt !== undefined &&
      verifiedAt > (music.devices[command.target]?.observedAt ?? -1)
    );
  });
}

/**
 * Of a computer a page reads whether it is online and fresh, its session,
 * whether it is locked or idle, the application in focus and whether its
 * media is known (`media === null`). The agent's clocks, sequence numbers,
 * browser and window lists change on every report and are left out, and so
 * are media covers (inline, up to 32 KB each; a Hub loads covers from the
 * artwork route) and playback positions (the page takes those from
 * `computerNowPlaying`).
 */
function shownComputers(computer: RoomState['computer']) {
  return {
    ...computer,
    devices: Object.fromEntries(
      Object.entries(computer.devices).map(([id, device]) => [
        id,
        {
          availability: device.availability,
          freshness: device.freshness,
          sessionId: device.sessionId,
          observed: {
            locked: device.observed.locked,
            idle: device.observed.idle,
            activeApplication: device.observed.activeApplication,
            media:
              device.observed.media?.map((media) => {
                const shown = { ...media };
                delete shown.artwork;
                delete shown.positionSeconds;
                delete shown.durationSeconds;
                delete shown.positionUpdatedAt;
                return shown;
              }) ?? null,
          },
        },
      ]),
    ),
  };
}

/**
 * Desktop media can carry its cover inline (up to 32 KB each). The control
 * panel loads covers from the artwork route and never reads these.
 */
export function withoutArtwork(computer: RoomState['computer']) {
  const devices = Object.entries(computer.devices);
  if (
    !devices.some(([, device]) =>
      device.observed.media?.some((media) => media.artwork),
    )
  )
    return computer;
  return {
    ...computer,
    devices: Object.fromEntries(
      devices.map(([id, device]) => [
        id,
        {
          ...device,
          observed: {
            ...device.observed,
            media:
              device.observed.media?.map((media) => {
                const shown = { ...media };
                delete shown.artwork;
                return shown;
              }) ?? null,
          },
        },
      ]),
    ),
  };
}

/**
 * Room state as the control panel reads it. The panel never reads the
 * diagnostics and fast-path timing logs, the lighting command ledger, inline
 * desktop covers or the room session. The logs, the ledger and the covers are
 * most of the state, and the logs, the ledger and the session's last activity
 * change on almost every publish (each presence report). Everything else,
 * including the music ledger and lamp ownership, is passed through unchanged.
 */
export function panelState(state: RoomState) {
  const { diagnostics, timings, commands, session, ...rest } = state;
  // Named only to leave them out.
  void diagnostics;
  void timings;
  void commands;
  void session;
  return { ...rest, computer: withoutArtwork(rest.computer) };
}

/**
 * The text of a payload without the fields that change on every publish and
 * mean nothing by themselves (counters and evaluation clocks). Two payloads
 * with the same key draw the same page.
 */
export function displayPayloadKey(json: string): string {
  return json.replace(
    /"(?:deliveryRevision|generatedAt|revision|updatedAt|evaluatedAt)":\d+/g,
    '',
  );
}

export { musicTrackControl } from '../application/music-track-control.js';
