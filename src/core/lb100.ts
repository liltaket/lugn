/**
 * The Cleverio LB100 strip's native firmware protocol (0.1.x), as pure
 * functions: control encoders, the status decoder (52 bytes, 58 with the MAC), realtime frames,
 * the `GET /info` reader and the mapping between Lugn's lighting values and
 * the firmware's light model. Device I/O lives in src/adapters/lb100.ts; the
 * byte layouts follow the firmware's core/proto.c (PROTOCOL.md next to it).
 *
 * Lugn's brightness percentage is linear light; the firmware's permille is
 * perceptual (gamma 2.2 on the light), so the mapping undoes that gamma with
 * the same curve as the lamp15 front (`frontPermille`). Lugn's RGB is gamma
 * encoded; the firmware takes a linear 16-bit direction whose largest
 * component is full.
 */

import type { Rgb } from './lamp15.js';

export const LB100_CONTROL_PORT = 21326;
export const LB100_STREAM_PORT = 21324;
export const LB100_STATUS_BYTES = 52;
/** 0.1.25+: the station MAC follows the 52 bytes. */
export const LB100_STATUS_MAC_BYTES = 58;
/** 0.1.25+: the strip broadcasts its status frame here every 30 s. */
export const LB100_ANNOUNCE_PORT = 21327;
/** Longest stream timeout the firmware takes, in seconds. */
export const LB100_STREAM_TIMEOUT_MAX_S = 10;

const MAGIC = 0x43;
const VERSION = 1;
const GAMMA = 2.2;

export const Lb100Command = {
  white: 0x01,
  color: 0x02,
  off: 0x03,
  status: 0x04,
  raw: 0x05,
  effect: 0x06,
  fadeConfig: 0x07,
  statusReply: 0x84,
} as const;

/** Fade curves: 0 linear, 1 cubic smoothstep, 2 quintic smootherstep (the firmware's default). */
export type Lb100Curve = 0 | 1 | 2;
export const Lb100Effect = { none: 0, breathe: 1, candle: 2, hueLoop: 3 };

const FLAG_ON = 0x01;
const FLAG_BRIGHT = 0x02;
const FLAG_CT = 0x04;
const FLAG_KEEP_EFFECT = 0x80;

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
const u16 = (value: number) => clamp(Math.round(value), 0, 0xffff);
/** A transition; 0xFFFF would mean the lamp's configured default. */
const transition = (ms: number) => clamp(Math.round(ms), 0, 0xfffe);

function header(
  command: number,
  seq: number,
  length: number,
  curve: Lb100Curve | undefined,
): Uint8Array {
  const packet = new Uint8Array(length + (curve === undefined ? 0 : 1));
  packet[0] = MAGIC;
  packet[1] = VERSION;
  packet[2] = command;
  packet[3] = seq & 0xff;
  if (curve !== undefined) packet[length] = curve;
  return packet;
}

function putU16(packet: Uint8Array, offset: number, value: number): void {
  const v = u16(value);
  packet[offset] = v & 0xff;
  packet[offset + 1] = v >> 8;
}

/**
 * 0x01 WHITE. Without `permille` the lamp switches on at its last brightness;
 * without `kelvin` it keeps its colour temperature. Stops a running effect
 * unless `keepEffect`.
 */
export function encodeWhite(
  white: {
    on: boolean;
    permille?: number;
    kelvin?: number;
    keepEffect?: boolean;
  },
  transitionMs: number,
  seq: number,
  curve?: Lb100Curve,
): Uint8Array {
  const packet = header(Lb100Command.white, seq, 11, curve);
  packet[4] =
    (white.on ? FLAG_ON : 0) |
    (white.permille !== undefined ? FLAG_BRIGHT : 0) |
    (white.kelvin !== undefined ? FLAG_CT : 0) |
    (white.keepEffect ? FLAG_KEEP_EFFECT : 0);
  putU16(packet, 5, white.permille ?? 0);
  putU16(packet, 7, white.kelvin ?? 0);
  putU16(packet, 9, transition(transitionMs));
  return packet;
}

