import type * as NodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => [] as string[]);
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    reads.push(String(args[0]));
    return fs.readFileSync(...args);
  }) as typeof fs.readFileSync;
  return { ...fs, default: { ...fs, readFileSync }, readFileSync };
});

const { createPhotoFrame } = await import('../src/runtime/photo-frame.js');

const placesReads = () => reads.filter((path) => path.endsWith('places.tsv'));

describe('photo frame places', () => {
  it('reads the list of places on the first lookup, not at startup', () => {
    const library = createPhotoFrame({
      albumUrl: 'https://www.icloud.com/sharedalbum/#B0ABCDEFGH12345',
      refreshMinutes: 30,
      maxPhotos: 10,
      cacheDir: join(tmpdir(), 'lugn-photo-frame-places-test'),
      intelligence: { enabled: false },
    });
    expect(placesReads()).toEqual([]);

    // The library's lookup, as a refresh calls it for a picture with a position.
    const { place, country } = (
      library as unknown as {
        options: {
          place: (lat: number, lon: number) => string | null;
          country: (lat: number, lon: number) => string | null;
        };
      }
    ).options;
    expect(place(55.605, 13.0038)).toBe('Malmö');
    expect(country(55.605, 13.0038)).toBe('SE');
    expect(place(59.3293, 18.0686)).toBe('Stockholm');
    expect(placesReads()).toHaveLength(1);
  });
});
