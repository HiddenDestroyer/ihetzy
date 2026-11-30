// free signals: https://194-242-56-10.sslip.io/m/gh
// TradingMachine takes its decoder, State defaults and risk defaults from the venue adapter registry. The default
// machine and an explicit venue 'agara' machine are the same; a config state / risk key wins over the venue default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Action, Event } from '../../src/core/events.ts';
import { buildMachine } from '../../src/core/machines/trader.ts';
import { DEFAULT_RISK, DEFAULT_VENUE, TradingMachine } from '../../src/sm/machine.ts';
import { DEFAULT_STATE, SLOT, type State } from '../../src/sm/state.ts';
import { PlaceCancel } from '../../src/sm/strategy/place-cancel.ts';
import type { Strategy, Wanted } from '../../src/sm/strategy/types.ts';
import { agaraAdapter } from '../../src/venue-api/agara.ts';

const run = (m: TradingMachine, events: Event[]): Action[] => events.flatMap((e) => m.update(e));

test('machine venue defaults sit under the config: a config state / risk key still wins', () => {
  const m = new TradingMachine([], { venue: 'agara', state: { priceTick: 0.1 }, risk: { haltOnFee: false } });
  assert.equal(m.venue, 'agara');
  assert.notEqual(DEFAULT_STATE.priceTick, 0.1);
  assert.equal(m.st.cfg.priceTick, 0.1);
  assert.equal(DEFAULT_RISK.haltOnFee, true);
  assert.equal(m.risk.haltOnFee, false);
  assert.throws(() => new TradingMachine([], { venue: 'nope' }), /unknown venue/);
});

test('default machine resolves to exactly the old Agara configuration', () => {
  const m = new TradingMachine([]);
  assert.equal(m.venue, DEFAULT_VENUE);
  assert.deepEqual(m.st.cfg, DEFAULT_STATE);
  assert.deepEqual(m.risk, DEFAULT_RISK);
  assert.equal(SLOT.venue, 'agara');
});

// An Agara fixture log: the adapter's verbatim sample, plus the account stream coming up and timers, so place-cancel acts.
function agaraFixture(): Event[] {
  const s = agaraAdapter.conformance.sampleEvents;
  const t0 = s[0].t;
  let n = 1000;
  const extra = (dt: number, e: Record<string, unknown>): Event => ({ n: ++n, t: t0 + dt, ...e }) as Event;
  const acctUp = [
    extra(55, { k: 'open', c: 'agara-acct', url: 'wss://app.agara.xyz/trade/v1/account-stream' }),
    extra(56, { k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'subscribed', channel: 'account_events' }) }),
  ];
  const timers = [1000, 2000, 3000, 4000].map((dt) => extra(dt, { k: 'timer' }));
  return [...s.filter((e) => e.t - t0 < 60), ...acctUp, ...s.filter((e) => e.t - t0 >= 60 && e.t - t0 < 1000), ...timers, ...s.filter((e) => e.t - t0 >= 1000)];
}

test('default machine equals an explicit venue agara machine on a fixture log (same actions)', () => {
  const fixture = agaraFixture();
  const a = new TradingMachine([new PlaceCancel({ minSecondsLeft: 0 })], { cidPrefix: 'x' });
  const b = new TradingMachine([new PlaceCancel({ minSecondsLeft: 0 })], { cidPrefix: 'x', venue: 'agara' });
  const actsA = run(a, fixture), actsB = run(b, fixture);
  assert.ok(actsA.some((x) => x.type === 'place'), 'the fixture makes the strategy place an order');
  assert.deepEqual(actsB, actsA);
  assert.deepEqual(b.st.cfg, a.st.cfg);
  assert.deepEqual(b.risk, a.risk);
  assert.deepEqual([...b.blocked], [...a.blocked]);
  // and through the trader's boot path: no trader.venue (every old log) = trader.venue 'agara'
  const boot = (venue?: string) => ({ trader: { ...(venue ? { venue } : {}), strategy: { name: 'place-cancel', cfg: { minSecondsLeft: 0 } }, cidPrefix: 'y.' } });
  const ma = buildMachine(boot()), mb = buildMachine(boot('agara'));
  assert.equal(ma.venue, 'agara');
  assert.deepEqual(run(mb, fixture), run(ma, fixture));
  assert.throws(() => buildMachine(boot('nope')), /unknown venue/, 'the replay reads trader.venue from the boot event');
});

test('the gate reads the size step and price range from StateConfig (venue rules, not constants)', () => {
  class Once implements Strategy {
    readonly name = 'once';
    w: Wanted[];
    constructor(w: Wanted[]) { this.w = w; }
    desired(_st: State): Wanted[] { const w = this.w; this.w = []; return w; }
  }
  const want = (price: number, size: number): Wanted => ({ cond: 'C', token: 'U', side: 'BUY', price, size, tif: 'FAK', tag: 'once:t' });
  const gate = (state: Partial<typeof DEFAULT_STATE>, price: number, size: number) => {
    const m = new TradingMachine([new Once([want(price, size)])], { state });
    m.st.apply({ t: 0, u: 'conn', src: SLOT.account, up: true });
    m.step({ t: 10_000, u: 'timer' });
    return [...m.blocked.keys()];
  };
  assert.deepEqual(gate({}, 50, 1.25), []);
  assert.deepEqual(gate({}, 50, 1.255), ['bad_order'], 'Agara default: 0.01-share step');
  assert.deepEqual(gate({ sizeStep: 1 }, 50, 1.25), ['bad_order'], 'a whole-share venue');
  assert.deepEqual(gate({}, 99, 1), []);
  assert.deepEqual(gate({ maxPrice: 95 }, 96, 1), ['bad_order'], 'a venue price ceiling');
  assert.deepEqual(gate({ minPrice: 5 }, 4, 1), ['bad_order'], 'a venue price floor');
});