/** 0x02 COLOR: a linear 16-bit RGB direction (never all zero) and a permille. */
export function encodeColor(
  color: {
    on: boolean;
    rgb16: Rgb;
    permille?: number;
    keepEffect?: boolean;
  },
  transitionMs: number,
  seq: number,
  curve?: Lb100Curve,
): Uint8Array {
  const packet = header(Lb100Command.color, seq, 15, curve);
  packet[4] =
    (color.on ? FLAG_ON : 0) |
    (color.permille !== undefined ? FLAG_BRIGHT : 0) |
    (color.keepEffect ? FLAG_KEEP_EFFECT : 0);
  for (let channel = 0; channel < 3; channel++)
    putU16(packet, 5 + channel * 2, color.rgb16[channel]!);
  putU16(packet, 11, color.permille ?? 0);
  putU16(packet, 13, transition(transitionMs));
  return packet;
}

/** 0x03 OFF; `endStream` also ends a live realtime stream over the fade. */
export function encodeOff(
  endStream: boolean,
  transitionMs: number,
  seq: number,
  curve?: Lb100Curve,
): Uint8Array {
  const packet = header(Lb100Command.off, seq, 7, curve);
  packet[4] = endStream ? 1 : 0;
  putU16(packet, 5, transition(transitionMs));
  return packet;
}

/** 0x04 STATUS, always answered. */
export function encodeStatusRequest(seq: number): Uint8Array {
  return header(Lb100Command.status, seq, 4, undefined);
}

/** 0x05 RAW: five linear drives R, G, B, CW, WW (65535 = the channel's full span). */
export function encodeRaw(
  drives: readonly [number, number, number, number, number],
  transitionMs: number,
  seq: number,
  options: { keepEffect?: boolean; curve?: Lb100Curve } = {},
): Uint8Array {
  const packet = header(Lb100Command.raw, seq, 17, options.curve);
  packet[4] = options.keepEffect ? FLAG_KEEP_EFFECT : 0;
  drives.forEach((drive, channel) => putU16(packet, 5 + channel * 2, drive));
  putU16(packet, 15, transition(transitionMs));
  return packet;
}

/** 0x06 EFFECT on the lamp's own state (0 stops it). */
export function encodeEffect(
  effect: { id: number; periodMs: number; depthPermille: number },
  transitionMs: number,
  seq: number,
  curve?: Lb100Curve,
): Uint8Array {
  const packet = header(Lb100Command.effect, seq, 11, curve);
  packet[4] = effect.id & 0xff;
  putU16(packet, 5, effect.periodMs);
  putU16(packet, 7, effect.depthPermille);
  putU16(packet, 9, transition(transitionMs));
  return packet;
}

/** 0x07 FADE_CFG: the curve and transition used when a command asks for the default. */
export function encodeFadeConfig(
  curve: Lb100Curve,
  defaultTransitionMs: number,
  seq: number,
): Uint8Array {
  const packet = header(Lb100Command.fadeConfig, seq, 7, undefined);
  packet[4] = curve;
  putU16(packet, 5, transition(defaultTransitionMs));
  return packet;
}

export type Lb100Status = {
  seq: number;
  /** 0 ok, 1 too short, 2 unknown command, 3 version, 4 bad value. */
  result: number;
  on: boolean;
  /** A channel is lit (PWM). */
  lit: boolean;
  streamLive: boolean;
  fading: boolean;
  /** The running image is confirmed (a reset keeps it). */
  confirmed: boolean;
  safeMode: boolean;
  effectRunning: boolean;
  goldenStaged: boolean;
  /** 1 white, 2 colour, 3 raw. */
  base: number;
  defaultCurve: number;
  /** What was asked; 0 when off. */
  targetPermille: number;
  currentPermille: number;
  targetKelvin: number;
  currentKelvin: number;
  /** Linear 16-bit direction of the colour base. */
  targetRgb16: Rgb;
  /** PWM duty per channel R, G, B, CW, WW: what the hardware gets. */
  duty: [number, number, number, number, number];
  pwmPeriod: number;
  uptimeS: number;
  /** Random per boot: a change means the lamp restarted. */
  bootId: number;
  /** Low 16 bits of the commands applied since boot. */
  commandGeneration: number;
  rssiDbm: number;
  firmware: string;
  resetReason: number;
  streamFps: number;
  /** The last frame was limited by the total cap. */
  limited: boolean;
  effectId: number;
  /** Station MAC, lower case `aa:bb:..`; null before firmware 0.1.25. */
  mac: string | null;
};

