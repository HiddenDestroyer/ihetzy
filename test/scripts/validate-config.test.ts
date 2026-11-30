// scripts/validate-config.ts validates the effective config the trader would run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEnvOverrides, validateConfig, type TraderConfig } from '../../src/core/trader.ts';

const SCRIPT = fileURLToPath(new URL('../../scripts/validate-config.ts', import.meta.url));
const base = (): TraderConfig => ({ executor: 'none', base: 'https://example.invalid', logDir: 'l', stateDir: 's', killFile: 's/KILL', makerMarkets: 'm.json', strategy: { name: 'close-fav' } });
const run = (cfg: unknown, env: NodeJS.ProcessEnv = {}) => {
  const file = join(mkdtempSync(join(tmpdir(), 'validate-config-')), 'c.json');
  writeFileSync(file, JSON.stringify(cfg));
  const e = { ...process.env, ...env };
  for (const k of ['TRADER_LOG_DIR', 'TRADER_STATE_DIR', 'TRADER_KILL_FILE']) if (!(k in env)) delete e[k];
  return spawnSync(process.execPath, [SCRIPT, file], { env: e, encoding: 'utf8' });
};

test('validate-config rejects a close-fav maxPx the strategy constructor refuses (cross-field constraint)', () => {
  const cfg = { ...base(), strategy: { name: 'close-fav', cfg: { maxPx: 100 } } };
  assert.ok(validateConfig(cfg).some((p) => p.startsWith('strategy close-fav:')), String(validateConfig(cfg)));
  const r = run(cfg);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FAIL[\s\S]*strategy close-fav/);
  assert.equal(run(base()).status, 0, run(base()).stderr);
});

test('validate-config rejects misspelt paper and top-level keys; _comments are allowed', () => {
  assert.ok(validateConfig({ ...base(), paper: { latencyMS: 5 } } as unknown as TraderConfig).includes('unknown paper key latencyMS'));
  assert.ok(validateConfig({ ...base(), exitWhenFinshed: true } as unknown as TraderConfig).includes('unknown config key exitWhenFinshed'));
  assert.deepEqual(validateConfig({ ...base(), _doc: 'note' } as unknown as TraderConfig), []);
  assert.equal(run({ ...base(), paper: { latencyMS: 5 } }).status, 1);
});

test('validate-config applies TRADER_LOG_DIR / TRADER_STATE_DIR / TRADER_KILL_FILE as the trader does', () => {
  const { logDir, stateDir, killFile, ...rest } = base();
  void logDir; void stateDir; void killFile;
  assert.equal(run(rest).status, 1); // no paths in the file
  assert.equal(run(rest, { TRADER_LOG_DIR: '/x/log', TRADER_STATE_DIR: '/x/state' }).status, 0);
  const c = applyEnvOverrides(base(), { TRADER_STATE_DIR: '/a b', TRADER_KILL_FILE: '/k' });
  assert.equal(c.stateDir, '/a b'); assert.equal(c.killFile, '/k');
  assert.equal(applyEnvOverrides(base(), { TRADER_STATE_DIR: '/a b' }).killFile, '/a b/KILL');
  assert.equal(applyEnvOverrides(base(), {}).stateDir, 's');
});
