import { describe, expect, it } from 'vitest';
import {
  decodeStatus,
  encodeColor,
  encodeDrgb16,
  encodeEffect,
  encodeFadeConfig,
  encodeOff,
  encodeRaw,
  encodeRgbcw16,
  encodeStatusRequest,
  encodeWhite,
  linear16ToRgb,
  parseLb100Info,
  rgbToLinear16,
} from '../src/core/lb100.js';

const hex = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(' ');

describe('LB100 control encoders (PROTOCOL.md examples)', () => {
  it('encodes WHITE on, 500 permille, 4000 K, 300 ms without a reply', () => {
    expect(
      hex(encodeWhite({ on: true, permille: 500, kelvin: 4000 }, 300, 0)),
    ).toBe('43 01 01 00 07 f4 01 a0 0f 2c 01');
  });

  it('appends the curve byte and the reply seq', () => {
    expect(
      hex(encodeWhite({ on: true, permille: 500, kelvin: 4000 }, 300, 5, 0)),
    ).toBe('43 01 01 05 07 f4 01 a0 0f 2c 01 00');
  });

  it('leaves the brightness and colour temperature flags off when absent', () => {
    const packet = encodeWhite({ on: true }, 0, 1);
    expect(packet[4]).toBe(0x01);
    expect(hex(packet.subarray(5))).toBe('00 00 00 00 00 00');
    expect(encodeWhite({ on: false, keepEffect: true }, 0, 1)[4]).toBe(0x80);
  });

  it('encodes COLOR (1, 0.25, 0) at 1000 permille over 200 ms', () => {
    expect(
      hex(
        encodeColor(
          { on: true, rgb16: [0xffff, 0x4000, 0], permille: 1000 },
          200,
          0,
        ),
      ),
    ).toBe('43 01 02 00 03 ff ff 00 40 00 00 e8 03 c8 00');
  });

  it('encodes OFF ending a stream over 500 ms', () => {
    expect(hex(encodeOff(true, 500, 0))).toBe('43 01 03 00 01 f4 01');
    expect(hex(encodeOff(false, 0, 9, 2))).toBe('43 01 03 09 00 00 00 02');
  });

  it('encodes STATUS, RAW, EFFECT and FADE_CFG', () => {
    expect(hex(encodeStatusRequest(1))).toBe('43 01 04 01');
    expect(
      hex(encodeEffect({ id: 1, periodMs: 2000, depthPermille: 300 }, 500, 0)),
    ).toBe('43 01 06 00 01 d0 07 2c 01 f4 01');
    expect(hex(encodeRaw([1, 2, 3, 4, 0xffff], 0, 7))).toBe(
      '43 01 05 07 00 01 00 02 00 03 00 04 00 ff ff 00 00',
    );
    expect(hex(encodeFadeConfig(2, 500, 3))).toBe('43 01 07 03 02 f4 01');
  });

  it('never sends 0xFFFF (the lamp default) for an explicit transition', () => {
    const packet = encodeOff(false, 100_000, 1);
    expect(hex(packet.subarray(5, 7))).toBe('fe ff');
  });
});

describe('LB100 realtime frames', () => {
  it('encodes DRGB16 full red with a 2 s timeout (PROTOCOL.md example)', () => {
    expect(hex(encodeDrgb16([1, 0, 0], 2))).toBe('20 02 ff ff 00 00 00 00');
  });

  it('encodes RGBCW16 and clamps the timeout to 1..10 s', () => {
    const frame = encodeRgbcw16([0, 0, 0, 0.5, 1], 30);
    expect(frame).toHaveLength(12);
    expect(hex(frame)).toBe('21 0a 00 00 00 00 00 00 00 80 ff ff');
    expect(encodeDrgb16([0, 0, 0], 0)[1]).toBe(1);
  });
});

