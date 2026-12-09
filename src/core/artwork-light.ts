/**
 * Reads album artwork for a per-pixel light bar: several distinct colours,
 * where in the cover they sit (left to right), and what kind of cover it is,
 * which picks the motion style (see rear-light.ts).
 *
 * Pixels are compared in OKLab. Near-black, near-white and grey pixels are
 * noise for a lamp and do not vote for colours, but they do shape the
 * character: a dark cover with a few neon colours is a high-contrast cover.
 */
import { decodeArtwork, type DecodedImage } from './artwork-palette.js';
import { kelvinToRgb } from './lamp15.js';
import {
  linearToOklab,
  oklabToLinear,
  rgbToOklab,
  srgbToLinear,
  shiftLab,
  type RearScene,
  type RearStop,
} from './rear-light.js';

export type ArtworkLightCharacter =
  'monochrome' | 'single' | 'duotone' | 'vivid' | 'soft';

export type ArtworkLight = {
  character: ArtworkLightCharacter;
  scene: RearScene;
  /** One line for the log: why this look. */
  evidence: string;
};

const SAMPLE_TARGET = 4096;
const HUE_BINS = 24;
/** OKLab chroma below this is grey for a lamp. */
const MIN_CHROMA = 0.03;
const MIN_LIGHTNESS = 0.18;
/** A cluster needs this share of the colourful weight to become a stop. */
const MIN_CLUSTER_SHARE = 0.05;
const MIN_HUE_SEPARATION = 35;
const MAX_COLOURS = 5;
/** Below this share of colourful samples the cover is effectively monochrome. */
const MIN_CHROMATIC_SHARE = 0.02;

const linearLut = new Float32Array(256);
for (let byte = 0; byte < 256; byte++) linearLut[byte] = srgbToLinear(byte);

type Bin = {
  weight: number;
  L: number;
  a: number;
  b: number;
  x: number;
};

type Cluster = Bin & { hue: number; share: number; chroma: number };

const hueOf = (a: number, b: number) =>
  ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
const hueDistance = (first: number, second: number) => {
  const difference = Math.abs(first - second) % 360;
  return difference > 180 ? 360 - difference : difference;
};
const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

/**
 * A colour a lamp can show well: fixed lightness, chroma lifted for pastels
 * (a pale LED reads as white) but bounded, and pulled into the sRGB gamut.
 */
function lampColour(hue: number, chroma: number): [number, number, number] {
  let c = clamp(chroma * 1.35, 0.07, 0.3);
  const radians = (hue * Math.PI) / 180;
  const linear = [0, 0, 0];
  for (let attempt = 0; attempt < 12; attempt++) {
    oklabToLinear(0.72, c * Math.cos(radians), c * Math.sin(radians), linear);
    if (Math.min(...linear) >= -0.002) break;
    c *= 0.88;
  }
  return [0.72, c * Math.cos(radians), c * Math.sin(radians)];
}

