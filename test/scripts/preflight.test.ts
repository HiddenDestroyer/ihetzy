// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// scripts/preflight.sh gates: latch and kill-file checks with spaced paths, the replay gate, option parsing. The slow
// prerequisites (tsc, npm test, git) are stubbed on PATH; replay, config validation and the latch check run the real offline code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/preflight.sh', import.meta.url));
const TRADER_MACHINE = fileURLToPath(new URL('../../src/core/machines/trader.ts', import.meta.url));

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'preflight test ')), bin = join(dir, 'bin');
  mkdirSync(bin);
  const script = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}`); chmodSync(join(bin, name), 0o755); };
  script('npx', 'exit 0\n');
  script('npm', "printf '# pass 1\\n# fail 0\\n'\n");
  script('git', "case \"$1 $2\" in\n'rev-parse --is-inside-work-tree') echo true;;\n'rev-parse --short') echo abc123;;\n'rev-parse --verify') exit 0;;\n'status --porcelain'|'status --short') exit 0;;\n*) exit 2;;\nesac\n");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir };
  delete env.TRADER_STATE_DIR; delete env.TRADER_KILL_FILE; delete env.TRADER_LOG_DIR;
  return { dir, env };
}
const run = (args: string[], env: NodeJS.ProcessEnv) => spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8', timeout: 60_000 });

function config(dir: string, stateDir: string): string {
  const file = join(dir, 'config with space.json');
  writeFileSync(file, JSON.stringify({ executor: 'none', base: 'https://example.invalid', logDir: join(dir, 'log'), stateDir, killFile: join(stateDir, 'KILL'), makerMarkets: join(dir, 'markets.json'), strategy: { name: 'close-fav' } }));
  return file;
}

test('preflight finds a latch in a stateDir whose path contains spaces', () => {
  const f = fixture(), stateDir = join(f.dir, 'state with spaces');
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, 'latch.json'), '{"why":"test latch"}');
  const r = run(['--config', config(f.dir, stateDir)], f.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL  state  .*latched halt in .*state with spaces\/latch\.json/);
  assert.match(r.stdout, /PREFLIGHT FAILED/);
});

test('preflight latch check honours TRADER_STATE_DIR and TRADER_KILL_FILE with spaces, as the trader does', () => {
  const f = fixture(), stateDir = join(f.dir, 'env state dir'), kill = join(f.dir, 'kill file here');
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, 'latch.json'), '{}');
  writeFileSync(kill, '');
  const r = run(['--config', config(f.dir, join(f.dir, 'unused'))], { ...f.env, TRADER_STATE_DIR: stateDir, TRADER_KILL_FILE: kill });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /latched halt in .*env state dir\/latch\.json/);
  assert.match(r.stdout, /kill file here EXISTS/);
});

test('preflight passes the state gate when the spaced stateDir has no latch', () => {
  const f = fixture(), stateDir = join(f.dir, 'clean state');
  mkdirSync(stateDir);
  const r = run(['--config', config(f.dir, stateDir)], f.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASS  state  .*no latch in .*clean state/);
});

test('preflight replay gate fails on an empty log directory (no boot, nothing replayed)', () => {
  const f = fixture(), empty = join(f.dir, 'empty log');
  mkdirSync(empty);
  const r = run(['--replay', empty, '--machine', TRADER_MACHINE], f.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL  replay/);
  assert.match(r.stdout, /PREFLIGHT FAILED/);
});

for (const opt of ['--replay', '--machine', '--config']) {
  test(`preflight ${opt} without a value is a usage error (exit 2), not an endless loop`, () => {
    const f = fixture();
    for (const args of [[opt], [opt, ''], [opt, '--allow-dirty']]) {
      const r = run(args, { ...f.env });
      assert.equal(r.error, undefined, `${args.join(' ')} timed out`);
      assert.equal(r.status, 2, args.join(' '));
      assert.match(r.stderr, new RegExp(`${opt} needs a value`));
    }
  });
}
