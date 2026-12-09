import { cp, mkdir, rm } from 'node:fs/promises';

const target = new URL('../dist/web/', import.meta.url);
await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
await cp(new URL('../web/', import.meta.url), target, { recursive: true });