/** Turns decoded artwork into a look for the rear light. Deterministic. */
export function analyseArtworkLight(image: DecodedImage): ArtworkLight {
  const pixels = image.width * image.height;
  const stride = Math.max(1, Math.floor(Math.sqrt(pixels / SAMPLE_TARGET)));
  const bins: Bin[] = Array.from({ length: HUE_BINS }, () => ({
    weight: 0,
    L: 0,
    a: 0,
    b: 0,
    x: 0,
  }));
  let samples = 0;
  let chromatic = 0;
  let sumL = 0;
  let sumL2 = 0;
  let dark = 0;
  // Tint of the whole cover, for monochrome artwork.
  let tintA = 0;
  let tintB = 0;
  let tintWeight = 0;
  for (let y = 0; y < image.height; y += stride) {
    for (let x = 0; x < image.width; x += stride) {
      const offset = (y * image.width + x) * 4;
      if (image.data[offset + 3]! < 128) continue;
      const [L, a, b] = linearToOklab(
        linearLut[image.data[offset]!]!,
        linearLut[image.data[offset + 1]!]!,
        linearLut[image.data[offset + 2]!]!,
      );
      samples++;
      sumL += L;
      sumL2 += L * L;
      if (L < 0.25) dark++;
      if (L > 0.15) {
        tintA += a;
        tintB += b;
        tintWeight++;
      }
      const chroma = Math.hypot(a, b);
      if (chroma < MIN_CHROMA || L < MIN_LIGHTNESS) continue;
      if (L > 0.93 && chroma < 0.07) continue;
      chromatic++;
      // Vivid and light pixels speak for the cover; dim ones still count.
      const weight = Math.min(chroma, 0.25) * (0.3 + L);
      const bin = bins[Math.floor((hueOf(a, b) / 360) * HUE_BINS) % HUE_BINS]!;
      bin.weight += weight;
      bin.L += L * weight;
      bin.a += a * weight;
      bin.b += b * weight;
      bin.x += (x / Math.max(1, image.width - 1)) * weight;
    }
  }
  const meanL = samples > 0 ? sumL / samples : 0;
  const contrast =
    samples > 0 ? Math.sqrt(Math.max(0, sumL2 / samples - meanL * meanL)) : 0;
  const darkShare = samples > 0 ? dark / samples : 1;
  const chromaticShare = samples > 0 ? chromatic / samples : 0;

  const clusters = pickClusters(bins);
  if (chromaticShare < MIN_CHROMATIC_SHARE || clusters.length === 0)
    return monochrome(
      tintWeight > 0 ? tintA / tintWeight : 0,
      tintWeight > 0 ? tintB / tintWeight : 0,
      meanL,
    );

  const phase =
    ((clusters.reduce((sum, cluster) => sum + cluster.hue, 0) % 360) *
      Math.PI) /
    180;
  const meanChroma =
    clusters.reduce((sum, cluster) => sum + cluster.chroma * cluster.share, 0) /
    clusters.reduce((sum, cluster) => sum + cluster.share, 0);
  const maxChroma = Math.max(...clusters.map((cluster) => cluster.chroma));
  const facts = `${clusters.length} colour${clusters.length === 1 ? '' : 's'}, chroma ${maxChroma.toFixed(2)}, contrast ${contrast.toFixed(2)}, dark ${Math.round(darkShare * 100)} %`;

  // Left to right as they sit in the cover.
  clusters.sort(
    (first, second) => first.x - second.x || first.hue - second.hue,
  );
  const stopOf = (cluster: Cluster, pos: number): RearStop => ({
    pos,
    lab: lampColour(cluster.hue, cluster.chroma),
    gain: 0.7 + 0.3 * clamp((cluster.L - 0.2) / 0.6, 0, 1),
  });

  if (clusters.length === 1) {
    const only = clusters[0]!;
    const lab = lampColour(only.hue, only.chroma);
    return {
      character: 'single',
      evidence: `single colour: ${facts}`,
      scene: {
        style: 'drift',
        phase,
        stops: [
          { pos: 0.1, lab: shiftLab(lab, -14, 1.05), gain: 0.85 },
          { pos: 0.5, lab, gain: 1 },
          { pos: 0.9, lab: shiftLab(lab, 14, 0.9), gain: 0.9 },
        ],
      },
    };
  }

  const twoMain = clusters
    .map((cluster) => cluster.share)
    .sort((first, second) => second - first)
    .slice(0, 2)
    .reduce((sum, share) => sum + share, 0);
  if (clusters.length === 2 || twoMain >= 0.88) {
    const main = [...clusters]
      .sort((first, second) => second.share - first.share)
      .slice(0, 2)
      .sort((first, second) => first.x - second.x);
    return {
      character: 'duotone',
      evidence: `duotone: ${facts}`,
      scene: {
        style: 'poles',
        phase,
        stops: [stopOf(main[0]!, 0.2), stopOf(main[1]!, 0.8)],
      },
    };
  }

  // Each colour gets a stretch of the bar by the square root of its share,
  // so small accents stay visible without taking over.
  const widths = clusters.map((cluster) => Math.sqrt(cluster.share));
  const total = widths.reduce((sum, width) => sum + width, 0);
  let start = 0;
  const stops = clusters.map((cluster, index) => {
    const width = widths[index]! / total;
    const stop = stopOf(cluster, start + width / 2);
    start += width;
    return stop;
  });
  const vivid = maxChroma >= 0.17 && (contrast >= 0.22 || darkShare >= 0.35);
  if (vivid)
    return {
      character: 'vivid',
      evidence: `vivid/high contrast: ${facts}`,
      scene: { style: 'glints', phase, stops },
    };
  return {
    character: 'soft',
    evidence: `soft${meanChroma < 0.1 ? ' pastel' : ''}: ${facts}`,
    scene: { style: 'drift', phase, stops },
  };
}

