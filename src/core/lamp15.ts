/**
 * The lamp15 monitor light bar's native firmware protocol (0.3.x to 1.2.0),
 * as pure functions: packet encoders, the status and dial event decoders and
 * the mapping between Lugn's lighting values and what the firmware takes.
 * Device I/O lives in src/adapters/lamp15.ts.
 *
 * Lugn's brightness percentage means linear light, as it does for Home
 * Assistant lights and for the glide (which fades in a gamma 2.2 space on top
 * of it). The firmware's front permille is already perceptual (it applies
 * gamma 2.2 to light), and its 8-bit rear colours pass a gamma 2.2 table
 * capped at wire 230, so both mappings undo that gamma.
 */

export type Rgb = [number, number, number];

export const LAMP15_CONTROL_PORT = 21325;
export const LAMP15_STREAM_PORT = 21324;
export const LAMP15_REAR_LEDS = 40;
/** DRGB16 packet: protocol byte, timeout, then six bytes per LED. */
export const LAMP15_DRGB16_BYTES = 2 + LAMP15_REAR_LEDS * 6;
/** Linear light of an 8-bit solid colour channel at 255 (wire 230 of 255). */
export const LAMP15_SOLID_CAP = 230 / 255;
const GAMMA = 2.2;

const MAGIC = 0x4c;
const VERSION = 1;
const STATUS_REPLY = 0x84;
const DIAL_EVENT = 0x85;

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
const u16 = (value: number) => clamp(Math.round(value), 0, 0xffff);

function header(command: number, seq: number, length: number): Uint8Array {
  const packet = new Uint8Array(length);
  packet[0] = MAGIC;
  packet[1] = VERSION;
  packet[2] = command;
  packet[3] = seq & 0xff;
  return packet;
}

function putU16(packet: Uint8Array, offset: number, value: number): void {
  const v = u16(value);
  packet[offset] = v & 0xff;
  packet[offset + 1] = v >> 8;
}

/** 0x01 SET_FRONT. Without `permille`/`kelvin` the lamp keeps its last value. */
export function encodeSetFront(
  front: { on: boolean; permille?: number; kelvin?: number },
  transitionMs: number,
  seq: number,
): Uint8Array {
  const packet = header(0x01, seq, 11);
  packet[4] =
    (front.on ? 1 : 0) |
    (front.permille !== undefined ? 2 : 0) |
    (front.kelvin !== undefined ? 4 : 0);
  putU16(packet, 5, front.permille ?? 0);
  putU16(packet, 7, front.kelvin ?? 0);
  putU16(packet, 9, transitionMs);
  return packet;
}

/** 0x02 SET_REAR_SOLID: 8-bit colour through the firmware's gamma table. */
export function encodeRearSolid(
  rgb: Rgb,
  transitionMs: number,
  seq: number,
): Uint8Array {
  const packet = header(0x02, seq, 9);
  packet[4] = rgb[0];
  packet[5] = rgb[1];
  packet[6] = rgb[2];
  putU16(packet, 7, transitionMs);
  return packet;
}

/** 0x03 REAR_OFF; `endStream` also ends a live realtime stream. */
export function encodeRearOff(
  endStream: boolean,
  transitionMs: number,
  seq: number,
): Uint8Array {
  const packet = header(0x03, seq, 7);
  packet[4] = endStream ? 1 : 0;
  putU16(packet, 5, transitionMs);
  return packet;
}

/** 0x04 STATUS, always answered. */
export function encodeStatusRequest(seq: number): Uint8Array {
  return header(0x04, seq, 4);
}

export type Lamp15Status = {
  seq: number;
  /** 0 ok, 1 too short, 2 unknown command, 3 unsupported version, 4 bad value. */
  result: number;
  frontOn: boolean;
  streamLive: boolean;
  rearLit: boolean;
  /** The firmware is the boot slot; otherwise a reset returns to stock. */
  confirmed: boolean;
  frontTargetPermille: number;
  frontTargetKelvin: number;
  rearTarget: Rgb;
  uptimeS: number;
  firmware: string;
  /** Wi-Fi RSSI in dBm; null while the lamp is not connected (it sends 0). */
  rssiDbm: number | null;
  /**
   * Why the lamp last started, as the ESP8266 RTOS SDK `esp_reset_reason_t`
   * value (1.2.0, byte 30); null in a shorter reply.
   */
  resetReason: number | null;
  /**
   * The board ADC (TOUT) reading, 0..1023 (1.2.0, bytes 31-32); null in a
   * shorter reply or when the lamp has none. What it measures is not known,
   * so it is reported raw and never converted.
   */
  boardAdcRaw: number | null;
  /** Free heap in bytes, capped at 65535 (1.2.0, bytes 33-34). */
  freeHeap: number | null;
  /** The wireless dial's event counter, low byte (1.2.0, byte 35). */
  dialSeq: number | null;
};

