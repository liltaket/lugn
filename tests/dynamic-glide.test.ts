import { describe, expect, it } from 'vitest';
import {
  glideDuration,
  glideFinished,
  glideValueAt,
  makeGlide,
  type Glide,
} from '../src/core/dynamic-glide.js';

const times = {
  darkenMs: 6000,
  brightenMs: 4000,
  quickMs: 1800,
  colorMs: 2000,
};
const white = (brightness: number, colorTemperature = 4000) => ({
  power: true,
  brightness,
  colorTemperature,
});

function sample(glide: Glide, step = 100) {
  const out = [];
  for (let t = 0; t <= glide.durationMs + step; t += step)
    out.push(glideValueAt(glide, glide.startedAt + t));
  return out;
}

describe('dynamic glide', () => {
  it('moves smoothly and monotonically from one white to another and ends exactly on the goal', () => {
    const glide = makeGlide(white(65), white(6, 2200), 6000, 0)!;
    const values = sample(glide);
    const brightness = values.map((value) => value.brightness!);
    expect(brightness[0]).toBe(65);
    expect(brightness.at(-1)).toBe(6);
    for (let i = 1; i < brightness.length; i++)
      expect(brightness[i]!).toBeLessThanOrEqual(brightness[i - 1]!);
    // No step is a jump: at 100 ms the largest change is a couple of points.
    for (let i = 1; i < brightness.length; i++)
      expect(brightness[i - 1]! - brightness[i]!).toBeLessThanOrEqual(3);
    expect(glideValueAt(glide, 6000)).toEqual(white(6, 2200));
    const kelvin = values.map((value) => value.colorTemperature!);
    expect(kelvin[0]).toBe(4000);
    expect(kelvin.at(-1)).toBe(2200);
    expect(glideFinished(glide, 5999)).toBe(false);
    expect(glideFinished(glide, 6000)).toBe(true);
  });

  it('fades in perceptual steps, so the middle of a fade is not near the top', () => {
    const glide = makeGlide(white(80), white(5), 6000, 0)!;
    const middle = glideValueAt(glide, 3000).brightness!;
    // Linear would give about 42; the perceptual midpoint is darker.
    expect(middle).toBeLessThan(35);
    expect(middle).toBeGreaterThan(10);
  });

  it('turns on from dark and off through a dim lamp that is switched off at the end', () => {
    const up = makeGlide({ power: false }, white(40), 4000, 0)!;
    const first = glideValueAt(up, 1);
    expect(first).toMatchObject({
      power: true,
      brightness: 1,
      colorTemperature: 4000,
    });
    expect(glideValueAt(up, 4000)).toEqual(white(40));
    const down = makeGlide(white(30), { power: false }, 6000, 0)!;
    expect(glideValueAt(down, 3000).power).toBe(true);
    expect(glideValueAt(down, 5900).brightness).toBe(1);
    expect(glideValueAt(down, 6000)).toEqual({ power: false });
  });

  it('keeps RGB colours moving per channel', () => {
    const glide = makeGlide(
      { power: true, brightness: 50, rgb: [255, 0, 0] },
      { power: true, brightness: 50, rgb: [0, 0, 255] },
      2000,
      0,
    )!;
    expect(glideValueAt(glide, 1000).rgb).toEqual([128, 0, 128]);
  });

  it('dips through a dim point when the lamp changes between white and colour', () => {
    const glide = makeGlide(
      white(60),
      { power: true, brightness: 60, rgb: [200, 40, 40] },
      4000,
      0,
    )!;
    const values = sample(glide, 50);
    const brightness = values.map((value) => value.brightness!);
    expect(Math.min(...brightness)).toBeLessThanOrEqual(15);
    // The colour mode changes only at the bottom of the dip.
    const switchAt = values.findIndex((value) => value.rgb !== undefined);
    expect(brightness[switchAt]!).toBeLessThanOrEqual(15);
    for (let i = 1; i < values.length; i++)
      expect(Math.abs(brightness[i]! - brightness[i - 1]!)).toBeLessThanOrEqual(
        8,
      );
  });

  it('reverses half way without a jump when the new glide starts from the sampled point', () => {
    const down = makeGlide(white(65), white(6, 2200), 6000, 1000)!;
    const now = 1000 + 2200;
    const at = glideValueAt(down, now);
    const back = makeGlide(at, white(65), 4000, now)!;
    expect(glideValueAt(back, now)).toEqual(at);
    const after = glideValueAt(back, now + 100).brightness!;
    expect(Math.abs(after - at.brightness!)).toBeLessThanOrEqual(2);
    expect(glideValueAt(back, now + 4000)).toEqual(white(65));
    // Reversing again immediately is just as continuous.
    const mid = glideValueAt(back, now + 1500);
    const again = makeGlide(mid, white(6, 2200), 6000, now + 1500)!;
    expect(glideValueAt(again, now + 1500)).toEqual(mid);
  });

  it('does not glide a lamp it knows nothing about', () => {
    expect(makeGlide(undefined, white(40), 4000, 0)).toBeNull();
    expect(makeGlide({ power: true }, white(40), 4000, 0)).toBeNull();
    expect(makeGlide({ power: false }, { power: false }, 4000, 0)).toBeNull();
    expect(makeGlide(white(40), white(20), 0, 0)).toBeNull();
  });

  it('picks the time from the direction and the reason', () => {
    expect(glideDuration(white(60), white(6), times, false)).toBe(6000);
    expect(glideDuration(white(6), white(60), times, false)).toBe(4000);
    expect(glideDuration(white(6), white(60), times, true)).toBe(1800);
    expect(glideDuration(white(40), white(41), times, false)).toBe(2000);
    expect(glideDuration({ power: false }, white(30), times, false)).toBe(4000);
    expect(glideDuration(white(30), { power: false }, times, true)).toBe(6000);
  });
});
