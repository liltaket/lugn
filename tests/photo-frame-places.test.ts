import type * as NodeFs from 'node:fs';
import type * as NodeFsPromises from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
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

// A binary plist with a position in southern Sweden, as Apple stores one.
const LOCATION =
  'YnBsaXN0MDDUAQIDBAUGBwhTYWx0U2xhdFNsb25Vc3BlZWQjQFLzMzMzMzMjQEvD0se4kNYjQCrBLXcxj8UjP+zMzMzMzM0IERUZHSMsNT4AAAAAAAABAQAAAAAAAAAJAAAAAAAAAAAAAAAAAAAARw==';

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

  it('are loaded before a picture of the first listing is named', async () => {
    const jpeg = await sharp({
      create: { width: 200, height: 120, channels: 3, background: '#123456' },
    })
      .jpeg()
      .toBuffer();
    const records = [
      {
        recordName: 'asset-a',
        recordType: 'CPLAsset',
        fields: {
          masterRef: { value: { recordName: 'master-a' } },
          locationEnc: { value: LOCATION },
        },
      },
      {
        recordName: 'master-a',
        recordType: 'CPLMaster',
        fields: {
          resJPEGMedRes: {
            value: { downloadURL: 'https://cvws.icloud-content.com/B/x?e=1' },
          },
          resJPEGMedFileType: { value: 'public.jpeg' },
          resJPEGMedWidth: { value: 200 },
          resJPEGMedHeight: { value: 120 },
        },
      },
    ];
    const resolved = {
      results: [
        {
          databaseScope: 'SHARED',
          zoneID: { zoneName: 'SharedCollection-1' },
          anonymousPublicAccess: { token: 'tok' },
        },
      ],
    };
    const cacheDir = await mkdtemp(join(tmpdir(), 'lugn-places-wiring-'));
    const library = createPhotoFrame(
      {
        albumUrl: 'https://photos.icloud.com/shared/album/ABCDEFGH12345678',
        refreshMinutes: 30,
        maxPhotos: 10,
        cacheDir,
        intelligence: { enabled: false },
      },
      {
        fetch: async (url) => {
          if (url.endsWith('/records/resolve')) return Response.json(resolved);
          if (url.includes('/records/query')) return Response.json({ records });
          return new Response(new Uint8Array(jpeg));
        },
      },
    );
    try {
      await library.refresh();
      expect(library.snapshot().photos).toMatchObject([
        { place: expect.any(String) },
      ]);
    } finally {
      library.dispose();
      await rm(cacheDir, { recursive: true, force: true });
    }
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
