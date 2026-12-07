import type * as NodeFs from 'node:fs';
import type * as NodeFsPromises from 'node:fs/promises';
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
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFsPromises>();
  const readFile = ((...args: Parameters<typeof fs.readFile>) => {
    reads.push(String(args[0]));
    return fs.readFile(...args);
  }) as typeof fs.readFile;
  return { ...fs, default: { ...fs, readFile }, readFile };
});

const { createPhotoFrame, createPlaces } =
  await import('../src/runtime/photo-frame.js');

const placesReads = () => reads.filter((path) => path.endsWith('places.tsv'));

describe('photo frame places', () => {
  it('are not read when the photo frame is created', () => {
    reads.length = 0;
    createPhotoFrame({
      albumUrl: 'https://photos.icloud.com/shared/album/ABCDEFGH12345678',
      refreshMinutes: 30,
      maxPhotos: 10,
      cacheDir: join(tmpdir(), 'lugn-photo-frame-places-test'),
      intelligence: { enabled: false },
    });
    expect(placesReads()).toEqual([]);
  });

  it('are read once, when first needed', async () => {
    reads.length = 0;
    const places = createPlaces();
    expect(placesReads()).toEqual([]);
    expect(places.place(55.605, 13.0038)).toBeNull();

    await places.ready();
    await places.ready();

    expect(places.place(55.605, 13.0038)).toBe('Malmö');
    expect(places.country(55.605, 13.0038)).toBe('SE');
    expect(places.place(59.3293, 18.0686)).toBe('Stockholm');
    expect(placesReads()).toHaveLength(1);
  });

  it('report an unreadable list once and leave pictures without a place', async () => {
    const warn = vi.fn();
    // A list that has gone missing since startup.
    const places = createPlaces(warn, join(tmpdir(), 'places.tsv-missing'));

    await places.ready();
    await places.ready();

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('could not be read'),
    );
    expect(places.place(55.605, 13.0038)).toBeNull();
  });
});