/** Decodes a 0x84 status reply (52 bytes; later firmware may append fields). */
export function decodeStatus(bytes: Uint8Array): Lb100Status | null {
  if (
    bytes.length < LB100_STATUS_BYTES ||
    bytes[0] !== MAGIC ||
    bytes[1] !== VERSION ||
    bytes[2] !== Lb100Command.statusReply
  )
    return null;
  const at16 = (offset: number) => bytes[offset]! | (bytes[offset + 1]! << 8);
  const at32 = (offset: number) =>
    (at16(offset) | (at16(offset + 2) << 16)) >>> 0;
  const flags = bytes[5]!;
  return {
    seq: bytes[3]!,
    result: bytes[4]!,
    on: (flags & 0x01) !== 0,
    lit: (flags & 0x02) !== 0,
    streamLive: (flags & 0x04) !== 0,
    fading: (flags & 0x08) !== 0,
    confirmed: (flags & 0x10) !== 0,
    safeMode: (flags & 0x20) !== 0,
    effectRunning: (flags & 0x40) !== 0,
    goldenStaged: (flags & 0x80) !== 0,
    base: bytes[6]!,
    defaultCurve: bytes[7]!,
    targetPermille: at16(8),
    currentPermille: at16(10),
    targetKelvin: at16(12),
    currentKelvin: at16(14),
    targetRgb16: [at16(16), at16(18), at16(20)],
    duty: [at16(22), at16(24), at16(26), at16(28), at16(30)],
    pwmPeriod: at16(32),
    uptimeS: at32(34),
    bootId: at32(38),
    commandGeneration: at16(42),
    rssiDbm: bytes[44]! > 127 ? bytes[44]! - 256 : bytes[44]!,
    firmware: `${bytes[45]}.${bytes[46]}.${bytes[47]}`,
    resetReason: bytes[48]!,
    streamFps: bytes[49]!,
    limited: (bytes[50]! & 1) !== 0,
    effectId: bytes[51]!,
    mac:
      bytes.length >= LB100_STATUS_MAC_BYTES
        ? [...bytes.subarray(52, 58)]
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join(':')
        : null,
  };
}

/**
 * Lugn's gamma-encoded colour as the firmware's linear 16-bit direction
 * (largest component full); null for black, which the firmware refuses.
 */
export function rgbToLinear16(rgb: Rgb): Rgb | null {
  const linear = rgb.map((channel) =>
    Math.pow(clamp(channel, 0, 255) / 255, GAMMA),
  );
  const peak = Math.max(...linear);
  if (peak <= 0) return null;
  return linear.map((value) => Math.round((value / peak) * 0xffff)) as Rgb;
}

/** Inverse of `rgbToLinear16`: the gamma-encoded colour, peak 255. */
export function linear16ToRgb(rgb16: Rgb): Rgb | null {
  const peak = Math.max(...rgb16);
  if (peak <= 0) return null;
  return rgb16.map((value) =>
    Math.round(255 * Math.pow(value / peak, 1 / GAMMA)),
  ) as Rgb;
}

/**
 * Writes a one-LED DRGB16 frame (8 bytes, port 21324): linear light per
 * channel, 0..1 = wire 0..65535, with a timeout of 1..10 s.
 */
