// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// The trader selects its venue from the adapter registry (config key `venue`, default 'agara'). Offline only: no
// network, fake credential values that are never sent anywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateConfig } from '../../src/core/trader.ts';
import { agaraAdapter } from '../../src/venue-api/agara.ts';
import { registerVenue } from '../../src/venue-api/registry.ts';
import { VenueConfigError } from '../../src/venue-api/types.ts';

const base = () => JSON.parse(readFileSync('config/trader.json', 'utf8'));

test('trader config validation rejects an unknown venue', () => {
  assert.deepEqual(validateConfig(base()), [], 'no venue key = agara, as before');
  assert.deepEqual(validateConfig({ ...base(), venue: 'agara' }), []);
  assert.ok(validateConfig({ ...base(), venue: 'nope' }).some((x) => /venue must be a registered venue/.test(x)));
  assert.ok(validateConfig({ ...base(), venue: 42 as unknown as string }).some((x) => /venue must be a registered venue/.test(x)));
});

test('trader config validation refuses a venue the trader cannot run (no in-process recorder, no live)', () => {
  // a registered adapter with no in-process recorder, no paper executor and no live section (this test process only)
  const { live: _live, ...rest } = agaraAdapter;
  registerVenue({ ...rest, name: 'no-recorder', caps: { ...agaraAdapter.caps, venue: 'no-recorder' }, recording: { ...agaraAdapter.recording, start: undefined }, orders: { ...agaraAdapter.orders, createPaperExecutor: undefined } });
  const p = validateConfig({ ...base(), venue: 'no-recorder' });
  assert.ok(p.some((x) => /venue no-recorder has no in-process recorder/.test(x)), p.join('; '));
  assert.ok(validateConfig({ ...base(), venue: 'no-recorder', executor: 'live' }).some((x) => /no live trading through the trader/.test(x)));
});

test('agara live.loadEnv keeps the old trader checks: names only, base must be the venue, /order/v1 only', () => {
  const key = 'ab'.repeat(32), env = { AGARA_VENUE: 'sandbox', AGARA_PAT: 'agt_fake', AGARA_PRIVATE_KEY: key, AGARA_DEPOSIT_WALLET: '0x' + '12'.repeat(20) } as Record<string, string | undefined>;
  assert.throws(() => agaraAdapter.live!.loadEnv({ base: 'x', env: {} }), (e: Error) => !(e instanceof VenueConfigError) && /AGARA_PAT/.test(e.message));
  const err = (() => { try { agaraAdapter.live!.loadEnv({ base: 'https://wrong.invalid', env }); } catch (e) { return e as Error; } return null; })();
  assert.ok(err instanceof VenueConfigError && /is not the venue's \(sandbox\) base/.test(err.message));
  assert.ok(!err.message.includes(key), 'never the key');
  assert.equal(env.AGARA_PRIVATE_KEY, `0x${key}`, 'a key without 0x is accepted, as before');
  assert.equal(agaraAdapter.recording.defaultBase, 'https://app.agara.xyz');
  assert.deepEqual(agaraAdapter.secretEnvVars, ['AGARA_PAT', 'AGARA_PRIVATE_KEY']);
});
