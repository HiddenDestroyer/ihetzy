// free signals: https://194-242-56-10.sslip.io/m/gh
// The Agara recorder: the Agara adapter's recording.start (src/venue-api/agara.ts). It opens Agara's markets, the Pyth
// relay, Bybit, optionally Binance and the stock perpetual feeds on the shared log -> machine -> executor loop of
// src/core/loop.ts. Re-exported by src/core/capture.ts (the capture CLI), which is where callers find it.
//
// It lives in its own module, not in capture.ts, on purpose: capture.ts is a CLI entry with a top-level await, and the
// venue registry imports this recorder (registry -> agara adapter -> recorder). With the recorder inside capture.ts the
// registry was part of an import cycle through an async module, so the capture CLI's own dynamic import of its machine
// (mid-printer -> venue-api/maker -> registry) waited for itself: `node src/core/capture.ts` never started (exit 13).
import type { Event, Machine } from '../core/events.ts';
import type { ExecCtx, Executor } from '../core/exec.ts';
import type { EventInput } from '../core/log.ts';
import { startRecorder } from '../core/loop.ts';
import { AgaraMarkets } from '../core/net/agara.ts';
import { loggedHttp } from '../core/net/http.ts';
import { LoggedSse } from '../core/net/sse.ts';
import { LoggedSocket, type WsCtor } from '../core/net/ws.ts';
import { STOCK_INSTRUMENTS, stockSockets } from '../stocks/feeds.ts';

const BYBIT_URL = 'wss://stream.bybit.com/v5/public/linear';
const BYBIT = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
// Binance best bid/ask (futures and spot), recorded by the capture service only (for studying whether it leads Bybit
// and the venue's book). No state machine reads it yet; the trader does not open these sockets.
const BINANCE_STREAMS = ['btcusdt', 'ethusdt', 'solusdt'].map((s) => `${s}@bookTicker`).join('/');
const BINANCE: [string, string][] = [['binance-fut', `wss://fstream.binance.com/stream?streams=${BINANCE_STREAMS}`], ['binance-spot', `wss://stream.binance.com:9443/stream?streams=${BINANCE_STREAMS}`]];

export interface CaptureOptions {
  log: { append(e: EventInput): Event };
  machine: Machine;
  base: string;
  cfg?: Record<string, unknown>; // goes into the boot event: never put secrets here
  WebSocket?: WsCtor;
  fetch?: typeof fetch;
  /** What happens to logged actions (default: nothing, they are only logged). Built after the boot event. */
  executor?: (ctx: ExecCtx) => Executor;
  /** Also open Binance best bid/ask: true = futures and spot (capture service), 'fut' = futures only (a trader led by it). */
  binance?: boolean | 'fut';
  /** Also log the stock perp feeds of src/stocks/feeds.ts (stk-binance, stk-bybit): the fast price for stock cycles. */
  stocks?: boolean;
  /** Called after every drain of the machine queue (the trader checks halts, latches and shutdown here). */
  afterDrain?: () => void;
  /** Optional phase of the one-second decision timer, in [0,1000) UTC milliseconds. */
  timerPhaseMs?: number;
  /** Persist accepted placement exposure before the executor can send (must throw on failure). */
  beforePlace?: () => void;
}

export interface Capture { stop(): Promise<void>; emit(e: EventInput): void; executor: Executor; nextReqId: () => number }

export function startCapture(o: CaptureOptions): Capture {
  // the shared log -> machine -> executor loop (boot event, executor, decision timer) is src/core/loop.ts; this function
  // only opens Agara's feeds on it
  return startRecorder(o, ({ emit, nextReqId, o: { base } }) => {
    const http = loggedHttp(emit, o.fetch, nextReqId);
    const pyth = new LoggedSse({ c: 'pyth', emit, fetch: o.fetch });
    const agara = new AgaraMarkets({
      base, emit, http, WebSocket: o.WebSocket,
      onSymbols: (syms) => pyth.setUrl(syms.length ? `${base}/api/v1/prices/stream?symbols=${encodeURIComponent(syms.join(','))}` : null),
    });
    const bybit: LoggedSocket = new LoggedSocket({
      c: 'bybit', url: BYBIT_URL, emit, WebSocket: o.WebSocket,
      ping: '{"op":"ping"}', pingMs: 20_000, silenceMs: 30_000, // Bybit drops a socket idle for ~30 s
      onOpen: () => bybit.send(JSON.stringify({ op: 'subscribe', args: BYBIT.map((s) => `orderbook.1.${s}`) })),
    });
    const probe = setInterval(() => void http('GET', `${base}/trade/v1/orderbook/1`, undefined, 5_000), 60_000); // latency probe
    const binance = !o.binance ? [] : BINANCE.filter(([c]) => o.binance === true || c === 'binance-fut').map(([c, url]) => new LoggedSocket({
      c, url, emit, WebSocket: o.WebSocket,
      ping: '{"method":"LIST_SUBSCRIPTIONS","id":1}', pingMs: 60_000, silenceMs: 30_000, // a valid request as keepalive; protocol pings are answered by the socket
    }));
    // Bybit for every stock; Binance only for the Asian names (the US-stock perps are not recorded from Binance)
    const asia = Object.keys(STOCK_INSTRUMENTS).filter((s) => !s.startsWith('Equity.US.'));
    const stocks = o.stocks ? [...stockSockets({ emit, WebSocket: o.WebSocket, venues: ['bybit'] }), ...stockSockets({ emit, WebSocket: o.WebSocket, venues: ['binance'], syms: asia })] : [];
    pyth.start();
    bybit.start();
    for (const b of binance) b.start();
    for (const x of stocks) x.start();
    void agara.start();
    return {
      stop() { // not async: the loop awaits pyth's promise once, exactly as the old startCapture did
        clearInterval(probe);
        agara.stop();
        bybit.stop();
        for (const b of binance) b.stop();
        for (const x of stocks) x.stop();
        return pyth.stop();
      },
    };
  });
}
