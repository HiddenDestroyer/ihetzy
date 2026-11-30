// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Records the venue's Pyth relay for stock symbols next to the fast stock feeds (src/stocks/feeds.ts) for N minutes,
// into an ordinary event log (src/core/log.ts) that replay and any log reader can inspect.
// Public endpoints only, nothing is sent but subscriptions and keepalives.
//   node src/stocks/probe.ts [--minutes 10] [--dir data/stocks-probe/run-<stamp>] [--syms Equity.US.NVDA/USD,...]
//                            [--venues binance,bybit,hl] [--base https://app.agara.xyz]
// Default symbols: every stock symbol the venue lists in src/stocks/feeds.ts STOCK_INSTRUMENTS plus the ones without
// a fast feed (relay only), so the relay is recorded for all of them.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventLog } from '../core/log.ts';
import { LoggedSse } from '../core/net/sse.ts';
import { STOCK_INSTRUMENTS, stockSockets, type StockVenue } from './feeds.ts';

export const RELAY_ONLY = ['Equity.HK.9888/HKD', 'Equity.JP.7974/JPY', 'Equity.TW.2317/TWD', 'Equity.TW.2454/TWD', 'Equity.US.GRAB/USD'];

export async function probe(o: { minutes: number; dir: string; syms: string[]; venues: StockVenue[]; base: string }): Promise<void> {
  const log = new EventLog(o.dir, { maxGb: 1 });
  const emit = (e: Parameters<EventLog['append']>[0]) => { log.append(e); };
  emit({ k: 'boot', v: 1, cfg: { probe: 'stocks', minutes: o.minutes, syms: o.syms, venues: o.venues, base: o.base, node: process.version } });
  const relay = new LoggedSse({ c: 'pyth', emit });
  relay.setUrl(`${o.base}/api/v1/prices/stream?symbols=${encodeURIComponent(o.syms.join(','))}`);
  const socks = stockSockets({ emit, syms: o.syms, venues: o.venues });
  relay.start();
  for (const s of socks) s.start();
  const timer = setInterval(() => emit({ k: 'timer' }), 1_000);
  await new Promise<void>((done) => {
    const end = setTimeout(done, o.minutes * 60_000);
    const stop = () => { clearTimeout(end); done(); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  clearInterval(timer);
  for (const s of socks) s.stop();
  await relay.stop();
  await log.close();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '');
  const syms = opt('--syms')?.split(',') ?? [...Object.keys(STOCK_INSTRUMENTS), ...RELAY_ONLY];
  const o = {
    minutes: Number(opt('--minutes') ?? 10),
    dir: opt('--dir') ?? `data/stocks-probe/run-${stamp}`,
    syms,
    venues: (opt('--venues')?.split(',') ?? ['binance', 'bybit', 'hl']) as StockVenue[],
    base: (opt('--base') ?? 'https://app.agara.xyz').replace(/\/+$/, ''),
  };
  console.log(`recording ${o.syms.length} relay symbols + ${o.venues.join(',')} for ${o.minutes} min into ${o.dir}`);
  await probe(o);
  console.log('done');
}
