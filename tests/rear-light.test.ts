import { describe, expect, it } from 'vitest';
import { analyseArtworkLight } from '../src/core/artwork-light.js';
import type { DecodedImage } from '../src/core/artwork-palette.js';
import { rearLedPositions } from '../src/core/lamp15.js';
import {
  accentScene,
  linearToSrgb,
  renderRearScene,
  rgbToOklab,
  type RearScene,
} from '../src/core/rear-light.js';

type Pixel = [number, number, number];

function image(
  pixel: (x: number, y: number) => Pixel,
  width = 64,
  height = 64,
): DecodedImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x / width, y / height);
      data.set([r, g, b, 255], (y * width + x) * 4);
    }
  return { width, height, data };
}

const positions = rearLedPositions();
const frame = () => new Float32Array(120);
const hueOf = (rgb: readonly number[]) => {
  const [, a, b] = rgbToOklab([
    linearToSrgb(rgb[0]!),
    linearToSrgb(rgb[1]!),
    linearToSrgb(rgb[2]!),
  ]);
  return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
};
const led = (out: Float32Array, index: number) =>
  Array.from(out.subarray(index * 3, index * 3 + 3));

describe('artwork analysis for the rear light', () => {
  it('reads a grey cover as a calm warm glow', () => {
    const light = analyseArtworkLight(
      image((x, y) => {
        const v = Math.round(40 + 180 * ((x + y) / 2));
        return [v, v, v];
      }),
    );
    expect(light.character).toBe('monochrome');
    expect(light.scene.style).toBe('glow');
    const out = frame();
    renderRearScene(light.scene, 0, 0, 1, positions, out);
    const [r, , b] = led(out, 20);
    expect(r!).toBeGreaterThan(b!); // warm
  });

  it('ignores near-black and near-white noise', () => {
    const light = analyseArtworkLight(
      image((x) => (x < 0.5 ? [4, 4, 6] : [250, 250, 248])),
    );
    expect(light.character).toBe('monochrome');
  });

  it('keeps a duotone as two poles in their places, left to right', () => {
    const light = analyseArtworkLight(
      image((x) => (x < 0.5 ? [220, 30, 40] : [30, 60, 220])),
    );
    expect(light.character).toBe('duotone');
    expect(light.scene.style).toBe('poles');
    const out = frame();
    renderRearScene(light.scene, 0, 0, 1, positions, out);
    const left = led(out, 0);
    const right = led(out, 39);
    expect(left[0]!).toBeGreaterThan(left[2]!); // red on the left
    expect(right[2]!).toBeGreaterThan(right[0]!); // blue on the right
  });

  it('gives a dark cover with neon colours travelling glints', () => {
    const light = analyseArtworkLight(
      image((x, y) => {
        if (y > 0.45 && y < 0.55)
          return x < 0.33
            ? [255, 0, 200]
            : x < 0.66
              ? [0, 255, 230]
              : [255, 230, 0];
        return [8, 6, 12];
      }),
    );
    expect(light.character).toBe('vivid');
    expect(light.scene.style).toBe('glints');
    expect(light.scene.stops.length).toBe(3);
    // Spatial order of the cover is kept: magenta, cyan, yellow.
    const hues = light.scene.stops.map((stop) => {
      const [, a, b] = stop.lab;
      return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
    });
    expect(hues[0]! > 300 || hues[0]! < 20).toBe(true);
    expect(hues[1]!).toBeGreaterThan(150);
    expect(hues[1]!).toBeLessThan(230);
  });

  it('reads a pastel cover as a soft drifting gradient with lifted colour', () => {
    const light = analyseArtworkLight(
      image((x) =>
        x < 0.33
          ? [240, 200, 210]
          : x < 0.66
            ? [200, 225, 240]
            : [215, 240, 205],
      ),
    );
    expect(light.character).toBe('soft');
    expect(light.scene.style).toBe('drift');
    for (const stop of light.scene.stops)
      expect(Math.hypot(stop.lab[1], stop.lab[2])).toBeGreaterThanOrEqual(0.07);
  });

  it('is deterministic', () => {
    const cover = image((x, y) => [
      Math.round(255 * x),
      Math.round(255 * y),
      128,
    ]);
    expect(analyseArtworkLight(cover)).toEqual(analyseArtworkLight(cover));
  });
});

describe('rear light frames', () => {
  const scenes: RearScene[] = [
    accentScene([35, 180, 255]),
    { ...accentScene([255, 40, 120]), style: 'glints', phase: 1 },
    { ...accentScene([255, 160, 40]), style: 'glow' },
    {
      style: 'poles',
      phase: 2,
      stops: [
        { pos: 0.2, lab: rgbToOklab([255, 0, 0]), gain: 1 },
        { pos: 0.8, lab: rgbToOklab([0, 0, 255]), gain: 0.8 },
      ],
    },
  ];

  it('depends only on its inputs and stays within range', () => {
    for (const scene of scenes) {
      const a = frame();
      const b = frame();
      renderRearScene(scene, 12_345, 0.7, 0.6, positions, a);
      renderRearScene(scene, 12_345, 0.7, 0.6, positions, b);
      expect(a).toEqual(b);
      for (const value of a) {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(1);
      }
    }
  });

  it('is still when there is no motion', () => {
    for (const scene of scenes) {
      const a = frame();
      const b = frame();
      renderRearScene(scene, 0, 0, 0.5, positions, a);
      renderRearScene(scene, 47_000, 0, 0.5, positions, b);
      expect(Array.from(b)).toEqual(Array.from(a));
    }
  });

  it('never flashes: frame-to-frame change at 25 fps stays tiny', () => {
    for (const scene of scenes) {
      const previous = frame();
      const next = frame();
      renderRearScene(scene, 0, 1, 1, positions, previous);
      let worst = 0;
      for (let t = 40; t < 120_000; t += 40) {
        renderRearScene(scene, t, 1, 1, positions, next);
        for (let index = 0; index < 120; index++)
          worst = Math.max(worst, Math.abs(next[index]! - previous[index]!));
        previous.set(next);
      }
      // Under 2 % of full light per frame even at full motion.
      expect(worst).toBeLessThan(0.02);
    }
  });

  it('moves gently over seconds when moving', () => {
    const scene = scenes[0]!;
    const a = frame();
    const b = frame();
    renderRearScene(scene, 0, 1, 1, positions, a);
    renderRearScene(scene, 6_000, 1, 1, positions, b);
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });

  it('spreads an accent colour as nearby hues around the colour itself', () => {
    const out = frame();
    renderRearScene(accentScene([35, 180, 255]), 0, 0, 1, positions, out);
    const middle = hueOf(led(out, 19));
    const left = hueOf(led(out, 0));
    const right = hueOf(led(out, 39));
    expect(Math.abs(left - middle)).toBeGreaterThan(8);
    expect(Math.abs(right - middle)).toBeGreaterThan(8);
    expect(Math.abs(left - middle)).toBeLessThan(40);
    // A white accent stays white.
    renderRearScene(accentScene([255, 255, 255]), 0, 0, 1, positions, out);
    expect(led(out, 0)[0]).toBeCloseTo(led(out, 0)[2]!, 1);
  });
});
