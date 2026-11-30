// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// The simulator runner takes the decoder, the sim defaults and the fee from a NAMED venue adapter (--venue / config
// key "venue"); without a venue nothing changes. A venue registered under another name, with nothing but an adapter,
// is simulated from its own event log (no edit to src/sim).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSimulator, simulateVenue, updatesOf } from '../../src/sim/run.ts';
import type { State } from '../../src/sm/state.ts';
import type { Strategy, Wanted } from '../../src/sm/strategy/types.ts';
import { agaraAdapter } from '../../src/venue-api/agara.ts';
import { registerVenue } from '../../src/venue-api/registry.ts';
import { generateSession } from '../../examples/synthetic-session.ts';

const opts = { strategy: 'stale-quote', latencyMs: 20, jitterMs: 0, seed: 1 };

test('runner without a venue keeps the old wiring; a named venue brings its sim defaults and fee under the config', () => {
  const old = buildSimulator(opts);
  assert.equal(old.machine.venue, 'agara');
  assert.equal(old.cfg.takerDelayMs, undefined, 'no hold unless the config sets one');
  assert.equal(old.cfg.consume, 'change');
  assert.equal(old.cfg.fee('BUY', 50, 10), 0);
  const ag = buildSimulator({ ...opts, venue: 'agara' });
  assert.equal(ag.machine.venue, 'agara');
  assert.equal(ag.cfg.takerDelayMs, 120, "naming agara applies its observed hold");
  assert.equal(ag.cfg.takerDelayCrypto, true);
  assert.equal(ag.cfg.fee('BUY', 58, 5), 0, "the adapter's fee");
  const over = buildSimulator({ ...opts, venue: 'agara', config: { sim: { takerDelayMs: 0, feeCentsPerShare: 1 } } });
  assert.equal(over.cfg.takerDelayMs, 0, 'config sim wins over the adapter');
  assert.equal(over.cfg.fee('BUY', 58, 5), 0.05, 'an explicit flat fee wins over the adapter fee');
});

class Take implements Strategy {
  readonly name = 'take';
  done = false;
  price = 0;
  desired(st: State, now: number): Wanted[] {
    const c = [...st.cycles.values()][0];
    if (this.done || !c || !st.books.get(c.cond)?.known || now < c.refAt) return [];
    const ask = st.bestAsk(c.cond);
    if (!ask) return [];
    this.done = true;
    this.price = ask[0];
    return [{ cond: c.cond, token: c.up, side: 'BUY', price: ask[0], size: 2, tif: 'FAK', tag: 'take:t' }];
  }
}

test('a venue registered with only an adapter is simulated from its event log (newDecoder)', async () => {
  // the Agara adapter under another name: the runner must take everything from the registry, nothing from a name check
  registerVenue({ ...agaraAdapter, name: 'logvenue', caps: { ...agaraAdapter.caps, venue: 'logvenue' } });
  const dir = mkdtempSync(join(tmpdir(), 'logvenue-'));
  try {
    await generateSession({ out: join(dir, 'log'), cycles: 3, seed: 1, shadow: false });
    assert.ok([...updatesOf(join(dir, 'log'), false, undefined, agaraAdapter.newDecoder())].some((u) => u.u === 'book'), 'updatesOf takes a venue decoder');
    const take = new Take();
    const sim = await simulateVenue(join(dir, 'log'), { ...opts, venue: 'logvenue', strategyFactory: () => take });
    assert.equal(sim.machine.venue, 'logvenue');
    assert.equal(sim.fills.length, 1);
    assert.equal(sim.fills[0].price, take.price);
    assert.equal(sim.fills[0].fee, 0, "the venue's fee (adapter.sim.fee)");
    assert.notEqual(sim.fills[0].pnl, null, 'settled from the venue result frame');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