function pickClusters(bins: Bin[]): Cluster[] {
  const total = bins.reduce((sum, bin) => sum + bin.weight, 0);
  if (total <= 0) return [];
  const ranked = bins
    .map((bin, index) => ({ bin, index }))
    .filter(({ bin }) => bin.weight > 0)
    .sort((a, b) => b.bin.weight - a.bin.weight || a.index - b.index);
  const peaks: number[] = [];
  for (const { bin } of ranked) {
    if (bin.weight / total < MIN_CLUSTER_SHARE / 2) break;
    const hue = hueOf(bin.a, bin.b);
    if (peaks.some((peak) => hueDistance(peak, hue) < MIN_HUE_SEPARATION))
      continue;
    peaks.push(hue);
    if (peaks.length === MAX_COLOURS) break;
  }
  // Every bin joins the nearest peak: a cluster is a peak and its shoulders.
  const sums: Bin[] = peaks.map(() => ({ weight: 0, L: 0, a: 0, b: 0, x: 0 }));
  for (const bin of bins) {
    if (bin.weight <= 0) continue;
    const hue = hueOf(bin.a, bin.b);
    let nearest = -1;
    let distance = Infinity;
    peaks.forEach((peak, index) => {
      const d = hueDistance(peak, hue);
      if (d < distance) {
        distance = d;
        nearest = index;
      }
    });
    if (nearest < 0 || distance > 40) continue;
    const sum = sums[nearest]!;
    sum.weight += bin.weight;
    sum.L += bin.L;
    sum.a += bin.a;
    sum.b += bin.b;
    sum.x += bin.x;
  }
  return sums
    .filter((sum) => sum.weight / total >= MIN_CLUSTER_SHARE)
    .map((sum) => {
      const a = sum.a / sum.weight;
      const b = sum.b / sum.weight;
      return {
        weight: sum.weight,
        L: sum.L / sum.weight,
        a,
        b,
        x: sum.x / sum.weight,
        hue: hueOf(a, b),
        chroma: Math.hypot(a, b),
        share: sum.weight / total,
      };
    });
}

/** A calm warm glow, tinted a little when the grey cover leans to a colour. */
function monochrome(tintA: number, tintB: number, meanL: number): ArtworkLight {
  const warm = rgbToOklab(kelvinToRgb(2600));
  const tint = Math.hypot(tintA, tintB);
  const lab: [number, number, number] =
    tint > 0.012
      ? [
          0.72,
          warm[1] * 0.5 + (tintA / tint) * 0.05,
          warm[2] * 0.5 + (tintB / tint) * 0.05,
        ]
      : warm;
  const gain = meanL < 0.3 ? 0.75 : 0.9;
  return {
    character: 'monochrome',
    evidence: `monochrome: ${tint > 0.012 ? 'tinted' : 'warm'} glow, lightness ${meanL.toFixed(2)}`,
    scene: {
      style: 'glow',
      phase: 0,
      stops: [
        { pos: 0.2, lab: shiftLab(lab, -6), gain },
        { pos: 0.8, lab: shiftLab(lab, 6), gain },
      ],
    },
  };
}

/** Convenience for encoded artwork; `null` when it cannot be decoded. */
export function artworkLightFromAsset(asset: {
  body: Uint8Array;
  contentType: string;
}): ArtworkLight | null {
  const image = decodeArtwork(asset);
  return image && image.width * image.height > 0
    ? analyseArtworkLight(image)
    : null;
}
