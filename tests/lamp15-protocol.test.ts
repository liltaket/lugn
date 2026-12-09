import { describe, expect, it } from 'vitest';
import {
  LAMP15_DRGB16_BYTES,
  decodeDialEvent,
  decodeStatus,
  lamp15ResetReasonName,
  encodeDrgb16,
  encodeRearOff,
  encodeRearSolid,
  encodeSetFront,
  encodeStatusRequest,
  frontPercent,
  frontPermille,
  kelvinToRgb,
  rearLedPositions,
  rearSolidBytes,
  rearSolidValues,
  solidByteToLinear,
} from '../src/core/lamp15.js';

const hex = (bytes: Uint8Array) =>
  Buffer.from(bytes).toString('hex').toUpperCase().match(/../g)!.join(' ');
const curve = { minPermille: 1, maxPermille: 1000, gamma: 2.2 };

describe('lamp15 control packets', () => {
  it('match the examples in the firmware protocol', () => {
    expect(
      hex(encodeSetFront({ on: true, permille: 500, kelvin: 4000 }, 300, 0)),
    ).toBe('4C 01 01 00 07 F4 01 A0 0F 2C 01');
    expect(hex(encodeSetFront({ on: false }, 1000, 5))).toBe(
      '4C 01 01 05 00 00 00 00 00 E8 03',
    );
    expect(hex(encodeRearSolid([255, 64, 0], 200, 0))).toBe(
      '4C 01 02 00 FF 40 00 C8 00',
    );
    expect(hex(encodeRearOff(true, 500, 0))).toBe('4C 01 03 00 01 F4 01');
    expect(hex(encodeStatusRequest(1))).toBe('4C 01 04 01');
  });

  it('decodes a 30-byte status reply', () => {
    const reply = new Uint8Array(30);
    reply.set([0x4c, 1, 0x84, 7, 0, 0b0010_1101]);
    reply.set([0x70, 0x01], 6); // front target 368
    reply.set([0x8c, 0x0a], 10); // 2700 K
    reply.set([35, 180, 255], 14);
    reply.set([0x10, 0x0e, 0, 0], 20); // 3600 s
    reply.set([0, 3, 1], 25);
    expect(decodeStatus(reply)).toEqual({
      seq: 7,
      result: 0,
      frontOn: true,
      streamLive: true,
      rearLit: true,
      confirmed: true,
      frontTargetPermille: 368,
      frontTargetKelvin: 2700,
      rearTarget: [35, 180, 255],
      uptimeS: 3600,
      firmware: '0.3.1',
      rssiDbm: null,
      resetReason: null,
      boardAdcRaw: null,
      freeHeap: null,
      dialSeq: null,
    });
    expect(decodeStatus(reply.subarray(0, 27))).toBeNull();
    reply[2] = 0x04;
    expect(decodeStatus(reply)).toBeNull();
  });

  it('decodes the 1.2.0 operating information in a 36-byte reply', () => {
    const bytes = Uint8Array.from(
      '4C 01 84 09 00 21 F4 01 F4 01 A0 0F A0 0F 00 00 00 00 00 00 3C 00 00 00 C1 01 02 00 01 08 06 73 00 C8 7A 2A'
        .split(' ')
        .map((byte) => parseInt(byte, 16)),
    );
    expect(bytes).toHaveLength(36);
    expect(decodeStatus(bytes)).toMatchObject({
      seq: 9,
      frontOn: true,
      confirmed: true,
      frontTargetPermille: 500,
      uptimeS: 60,
      // 0xC1 is -63 dBm.
      rssiDbm: -63,
      firmware: '1.2.0',
      // 6: the task watchdog.
      resetReason: 6,
      boardAdcRaw: 115,
      freeHeap: 31432,
      dialSeq: 42,
    });
    // No ADC reading (0xFFFF) is null, never a value.
    bytes[31] = 0xff;
    bytes[32] = 0xff;
    expect(decodeStatus(bytes)?.boardAdcRaw).toBeNull();
    // Older clients read the first 30 bytes as before.
    expect(decodeStatus(bytes.subarray(0, 30))).toMatchObject({
      firmware: '1.2.0',
      rssiDbm: -63,
      resetReason: null,
      dialSeq: null,
    });
  });

  it('names the SDK reset reasons', () => {
    expect([0, 1, 3, 4, 6, 9, 11, 12].map(lamp15ResetReasonName)).toEqual([
      'unknown',
      'poweron',
      'sw',
      'panic',
      'task_wdt',
      'brownout',
      'fast_sw',
      'unknown',
    ]);
  });

  it('decodes a 0x85 dial event', () => {
    const bytes = (text: string) =>
      Uint8Array.from(text.split(' ').map((byte) => parseInt(byte, 16)));
    expect(decodeDialEvent(bytes('4C 01 85 2A 04 01 17 00'))).toEqual({
      seq: 42,
      gesture: 'right',
      step: 1,
      dialId: 0x17,
    });
    expect(decodeDialEvent(bytes('4C 01 85 2B 05 FF 18 00'))).toEqual({
      seq: 43,
      gesture: 'left',
      step: -1,
      dialId: 0x18,
    });
    expect(
      ['01', '02', '03', '06'].map(
        (cmd) => decodeDialEvent(bytes(`4C 01 85 00 ${cmd} FF 00 00`))?.gesture,
      ),
    ).toEqual(['press', 'press_right', 'press_left', 'long_press']);
    // An unknown command, a short datagram or a status reply is not an event.
    expect(decodeDialEvent(bytes('4C 01 85 00 07 01 00 00'))).toBeNull();
    expect(decodeDialEvent(bytes('4C 01 85 00 04 01 00'))).toBeNull();
    expect(decodeDialEvent(bytes('4C 01 84 00 04 01 00 00'))).toBeNull();
  });
});

