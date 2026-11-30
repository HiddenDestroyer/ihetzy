// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateStrategy, validateConfig } from '../../src/core/trader.ts';

test('lead siblings reject a supported source belonging to another named rule', () => {
  for (const [name, sources] of [['eth-lead', ['BTCUSDT', 'SOLUSDT']], ['sol-lead', ['BTCUSDT', 'ETHUSDT']]] as const) {
    for (const source of sources) {
      assert.ok(validateStrategy({ name, cfg: { source } }).some((x) => x.includes('source must be')));
      assert.ok(validateStrategy({ name, cfg: { source, betas: { [source === 'BTCUSDT' ? 'ETHUSDT' : 'BTCUSDT']: 1 } } }).some((x) => x.includes('source must be')));
    }
  }
});

test('lead siblings reject the ignored legacy scalar beta controls, including zero', () => {
  for (const name of ['eth-lead', 'sol-lead']) for (const key of ['ethBeta', 'solBeta']) {
    assert.ok(validateStrategy({ name, cfg: { [key]: 0 } }).some((x) => x.includes(`${key} is ignored`)));
  }
  assert.deepEqual(validateStrategy({ name: 'btc-lead', cfg: { ethBeta: 0, solBeta: 0 } }), []);
});

test('explicit null and malformed beta maps fail closed; unsupported source keeps its original single error', () => {
  for (const name of ['eth-lead', 'sol-lead']) {
    for (const betas of [null, {}, [], { BTCUSDT: 0 }, { BTCUSDT: -1 }, { BTCUSDT: 2.1 }, { BTCUSDT: NaN }, { BTCUSDT: Infinity }, { BTCUSDT: 'one' }, { DOGEUSDT: 1 }]) {
      assert.ok(validateStrategy({ name, cfg: { betas } }).length > 0, JSON.stringify({ name, betas }));
    }
    assert.equal(validateStrategy({ name, cfg: { source: 'XRPUSDT' } }).length, 1);
  }
});

test('the example lead config and explicit default source+betas are accepted', () => {
  const lead = JSON.parse(readFileSync(new URL('../../config/trader.lead.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateConfig(lead), []);
  assert.deepEqual(validateStrategy({ name: 'eth-lead', cfg: { source: 'ETHUSDT', betas: { SOLUSDT: 0.8, BTCUSDT: 0.5 }, hurdleC: 4, maxShares: 4, minShares: 2 } }), []);
  assert.deepEqual(validateStrategy({ name: 'sol-lead', cfg: { source: 'SOLUSDT', betas: { BTCUSDT: 0.4, ETHUSDT: 0.5 }, hurdleC: 4, maxShares: 4, minShares: 2 } }), []);
});

test('omitted source and betas retain accepted presets and the existing legacy BTC boot cfg', () => {
  for (const name of ['eth-lead', 'sol-lead']) assert.deepEqual(validateStrategy({ name, cfg: { maxShares: 4 } }), []);
  assert.deepEqual(validateStrategy({ name: 'btc-lead', cfg: { hurdleC: 4, maxShares: 4, minShares: 2 } }), []);
});

test('cfg.name cannot rename any lead instance at startup', () => {
  for (const name of ['btc-lead', 'eth-lead', 'sol-lead']) {
    assert.ok(validateStrategy({ name, cfg: { name: 'vol-edge' } }).some((x) => x.includes('unknown strategy.cfg key name')));
  }
});
