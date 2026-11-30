// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Research gate options for stock studies: stocksOnly (mirror of cryptoOnly) and the symbol allow-list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TradingMachine, type RiskConfig } from '../../src/sm/machine.ts';
import type { State, Update } from '../../src/sm/state.ts';
import type { Strategy, Wanted } from '../../src/sm/strategy/types.ts';

class Script implements Strategy {
  readonly name = 'script';
  want: Wanted[] = [];
  desired(_st: State, _now: number, _u: Update): Wanted[] { return this.want; }
}
const cyc = (cond: string, sym: string): Update => ({ t: 0, u: 'cycle', cond, up: `${cond}U`, down: `${cond}D`, series: 's', sym, refAt: 0, obsAt: 1_000_000 });
const buy = (cond: string): Wanted => ({ cond, token: `${cond}U`, side: 'BUY', price: 40, size: 2, tif: 'FAK', tag: 'script:t' });

function why(risk: Partial<RiskConfig>, cond: string): string {
  const s = new Script(), m = new TradingMachine([s], { risk: { minNotionalUsd: 0.1, ...risk } });
  m.step(cyc('BTC', 'Crypto.BTC/USD')); m.step(cyc('BIDU', 'Equity.HK.9888/HKD')); m.step(cyc('ZAI', 'Equity.HK.2513/HKD'));
  m.step({ t: 1, u: 'conn', src: 'acct', up: true });
  s.want = [buy(cond)];
  const out = m.step({ t: 1000, u: 'timer' });
  return out.length ? 'sent' : [...m.blocked.keys()][0];
}

test('stocksOnly: buys only cycles without a Bybit symbol; cryptoOnly is the mirror image', () => {
  assert.equal(why({ stocksOnly: true }, 'BIDU'), 'sent');
  assert.equal(why({ stocksOnly: true }, 'BTC'), 'not_stock');
  assert.equal(why({ cryptoOnly: true }, 'BIDU'), 'not_crypto');
  assert.equal(why({}, 'BTC'), 'sent'); // default: off
  assert.equal(why({ stocksOnly: true }, 'NOPE'), 'not_stock'); // unknown cycle: no symbol, not a stock
});

test('symbols: a non-empty allow-list restricts buys to the listed Pyth symbols', () => {
  assert.equal(why({ symbols: ['Equity.HK.9888/HKD'] }, 'BIDU'), 'sent');
  assert.equal(why({ symbols: ['Equity.HK.9888/HKD'] }, 'ZAI'), 'not_listed');
  assert.equal(why({ symbols: [] }, 'ZAI'), 'sent');
});