export function encodeDrgb16(
  rgb: ArrayLike<number>,
  timeoutS: number,
  out: Uint8Array = new Uint8Array(8),
): Uint8Array {
  return encodeFrame(0x20, rgb, 3, timeoutS, out);
}

/** Writes an RGBCW16 frame (12 bytes): five linear channels R, G, B, CW, WW. */
export function encodeRgbcw16(
  channels: ArrayLike<number>,
  timeoutS: number,
  out: Uint8Array = new Uint8Array(12),
): Uint8Array {
  return encodeFrame(0x21, channels, 5, timeoutS, out);
}

function encodeFrame(
  protocol: number,
  channels: ArrayLike<number>,
  count: number,
  timeoutS: number,
  out: Uint8Array,
): Uint8Array {
  out[0] = protocol;
  out[1] = clamp(Math.round(timeoutS), 1, LB100_STREAM_TIMEOUT_MAX_S);
  for (let channel = 0; channel < count; channel++) {
    const linear = channels[channel] ?? 0;
    const value =
      linear > 0 ? Math.min(0xffff, Math.round(linear * 0xffff)) : 0;
    out[2 + channel * 2] = value & 0xff;
    out[3 + channel * 2] = value >> 8;
  }
  return out;
}

/** 0 normal, 1 derated (every channel capped), 2 cut (light off). */
export type Lb100ThermalState = 0 | 1 | 2;

/** What `GET /info` tells beyond the status reply; every field may be absent. */
export type Lb100Info = {
  firmware: string | null;
  uptimeS: number | null;
  bootId: number | null;
  resetReason: number | null;
  rssiDbm: number | null;
  confirmed: boolean | null;
  safeMode: boolean | null;
  temperatureC: number | null;
  temperatureMaxC: number | null;
  thermalState: Lb100ThermalState | null;
  /** Output scale of the over-temperature guard, permille. */
  thermalScalePermille: number | null;
  thermalTrips: number | null;
  heapFree: number | null;
};

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const integer = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value)
    : null;
const flag = (value: unknown): boolean | null =>
  typeof value === 'boolean'
    ? value
    : typeof value === 'number' && (value === 0 || value === 1)
      ? value === 1
      : null;
/** Chip temperature in tenths of a degree, inside the guard's sane range. */
const tenths = (value: unknown): number | null => {
  const raw = integer(value);
  return raw === null || raw < -400 || raw > 1500 ? null : raw / 10;
};

/**
 * Reads `GET /info` leniently: a field that is missing or of the wrong kind
 * becomes null (older firmware has no over-temperature guard). Null when the
 * body is not an LB100 info object at all.
 */
export function parseLb100Info(body: unknown): Lb100Info | null {
  const root = record(body);
  if (!root) return null;
  const firmware =
    typeof root['fw'] === 'string' && /^\d+\.\d+\.\d+$/.test(root['fw'])
      ? root['fw']
      : null;
  const bootId = integer(root['boot_id']);
  if (firmware === null && bootId === null) return null;
  const rescue = record(root['rescue']);
  const hw = record(root['hw']);
  const heap = record(root['heap']);
  const therm = integer(hw?.['therm']);
  const rssi = integer(root['rssi']);
  return {
    firmware,
    uptimeS: integer(root['uptime_s']),
    bootId: bootId === null ? null : bootId >>> 0,
    resetReason: integer(root['reset']),
    // 0 means "no IP yet": no reading.
    rssiDbm: rssi === null || rssi === 0 || rssi < -127 ? null : rssi,
    confirmed: flag(rescue?.['confirmed']),
    safeMode: flag(rescue?.['safe']),
    temperatureC: tenths(hw?.['temp_c10']),
    temperatureMaxC: tenths(hw?.['temp_max_c10']),
    thermalState:
      therm === 0 || therm === 1 || therm === 2 ? (therm as 0 | 1 | 2) : null,
    thermalScalePermille: integer(hw?.['therm_pm']),
    thermalTrips: integer(hw?.['therm_trips']),
    heapFree: integer(heap?.['free']),
  };
}