describe('front brightness curve', () => {
  it('puts 1 % at the dimmest glow and 100 % at full', () => {
    expect(frontPermille(0, curve)).toBe(0);
    expect(frontPermille(1, curve)).toBe(1);
    expect(frontPermille(100, curve)).toBe(1000);
  });

  it('treats Lugn percent as linear light against the gamma 2.2 permille', () => {
    // The stock party scene's 12 % front: about 11 % of full light.
    const permille = frontPermille(12, curve);
    expect(permille).toBeGreaterThan(330);
    expect(permille).toBeLessThan(400);
    const light = Math.pow((permille - 1) / 999, 2.2);
    expect(light).toBeGreaterThan(0.1);
    expect(light).toBeLessThan(0.12);
  });

  it('is monotonic and reads back every percent exactly', () => {
    for (const shape of [
      curve,
      { minPermille: 20, maxPermille: 800, gamma: 2.2 },
      { minPermille: 1, maxPermille: 1000, gamma: 1 },
    ]) {
      let previous = 0;
      for (let percent = 1; percent <= 100; percent++) {
        const permille = frontPermille(percent, shape);
        expect(permille).toBeGreaterThan(previous);
        previous = permille;
        expect(frontPercent(permille, shape)).toBe(percent);
      }
    }
  });
});

describe('rear solid colour', () => {
  it('scales light linearly with brightness through the firmware gamma', () => {
    expect(rearSolidBytes([255, 128, 0], 100, 100)).toEqual([255, 128, 0]);
    const half = rearSolidBytes([255, 0, 0], 50, 100);
    expect(solidByteToLinear(half[0]) / solidByteToLinear(255)).toBeCloseTo(
      0.5,
      2,
    );
    // The bar's max brightness caps Lugn's 100 %.
    expect(rearSolidBytes([255, 0, 0], 100, 50)).toEqual(half);
  });

  it('never rounds a lit colour to black', () => {
    expect(rearSolidBytes([0, 0, 40], 1, 100)).toEqual([0, 0, 5]);
    expect(rearSolidBytes([0, 0, 1], 1, 100)).toEqual([0, 0, 1]);
  });

  it('reads foreign bytes back as colour and brightness', () => {
    expect(rearSolidValues([0, 0, 0], 100)).toBeNull();
    const read = rearSolidValues(rearSolidBytes([255, 51, 0], 42, 100), 100)!;
    expect(read.brightness).toBeCloseTo(42, -0.5);
    expect(read.rgb[0]).toBe(255);
  });

  it('turns a colour temperature into a white of that tint', () => {
    const warm = kelvinToRgb(2700);
    const cold = kelvinToRgb(6500);
    expect(warm[0]).toBe(255);
    expect(warm[2]).toBeLessThan(warm[1]);
    expect(cold[2]).toBeGreaterThan(warm[2]);
  });
});

describe('DRGB16 stream packets', () => {
  it('writes little-endian linear values, flipped to the wire order', () => {
    const frame = new Float32Array(120);
    frame[0] = 1; // left LED, red full
    frame[119] = 0.5; // right LED, blue half
    const packet = new Uint8Array(LAMP15_DRGB16_BYTES);
    encodeDrgb16(frame, 2, false, packet);
    expect(packet.length).toBe(242);
    expect([...packet.subarray(0, 4)]).toEqual([0x20, 2, 0xff, 0xff]);
    expect([...packet.subarray(240, 242)]).toEqual([0x00, 0x80]);
    encodeDrgb16(frame, 2, true, packet);
    // Flipped: the right LED is first on the wire.
    expect([...packet.subarray(2, 8)]).toEqual([0, 0, 0, 0, 0x00, 0x80]);
    expect([...packet.subarray(236, 242)]).toEqual([0xff, 0xff, 0, 0, 0, 0]);
  });

  it('clamps out-of-range and invalid values', () => {
    const frame = new Float32Array(120).fill(Number.NaN);
    frame[0] = 2;
    frame[1] = -1;
    const packet = encodeDrgb16(
      frame,
      0,
      false,
      new Uint8Array(LAMP15_DRGB16_BYTES),
    );
    expect(packet[1]).toBe(1); // never "no timeout"
    expect([...packet.subarray(2, 8)]).toEqual([0xff, 0xff, 0, 0, 0, 0]);
  });
});

describe('rear LED geometry', () => {
  it('spans the bar with the gap between the two banks', () => {
    const positions = rearLedPositions();
    expect(positions[0]).toBe(0);
    expect(positions[39]).toBeCloseTo(1, 5);
    const pitch = positions[1]! - positions[0]!;
    const gap = positions[20]! - positions[19]!;
    expect(gap / pitch).toBeGreaterThan(6);
    expect(positions[21]! - positions[20]!).toBeCloseTo(pitch, 5);
  });
});
