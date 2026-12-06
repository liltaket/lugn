// Compiles the extension and packs it as an unsigned .xpi. Usage:
//   node agents/browser-extension/scripts/build.mjs [outDir] [--extra-match <pattern>]...
// `--extra-match` adds a content-script match pattern for a local test page; the
// package is then named `-test` and must never be installed for daily use.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const extra = [];
for (let i = 0; i < args.length; i++)
  if (args[i] === '--extra-match') extra.push(args.splice(i--, 2)[1]);
const out = resolve(args[0] ?? join(root, 'dist'));
const build = join(root, 'build');
const tsc = resolve(root, '../../node_modules/.bin/tsc');

rmSync(build, { recursive: true, force: true });
execFileSync(tsc, ['-p', join(root, 'tsconfig.json')], { stdio: 'inherit' });
// The page script is a classic script, but the compiler marks every file of an
// ES-module project with an empty export. A classic script must not have one.
const page = join(build, 'content-video.js');
const pageSource = readFileSync(page, 'utf8').replace(
  /^export \{\};?\n?/gm,
  '',
);
if (/^\s*(import|export)\b/m.test(pageSource))
  throw new Error(
    'content-video.js must be a classic script without imports or exports',
  );
writeFileSync(page, pageSource);
const stage = join(out, 'unpacked');
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(build, stage, { recursive: true });
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
if (extra.length > 0) manifest.content_scripts[0].matches.push(...extra);
writeFileSync(
  join(stage, 'manifest.json'),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
const suffix = extra.length > 0 ? '-test' : '';
const xpi = join(out, `lugn-browser-context-${manifest.version}${suffix}.xpi`);
rmSync(xpi, { force: true });
execFileSync('zip', ['-X', '-r', '-q', xpi, '.'], {
  cwd: stage,
  stdio: 'inherit',
});
console.log(xpi);