describe('LB100 status reply', () => {
  /** lb_build_status, written out by hand from proto.c. */
  function reply(): Uint8Array {
    const o = Buffer.alloc(52);
    o.set([0x43, 1, 0x84, 7, 0]);
    o[5] = 0x01 | 0x02 | 0x08 | 0x10 | 0x40;
    o[6] = 2;
    o[7] = 2;
    o.writeUInt16LE(620, 8);
    o.writeUInt16LE(311, 10);
    o.writeUInt16LE(3000, 12);
    o.writeUInt16LE(3500, 14);
    o.writeUInt16LE(65535, 16);
    o.writeUInt16LE(4096, 18);
    o.writeUInt16LE(0, 20);
    [100, 200, 300, 400, 500].forEach((duty, index) =>
      o.writeUInt16LE(duty, 22 + index * 2),
    );
    o.writeUInt16LE(13000, 32);
    o.writeUInt32LE(86_461, 34);
    o.writeUInt32LE(0xdeadbeef, 38);
    o.writeUInt16LE(42, 42);
    o.writeInt8(-61, 44);
    o.set([0, 1, 19], 45);
    o[48] = 2;
    o[49] = 30;
    o[50] = 1;
    o[51] = 1;
    return o;
  }

  it('decodes every field', () => {
    expect(decodeStatus(reply())).toEqual({
      seq: 7,
      result: 0,
      on: true,
      lit: true,
      streamLive: false,
      fading: true,
      confirmed: true,
      safeMode: false,
      effectRunning: true,
      goldenStaged: false,
      base: 2,
      defaultCurve: 2,
      targetPermille: 620,
      currentPermille: 311,
      targetKelvin: 3000,
      currentKelvin: 3500,
      targetRgb16: [65535, 4096, 0],
      duty: [100, 200, 300, 400, 500],
      pwmPeriod: 13000,
      uptimeS: 86_461,
      bootId: 0xdeadbeef,
      commandGeneration: 42,
      rssiDbm: -61,
      firmware: '0.1.19',
      resetReason: 2,
      streamFps: 30,
      limited: true,
      effectId: 1,
      mac: null,
    });
  });

  it('reads the station MAC that 0.1.25 appends', () => {
    const withMac = new Uint8Array(58);
    withMac.set(reply());
    withMac.set([0xd8, 0x1f, 0x12, 0x30, 0x45, 0x9e], 52);
    expect(decodeStatus(withMac)?.mac).toBe('d8:1f:12:30:45:9e');
    expect(decodeStatus(withMac.subarray(0, 57))?.mac).toBeNull();
  });

  it('takes appended fields and refuses short, foreign or lamp15 replies', () => {
    const longer = new Uint8Array(60);
    longer.set(reply());
    expect(decodeStatus(longer)?.bootId).toBe(0xdeadbeef);
    expect(decodeStatus(reply().subarray(0, 51))).toBeNull();
    const lamp15 = reply();
    lamp15[0] = 0x4c;
    expect(decodeStatus(lamp15)).toBeNull();
    const request = reply();
    request[2] = 0x04;
    expect(decodeStatus(request)).toBeNull();
  });
});

describe('LB100 colour mapping', () => {
  it('turns gamma-encoded RGB into a linear direction with a full peak', () => {
    expect(rgbToLinear16([255, 128, 0])).toEqual([65535, 14386, 0]);
    expect(rgbToLinear16([0, 0, 0])).toBeNull();
    expect(rgbToLinear16([10, 10, 10])).toEqual([65535, 65535, 65535]);
  });

  it('reads a linear direction back as the colour Lugn sent', () => {
    expect(linear16ToRgb(rgbToLinear16([255, 128, 0])!)).toEqual([255, 128, 0]);
    expect(linear16ToRgb([0, 0, 0])).toBeNull();
  });
});

describe('LB100 GET /info', () => {
  /** What a real strip answered on 0.1.18, trimmed. */
  const firmware0118 = {
    fw: '0.1.18',
    uptime_s: 83,
    boot_id: 2967237115,
    reset: 1,
    rssi: -40,
    rescue: { confirmed: 1, safe: 0, run_crc: 870247185, unhealthy: 0 },
    lamp: { on: 0, base: 1, pm_set: 0, ct_set: 4000, rgb: [1, 1, 1] },
    heap: { free: 98440, min: 95696 },
    hw: { temp_raw: 307, temp_c10: 394, temp_reads: 3, temp_fails: 0 },
  };

  it('reads 0.1.18, which has no over-temperature guard yet', () => {
    expect(parseLb100Info(firmware0118)).toEqual({
      firmware: '0.1.18',
      uptimeS: 83,
      bootId: 2967237115,
      resetReason: 1,
      rssiDbm: -40,
      confirmed: true,
      safeMode: false,
      temperatureC: 39.4,
      temperatureMaxC: null,
      thermalState: null,
      thermalScalePermille: null,
      thermalTrips: null,
      heapFree: 98440,
    });
  });

  it('reads the guard from 0.1.19', () => {
    const info = parseLb100Info({
      ...firmware0118,
      fw: '0.1.19',
      hw: {
        ...firmware0118.hw,
        therm: 1,
        therm_pm: 300,
        temp_max_c10: 1012,
        therm_trips: 2,
      },
    });
    expect(info).toMatchObject({
      firmware: '0.1.19',
      temperatureMaxC: 101.2,
      thermalState: 1,
      thermalScalePermille: 300,
      thermalTrips: 2,
    });
  });

  it('turns odd fields into null instead of failing', () => {
    expect(
      parseLb100Info({
        fw: 'OpenBeken',
        boot_id: 5,
        uptime_s: '83',
        rssi: 0,
        rescue: 'yes',
        hw: { temp_c10: 1560, therm: 7, temp_max_c10: null },
        heap: [1, 2],
      }),
    ).toEqual({
      firmware: null,
      uptimeS: null,
      bootId: 5,
      resetReason: null,
      rssiDbm: null,
      confirmed: null,
      safeMode: null,
      temperatureC: null,
      temperatureMaxC: null,
      thermalState: null,
      thermalScalePermille: null,
      thermalTrips: null,
      heapFree: null,
    });
  });

  it('refuses a body that is not LB100 info', () => {
    expect(parseLb100Info(null)).toBeNull();
    expect(parseLb100Info([1, 2])).toBeNull();
    expect(parseLb100Info('ok')).toBeNull();
    expect(parseLb100Info({ hello: 1 })).toBeNull();
  });
});