/** The ESP8266 RTOS SDK `esp_reset_reason_t` values, by their SDK names. */
export const LAMP15_RESET_REASONS = [
  'unknown',
  'poweron',
  'ext',
  'sw',
  'panic',
  'int_wdt',
  'task_wdt',
  'wdt',
  'deepsleep',
  'brownout',
  'sdio',
  'fast_sw',
] as const;

/** The SDK's name for a reset reason code; `unknown` for any other code. */
export function lamp15ResetReasonName(code: number): string {
  return LAMP15_RESET_REASONS[code] ?? 'unknown';
}

/**
 * Decodes a 0x84 status reply (28 bytes from 0.2.0, 30 from 0.3.0, 36 from
 * 1.2.0 with the operating information).
 */
export function decodeStatus(bytes: Uint8Array): Lamp15Status | null {
  if (
    bytes.length < 28 ||
    bytes[0] !== MAGIC ||
    bytes[1] !== VERSION ||
    bytes[2] !== STATUS_REPLY
  )
    return null;
  const u16At = (offset: number) => bytes[offset]! | (bytes[offset + 1]! << 8);
  const flags = bytes[5]!;
  return {
    seq: bytes[3]!,
    result: bytes[4]!,
    frontOn: (flags & 1) !== 0,
    streamLive: (flags & 4) !== 0,
    rearLit: (flags & 8) !== 0,
    confirmed: (flags & 32) !== 0,
    frontTargetPermille: u16At(6),
    frontTargetKelvin: u16At(10),
    rearTarget: [bytes[14]!, bytes[15]!, bytes[16]!],
    uptimeS:
      (bytes[20]! |
        (bytes[21]! << 8) |
        (bytes[22]! << 16) |
        (bytes[23]! << 24)) >>>
      0,
    firmware: `${bytes[25]}.${bytes[26]}.${bytes[27]}`,
    rssiDbm: bytes[24] === 0 ? null : (bytes[24]! << 24) >> 24,
    ...operatingInfo(bytes, u16At),
  };
}

function operatingInfo(
  bytes: Uint8Array,
  u16At: (offset: number) => number,
): Pick<Lamp15Status, 'resetReason' | 'boardAdcRaw' | 'freeHeap' | 'dialSeq'> {
  if (bytes.length < 36)
    return {
      resetReason: null,
      boardAdcRaw: null,
      freeHeap: null,
      dialSeq: null,
    };
  const adc = u16At(31);
  return {
    resetReason: bytes[30]!,
    boardAdcRaw: adc > 1023 ? null : adc,
    freeHeap: u16At(33),
    dialSeq: bytes[35]!,
  };
}

/** The wireless dial's gestures, by the firmware's names (cmd 1..6). */
export const LAMP15_DIAL_GESTURES = [
  'press',
  'press_right',
  'press_left',
  'right',
  'left',
  'long_press',
] as const;
export type Lamp15DialGesture = (typeof LAMP15_DIAL_GESTURES)[number];

export type Lamp15DialEvent = {
  /** The lamp's event counter (low byte); each event is sent twice. */
  seq: number;
  gesture: Lamp15DialGesture;
  /** +1 a click right, -1 left; meaningless for a press. */
  step: number;
  /** The receiver's frame id. */
  dialId: number;
};

/**
 * Decodes a 0x85 DIAL_EVENT (1.2.0): `'L', 1, 0x85, seq, cmd, step (i8),
 * dial id, 0`. Null for anything else, including an unknown command.
 */
export function decodeDialEvent(bytes: Uint8Array): Lamp15DialEvent | null {
  if (
    bytes.length < 8 ||
    bytes[0] !== MAGIC ||
    bytes[1] !== VERSION ||
    bytes[2] !== DIAL_EVENT
  )
    return null;
  const gesture = LAMP15_DIAL_GESTURES[bytes[4]! - 1];
  if (gesture === undefined) return null;
  return {
    seq: bytes[3]!,
    gesture,
    step: (bytes[5]! << 24) >> 24,
    dialId: bytes[6]!,
  };
}

export type FrontCurve = {
  /** Permille at Lugn's 1 %: the dimmest stable glow. */
  minPermille: number;
  /** Permille at 100 %. */
  maxPermille: number;
  /**
   * Gamma of Lugn's percentage against the firmware's permille. 2.2 (the
   * firmware's own) makes the percentage linear light between the two ends;
   * 1 sends the percentage straight through as a perceptual level.
   */
  gamma: number;
};

/** Lugn brightness (0-100, linear light) to front permille; 0 is off. */
export function frontPermille(percent: number, curve: FrontCurve): number {
  if (percent <= 0) return 0;
  const x = (clamp(percent, 1, 100) - 1) / 99;
  return Math.round(
    curve.minPermille +
      (curve.maxPermille - curve.minPermille) * Math.pow(x, 1 / curve.gamma),
  );
}

