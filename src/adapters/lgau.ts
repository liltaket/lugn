/**
 * LGAU v2: the music datagram `lugn-audio` sends (72 bytes, little endian).
 * The table is in docs/lugn-2/MUSIC-LIGHT.md § LGAU v2 datagram. Pure (no
 * Node imports), so a browser workbench can decode and build datagrams too.
 */
import {
  MUSIC_EVENT_TYPES,
  type MusicDatagram,
  type SentMusicEvent,
} from '../core/music-light/types.js';

export const LGAU_VERSION = 2;
export const LGAU_BYTES = 72;
const EVENT_SLOTS = 4;
const EVENTS_AT = 24;

const unit = (byte: number) => byte / 255;
const toByte = (value: number) =>
  Math.max(0, Math.min(255, Math.round(value * 255)));
/** 0 = 100 Hz .. 255 = 10 kHz, logarithmic. */
const centroidHz = (byte: number) => 100 * Math.pow(100, byte / 255);
const centroidByte = (hz: number) =>
  Math.max(
    0,
    Math.min(
      255,
      Math.round((Math.log(Math.max(hz, 1) / 100) / Math.log(100)) * 255),
    ),
  );

export function decodeLgau(bytes: Uint8Array): MusicDatagram | null {
  if (bytes.length !== LGAU_BYTES) return null;
  if (
    bytes[0] !== 0x4c ||
    bytes[1] !== 0x47 ||
    bytes[2] !== 0x41 ||
    bytes[3] !== 0x55 ||
    bytes[4] !== LGAU_VERSION
  )
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = bytes[5]!;
  const events: SentMusicEvent[] = [];
  for (let slot = 0; slot < EVENT_SLOTS; slot++) {
    const at = EVENTS_AT + slot * 6;
    const code = bytes[at]!;
    const type = MUSIC_EVENT_TYPES[code - 1];
    if (code === 0 || !type) continue;
    events.push({
      type,
      strength: unit(bytes[at + 1]!),
      ageMs: view.getUint16(at + 2, true),
      id: view.getUint16(at + 4, true),
    });
  }
  const key = bytes[54]!;
  const flux: number[] = [];
  for (let i = 56; i < 64; i++) flux.push(unit(bytes[i]!));
  const levels: number[] = [];
  for (let i = 64; i < 72; i++) levels.push(unit(bytes[i]!));
  return {
    seq: view.getUint16(6, true),
    senderMs: view.getUint32(8, true),
    silent: (flags & 1) !== 0,
    gridTrusted: (flags & 2) !== 0,
    barTrusted: (flags & 4) !== 0,
    tempoBpm: view.getUint16(12, true) / 100,
    beatConfidence: unit(bytes[14]!),
    barConfidence: unit(bytes[15]!),
    nextBeatMs: view.getUint16(16, true),
    nextBeatIndex: bytes[18]! & 3,
    loudDb: bytes[19]! / 2.5 - 90,
    beatCounter: view.getUint16(20, true),
    events,
    energy: unit(bytes[48]!),
    build: unit(bytes[49]!),
    bands: [unit(bytes[50]!), unit(bytes[51]!), unit(bytes[52]!)],
    centroidHz: centroidHz(bytes[53]!),
    key: {
      pitchClass: key & 0x0f,
      minor: (key & 0x10) !== 0,
      tonal: (key >> 5) / 7,
    },
    percussiveness: unit(bytes[55]!),
    flux,
    levels,
  };
}

/** The datagram as bytes (for tests, simulations and a workbench). */
export function encodeLgau(d: MusicDatagram): Uint8Array {
  const bytes = new Uint8Array(LGAU_BYTES);
  const view = new DataView(bytes.buffer);
  bytes.set([0x4c, 0x47, 0x41, 0x55, LGAU_VERSION]);
  bytes[5] =
    (d.silent ? 1 : 0) | (d.gridTrusted ? 2 : 0) | (d.barTrusted ? 4 : 0);
  view.setUint16(6, d.seq & 0xffff, true);
  view.setUint32(8, d.senderMs >>> 0, true);
  view.setUint16(
    12,
    Math.max(0, Math.min(0xffff, Math.round(d.tempoBpm * 100))),
    true,
  );
  bytes[14] = toByte(d.beatConfidence);
  bytes[15] = toByte(d.barConfidence);
  view.setUint16(
    16,
    Math.max(0, Math.min(0xffff, Math.round(d.nextBeatMs))),
    true,
  );
  bytes[18] = d.nextBeatIndex & 3;
  bytes[19] = Math.max(0, Math.min(255, Math.round((d.loudDb + 90) * 2.5)));
  view.setUint16(20, d.beatCounter & 0xffff, true);
  d.events.slice(0, EVENT_SLOTS).forEach((event, slot) => {
    const at = EVENTS_AT + slot * 6;
    bytes[at] = MUSIC_EVENT_TYPES.indexOf(event.type) + 1;
    bytes[at + 1] = toByte(event.strength);
    view.setUint16(
      at + 2,
      Math.max(0, Math.min(0xffff, Math.round(event.ageMs))),
      true,
    );
    view.setUint16(at + 4, event.id & 0xffff, true);
  });
  bytes[48] = toByte(d.energy);
  bytes[49] = toByte(d.build);
  bytes[50] = toByte(d.bands[0]);
  bytes[51] = toByte(d.bands[1]);
  bytes[52] = toByte(d.bands[2]);
  bytes[53] = centroidByte(d.centroidHz);
  bytes[54] =
    (d.key.pitchClass & 0x0f) |
    (d.key.minor ? 0x10 : 0) |
    (Math.max(0, Math.min(7, Math.round(d.key.tonal * 7))) << 5);
  bytes[55] = toByte(d.percussiveness);
  for (let i = 0; i < 8; i++) bytes[56 + i] = toByte(d.flux[i] ?? 0);
  for (let i = 0; i < 8; i++) bytes[64 + i] = toByte(d.levels[i] ?? 0);
  return bytes;
}
