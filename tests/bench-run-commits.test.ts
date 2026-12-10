import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = new URL('../bench/run-commits.sh', import.meta.url).pathname;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' });

/** A disposable repo with a stub benchmark and a stub `npx` that replaces tsc. */
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'run-commits-test-'));
  dirs.push(base);
  const repo = join(base, 'repo');
  const tmp = join(base, 'tmp');
  const bin = join(base, 'bin');
  for (const dir of [
    repo,
    tmp,
    bin,
    join(repo, 'bench'),
    join(repo, 'node_modules'),
  ])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(repo, 'tsconfig.bench.json'), '{}');
  writeFileSync(
    join(repo, 'bench', 'lighting-latency.js'),
    `const out = process.argv[process.argv.indexOf('--out') + 1];
require('node:fs').writeFileSync(out, '{}');
console.log('replayed');
process.exit(Number(process.env.STUB_BENCH_EXIT ?? 0));
`,
  );
  // Stands in for `npx tsc -p tsconfig.bench.json`: "compiles" the stub.
  writeFileSync(
    join(bin, 'npx'),
    `#!/usr/bin/env bash
[ "\${STUB_BUILD_FAILS:-}" = 1 ] && exit 7
mkdir -p dist-bench/bench
cp bench/lighting-latency.js dist-bench/bench/lighting-latency.js
`,
  );
  chmodSync(join(bin, 'npx'), 0o755);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'add', 'bench', 'tsconfig.bench.json');
  git(repo, 'commit', '-q', '-m', 'init');
  // An unrelated checkout that must survive every run.
  const other = join(base, 'other');
  git(repo, 'worktree', 'add', '-q', '--detach', other, 'HEAD');
  const run = (env: Record<string, string>) =>
    spawnSync('bash', [script, join(base, 'out'), 'one=HEAD'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...env,
        PATH: `${bin}:${process.env['PATH']}`,
        TMPDIR: tmp,
      },
    });
  const worktrees = () =>
    git(repo, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice(9));
  return { base, repo, tmp, other, run, worktrees };
}

describe('bench/run-commits.sh', () => {
  it('removes its worktree after a successful replay', () => {
    const f = fixture();
    const result = f.run({});
    expect(result.status).toBe(0);
    expect(existsSync(join(f.base, 'out', 'one.json'))).toBe(true);
    expect(readdirSync(f.tmp)).toEqual([]);
    expect(f.worktrees().sort()).toEqual(
      [f.repo, f.other].map((p) => realpath(p)).sort(),
    );
  });

  it.each([
    ['build', { STUB_BUILD_FAILS: '1' }, 7],
    ['benchmark', { STUB_BENCH_EXIT: '3' }, 3],
  ])(
    'removes its worktree and keeps the exit status when the %s fails',
    (_name, env, status) => {
      const f = fixture();
      const result = f.run(env);
      expect(result.status).toBe(status);
      expect(readdirSync(f.tmp)).toEqual([]);
      expect(f.worktrees().sort()).toEqual(
        [f.repo, f.other].map((p) => realpath(p)).sort(),
      );
      expect(existsSync(join(f.other, 'bench'))).toBe(true);
    },
  );
});

function realpath(path: string): string {
  return execFileSync('realpath', [path], { encoding: 'utf8' }).trim();
}