/** Inverse of `frontPermille`, for permille the lamp reports. */
export function frontPercent(permille: number, curve: FrontCurve): number {
  if (permille <= 0) return 0;
  const span = curve.maxPermille - curve.minPermille;
  const x = span > 0 ? clamp((permille - curve.minPermille) / span, 0, 1) : 1;
  return clamp(Math.round(1 + 99 * Math.pow(x, curve.gamma)), 1, 100);
}

/**
 * Bytes for the rear's solid colour path. `rgb` is a gamma-encoded colour,
 * which the firmware decodes with its gamma 2.2 table; brightness scales its
 * light linearly, so the bytes scale by brightness^(1/2.2). A lit colour never
 * rounds to black.
 */
export function rearSolidBytes(
  rgb: Rgb,
  brightness: number,
  maxBrightness: number,
): Rgb {
  const light = clamp((brightness / 100) * (maxBrightness / 100), 0, 1);
  const scale = Math.pow(light, 1 / GAMMA);
  const bytes = rgb.map((channel) =>
    clamp(Math.round(channel * scale), 0, 255),
  ) as Rgb;
  if (light > 0 && Math.max(...bytes) === 0) {
    const strongest = rgb.indexOf(Math.max(...rgb));
    if (rgb[strongest]! > 0) bytes[strongest] = 1;
  }
  return bytes;
}

/** Best reading of solid bytes Lugn did not send itself. */
export function rearSolidValues(
  bytes: Rgb,
  maxBrightness: number,
): { rgb: Rgb; brightness: number } | null {
  const peak = Math.max(...bytes);
  if (peak === 0) return null;
  const light = Math.pow(peak / 255, GAMMA) / (maxBrightness / 100);
  return {
    rgb: bytes.map((byte) => Math.round((byte * 255) / peak)) as Rgb,
    brightness: clamp(Math.round(light * 100), 1, 100),
  };
}

/** Linear light the firmware shows for one solid byte (1 = wire 255). */
export function solidByteToLinear(byte: number): number {
  return LAMP15_SOLID_CAP * Math.pow(byte / 255, GAMMA);
}

/**
 * The colour of a white light of `kelvin` for the RGB rear, max channel 255
 * (Tanner Helland's fit of the Planckian locus, good from 1000 to 40000 K).
 */
export function kelvinToRgb(kelvin: number): Rgb {
  const t = clamp(kelvin, 1000, 40000) / 100;
  const red = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592);
  const green =
    t <= 66
      ? 99.4708025861 * Math.log(t) - 161.1195681661
      : 288.1221695283 * Math.pow(t - 60, -0.0755148492);
  const blue =
    t >= 66
      ? 255
      : t <= 19
        ? 0
        : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  const rgb = [red, green, blue].map((value) => clamp(value, 0, 255));
  const peak = Math.max(...rgb);
  return rgb.map((value) => Math.round((value * 255) / peak)) as Rgb;
}

/**
 * Physical position (0 = left end, 1 = right end, as mounted) of each rear
 * LED in slot order. Two banks of `leds / 2` with a wider gap between them.
 */
export function rearLedPositions(
  spanMm = 496,
  gapMm = 80,
  leds = LAMP15_REAR_LEDS,
): Float32Array {
  const positions = new Float32Array(leds);
  const half = leds / 2;
  const pitch = (spanMm - gapMm) / (leds - 2);
  for (let index = 0; index < leds; index++) {
    const mm =
      index < half
        ? index * pitch
        : (half - 1) * pitch + gapMm + (index - half) * pitch;
    positions[index] = mm / spanMm;
  }
  return positions;
}

/**
 * Writes a DRGB16 packet into `out` (LAMP15_DRGB16_BYTES long) without
 * allocating. `frame` holds linear light per LED (0..1 = wire 0..255) in
 * physical left-to-right order; `flip` sends the right end first, for a bar
 * whose wire starts there.
 */
export function encodeDrgb16(
  frame: Float32Array,
  timeoutS: number,
  flip: boolean,
  out: Uint8Array,
): Uint8Array {
  out[0] = 0x20;
  out[1] = clamp(Math.round(timeoutS), 1, 254);
  for (let led = 0; led < LAMP15_REAR_LEDS; led++) {
    const source = (flip ? LAMP15_REAR_LEDS - 1 - led : led) * 3;
    const target = 2 + led * 6;
    for (let channel = 0; channel < 3; channel++) {
      const linear = frame[source + channel]!;
      const value =
        linear > 0 ? Math.min(0xffff, Math.round(linear * 0xffff)) : 0;
      out[target + channel * 2] = value & 0xff;
      out[target + channel * 2 + 1] = value >> 8;
    }
  }
  return out;
}
