// free signals: https://194-242-56-10.sslip.io/m/gh
// The live executor: our own orders through the authenticated REST API, our own account stream, nothing else.
//
// Rules (background in docs/LESSONS.md, "Order identity and reconciliation", and docs/AGARA.md):
//   - every request goes through `authedHttp`: an ALLOWLIST of six endpoints (place one signed order, cancel or read
//     one order by its venue id, look one order up by hash, list open orders / positions of given tokens). Anything
//     else, including every account-wide endpoint (cancel-all, batch placement, cancel by hash), is refused before
//     anything is logged or sent. The Authorization header is never logged; the logged body is the redacted one
//     (the order signature replaced), the real body is only sent;
//   - the order hash is computed and logged (inside the placement body) before the request leaves;
//   - one placement in flight at a time; a timeout, status 0, 202 UNKNOWN or 5xx is resolved by looking the hash
//     up (backing off), never by sending again; still unknown after ~30 s -> a "ctl unresolved" event (machine halts);
//     the ONE exception: an HTTP/2 stream refused before the server processed it (H2Refused; such a refusal once halted
//     the trader on an order that never existed) is sent again once, the same signed body, through fetch (HTTP/1.1),
//     inside the same logged request. If the first one did reach the venue after all, the second is a duplicate hash,
//     which is "unknown" and resolved by lookup as before;
//   - cancels go only to venue ids this process learned for orders it placed itself (from the placement reply, a
//     lookup, or an account event carrying one of our hashes);
//   - the kill file is checked synchronously right before every placement is sent.
import { appendFileSync, existsSync, fsyncSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { OrderSigner, orderRequestBody } from '../../exchange/signing.ts';
import { H2Client, H2Refused } from './h2.ts';
import type { EngineDomain } from '../../exchange/signing.ts';
import type { Hex } from '../../exchange/units.ts';
import type { Action, Event, Tif } from '../events.ts';
import { refuse, type ExecCtx, type Executor } from '../exec.ts';
import { classifyCancel, classifyLookup, classifyPlace } from '../../sm/acct.ts';
import { decodeFrame, parseJsonLossless } from '../../exchange/frames.ts';
import { Decoder, srcOf } from '../../sm/state.ts';
import { AccountStream } from './account.ts';
import { redactJson } from './redact.ts';
import type { Emit, WsCtor } from './ws.ts';

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;

/** The only requests the trader may make. Everything account-wide is absent on purpose. */
export function allowedEndpoint(m: string, path: string): boolean {
  if (path.includes('?') || path.includes('#') || path.includes('..') || path.includes('//')) return false;
  if (m === 'POST' && path === '/order/v1/orders/signed') return true;
  if (m === 'POST' && (path === '/trade/v1/portfolio/open-orders/list' || path === '/trade/v1/portfolio/positions/list')) return true;
  const byHash = /^\/order\/v1\/orders\/by-hash\/([^/]+)$/.exec(path);
  if (byHash) return m === 'GET' && HASH.test(byHash[1]);
  const byId = /^\/order\/v1\/orders\/([^/]+)$/.exec(path);
  if (byId) return (m === 'GET' || m === 'DELETE') && UUID.test(byId[1]);
  return false;
}

export class EndpointRefused extends Error {}

export type AuthedHttp = (m: string, path: string, body?: unknown, cid?: string) => Promise<{ s: number; d: string }>;

/** Logged, authenticated, allowlisted HTTP. `req` (redacted body, never headers) before the request, `res` after. */
export function authedHttp(o: { emit: Emit; base: string; pat: string; nextId: () => number; fetch?: typeof fetch; timeoutMs?: number; h2?: Pick<H2Client, 'ready' | 'request'> | null; retryOk?: (cid?: string) => boolean }): AuthedHttp {
  const base = o.base.replace(/\/+$/, '');
  const fetchFn = o.fetch ?? globalThis.fetch;
  return async (m, path, body, cid) => {
    if (!allowedEndpoint(m, path)) throw new EndpointRefused(`endpoint not allowed: ${m} ${path}`);
    const u = base + path;
    const raw = body === undefined ? undefined : JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    const rid = o.nextId();
    o.emit({ k: 'req', id: rid, m, u, d: raw === undefined ? undefined : redactJson(raw), cid });
    const t0 = performance.now();
    let s = 0, d: string;
    try {
      const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${o.pat}` };
      if (raw !== undefined) headers['Content-Type'] = 'application/json';
      // redirect "error": a redirect must never carry our body or Authorization to a path the allowlist did not check
      // the order placement rides the warm HTTP/2 session when there is one (a 3xx there is returned as it is: nothing follows it)
      const viaFetch = async (): Promise<{ status: number; text: string }> => {
        const r = await fetchFn(u, { method: m, body: raw, headers, redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs ?? 5_000) });
        return { text: await r.text(), status: r.status };
      };
      let r: { status: number; text: string };
      if (o.h2?.ready() && m === 'POST' && path === '/order/v1/orders/signed') {
        try { r = await o.h2.request(m, path, headers, raw, o.timeoutMs ?? 5_000); } catch (err) {
          // refused unprocessed: the same request once more, through fetch (kill, halt, shutdown or a cancel of this order still stop it)
          if (!(err instanceof H2Refused) || (o.retryOk && !o.retryOk(cid))) throw err;
          console.error(`order request ${rid}${cid ? ` (${cid})` : ''}: HTTP/2 stream refused before processing, sent again through fetch`);
          r = await viaFetch();
        }
      } else r = await viaFetch();
      d = r.text; s = r.status;
    } catch (err) {
      d = String((err as Error)?.message ?? err);
    }
    o.emit({ k: 'res', id: rid, s, d, ms: Math.round((performance.now() - t0) * 10) / 10 });
    return { s, d };
  };
}

export interface LiveCredentials { pat: string; privateKey: Hex; depositWallet: Hex; domain: EngineDomain }

interface EdgeOrder {
  cid: string; token: string; size: number; tif: string; hash: string | null; oid: string | null;
  state: 'signing' | 'sending' | 'unknown' | 'open' | 'done';
  filled: number; cancelWanted: boolean; cancelling: boolean; fills: Set<string>;
}

export interface LiveOptions {
  ctx: ExecCtx;
  base: string; // venue trade API base (env.venue.baseUrl)
  creds: LiveCredentials;
  killFile: string | null;
  blockedTokens: Set<string>; // the market maker's tokens: refused here too
  maxInFlight?: number; // placements signing / sending / unresolved at once (default 1); never two on the same token
  fetch?: typeof fetch;
  WebSocket?: WsCtor;
  timeoutMs?: number;
  lookupDelaysMs?: number[];
  resyncEveryMs?: number;
  signer?: { signEntry: OrderSigner['signEntry'] }; // tests
  setTimeout?: typeof setTimeout;
  onSecret?: (s: string) => void; // each order signature, so the log scrubber can remove it wherever it shows up
  journal?: string | null; // append-only file, fsync'd BEFORE every placement / cancel leaves (the gzip log is buffered)
}

type PreCand = { token: string; side: 'BUY' | 'SELL'; price: number; size: number; tif: string };
const preKey = (c: PreCand): string => `${c.token}|${c.side}|${c.price}|${Math.round(c.size * 100)}|${c.tif}`;
const PRESIGN_MAX = 64, PRESIGN_REFRESH_MS = 20 * 60_000, PRESIGN_MAX_AGE_MS = 40 * 60_000;

export class LiveExecutor implements Executor {
  readonly kind = 'live';
  readonly orders = new Map<string, EdgeOrder>(); // by cid: only orders this process placed
  private byHash = new Map<string, EdgeOrder>();
  private byOid = new Map<string, EdgeOrder>();
  private http: AuthedHttp;
  private signer: { signEntry: OrderSigner['signEntry'] };
  private acct: AccountStream;
  private dec = new Decoder(); // cycles we follow (for the resync scope); fed responses only
  private cycles = new Map<string, { up: string; down: string; obsAt: number }>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private o: LiveOptions;
  private emit: Emit;
  private delays: number[];
  private later: typeof setTimeout;
  private stopped = false;
  private inhibited: string | null = null; // sticky: kill, halt or shutdown seen; no placement leaves after this
  private resyncing = false;
  private resyncAgain = false;
  private resyncSoon: ReturnType<typeof setTimeout> | null = null;

  constructor(o: LiveOptions) {
    this.o = o;
    this.emit = o.ctx.emit;
    this.h2 = o.fetch || !o.base.startsWith('https://') ? null : new H2Client(o.base); // tests inject fetch: no real session there
    this.http = authedHttp({ emit: o.ctx.emit, base: o.base, pat: o.creds.pat, nextId: o.ctx.nextReqId, fetch: o.fetch, timeoutMs: o.timeoutMs, h2: this.h2, retryOk: (cid) => { // only an order of ours that is still being sent and that nothing has stopped or cancelled meanwhile
        const ord = cid ? this.orders.get(cid) : undefined;
        return !!ord && ord.state === 'sending' && this.blockedNow(ord) === null;
      } });
    this.signer = o.signer ?? new OrderSigner({ privateKey: o.creds.privateKey, depositWallet: o.creds.depositWallet, domain: o.creds.domain });
    this.acct = new AccountStream({ base: o.base, pat: o.creds.pat, emit: o.ctx.emit, WebSocket: o.WebSocket, onSubscribed: () => void this.resync() });
    this.delays = o.lookupDelaysMs ?? [250, 500, 1000, 2000, 4000, 8000, 16000];
    this.later = o.setTimeout ?? setTimeout;
  }

  start(): void {
    this.acct.start();
    const t = setInterval(() => void this.resync(), this.o.resyncEveryMs ?? 30_000);
    t.unref?.();
    this.timers.push(t);
  }

  /** No placement leaves this executor from now on (checked again right before each POST). */
  inhibit(why: string): void { this.inhibited ??= why; }

  async stop(): Promise<void> {
    this.stopped = true;
    this.inhibit('stopped');
    for (const t of this.timers) clearInterval(t);
    if (this.resyncSoon) clearTimeout(this.resyncSoon);
    this.acct.stop();
    this.h2?.stop();
  }

  idle(): boolean { for (const o of this.orders.values()) if (o.state !== 'done') return false; return true; }

  private killed(): boolean { return !!this.o.killFile && existsSync(this.o.killFile); }
  private blockedNow(o: EdgeOrder): string | null { return this.stopped ? 'stopped' : this.inhibited ? `inhibited:${this.inhibited}` : this.killed() ? 'kill_switch' : o.cancelWanted ? 'cancelled_before_send' : null; }
  private h2: H2Client | null = null;
  // Orders signed ahead of time (see Executor.presign): key -> signed entry and when it was signed.
  private pre = new Map<string, { entry: Awaited<ReturnType<OrderSigner['signEntry']>>; at: number }>();
  private preWant = new Map<string, PreCand>();
  private preBusy = false;
  readonly preHits = [0, 0]; // [sent with a ready signature, signed at send time]

  private sign(a: PreCand & { postOnly?: boolean }): ReturnType<OrderSigner['signEntry']> {
    return this.signer.signEntry({
      tokenId: a.token, side: a.side, priceMicro: BigInt(a.price) * 10_000n, sharesMicro: BigInt(Math.round(a.size * 100)) * 10_000n,
      timeInForce: a.tif as Tif, postOnly: !!a.postOnly, expirationUnixSeconds: null, route: 'order_v1', nowSeconds: Math.floor(Date.now() / 1000), gtdRule: 'now',
    });
  }

  presign(cands: PreCand[]): void {
    if (this.stopped || this.inhibited) return;
    // duplicates merged BEFORE the cut: several strategies name the same order, and a cut of the raw list would drop
    // distinct orders of the last strategy while keeping copies of the first one's
    const uniq = new Map(cands.filter((c) => (c.tif === 'FAK' || c.tif === 'FOK') && !this.o.blockedTokens.has(c.token)).map((c) => [preKey(c), c] as [string, PreCand]));
    this.preWant = new Map([...uniq].slice(0, PRESIGN_MAX));
    for (const k of this.pre.keys()) if (!this.preWant.has(k)) this.pre.delete(k);
    this.pump();
  }

  /** Sign one missing or ageing candidate per turn of the event loop, so incoming messages are never held up for long. */
  private pump(): void {
    if (this.preBusy || this.stopped || this.inhibited) return;
    const now = Date.now();
    let next: [string, PreCand] | undefined;
    for (const e of this.preWant) { const h = this.pre.get(e[0]); if (!h || now - h.at > PRESIGN_REFRESH_MS) { next = e; break; } }
    if (!next) return;
    this.preBusy = true;
    const [k, c] = next;
    setImmediate(() => {
      void this.sign(c).then((entry) => { if (this.preWant.has(k) && !this.stopped) this.pre.set(k, { entry, at: Date.now() }); }, () => { this.preWant.delete(k); })
        .finally(() => { this.preBusy = false; this.pump(); });
    });
  }

  private journalFd: number | null = null;
  /**
   * Journal line before a request leaves. `sync` forces it to disk first (about 4 ms on the server's disk): needed for an
   * order that can rest, where a crash must not lose the hash. A fill-and-kill order never rests and its fill shows up
   * in the positions read after a restart, so it is appended at once and synced right after the request has left
   * (measured: a sync before sending made a fill-and-kill order lose noticeably more races against a resting quote's cancel).
   */
  private record(what: Record<string, unknown>, sync = true): void {
    const path = this.o.journal;
    if (!path) return;
    if (this.journalFd === null) { mkdirSync(dirname(path), { recursive: true }); this.journalFd = openSync(path, 'a'); }
    const fd = this.journalFd;
    appendFileSync(fd, JSON.stringify({ at: new Date().toISOString(), ...what }) + '\n');
    if (sync) fsyncSync(fd); else setImmediate(() => { try { fsyncSync(fd); } catch { /* the line is written; only the sync is late */ } });
  }

  observe(e: Event): void {
    if (e.k === 'res') {
      for (const u of this.dec.decode(e)) {
        if (u.u !== 'cycle' || this.cycles.has(u.cond)) continue;
        this.cycles.set(u.cond, { up: u.up, down: u.down, obsAt: u.obsAt });
        if (!this.resyncSoon && !this.stopped) { this.resyncSoon = setTimeout(() => { this.resyncSoon = null; void this.resync(); }, 1000); this.resyncSoon.unref?.(); } // a new cycle: read its orders and positions
      }
    } else if (e.k === 'req') this.dec.decode(e);
    else if (e.k === 'in' && e.c === 'ctl') { try { if (JSON.parse(e.d)?.op === 'kill') this.inhibit('kill'); } catch { /* not ours */ } }
    else if (e.k === 'in' && e.c === 'agara-acct' && srcOf(e.c) === 'acct') this.onAccount(e.d);
  }

  /** Account events for OUR orders (by hash, else venue id). Reactions are deferred: observe never emits. */
  private onAccount(d: string): void {
    let f;
    try { f = decodeFrame(parseJsonLossless(d)); } catch { return; }
    if (f.type !== 'fill' && f.type !== 'order_accepted' && f.type !== 'order_cancelled' && f.type !== 'order_rejected') return;
    const o = (f.orderHash ? this.byHash.get(f.orderHash.toLowerCase()) : undefined) ?? this.byOid.get(f.orderId);
    if (!o) return; // not ours (the market maker's): never touched
    if (!o.oid && f.orderId) this.learnOid(o, f.orderId);
    if (f.type === 'fill') {
      if (o.fills.has(f.fillId)) return; // a replayed event (reconnect) is counted once, as the state does
      o.fills.add(f.fillId);
      o.filled += f.size / f.sizeScale;
      if (o.filled >= o.size - 1e-9) this.finish(o);
    }
    else if (f.type === 'order_accepted') { if (o.state !== 'done') o.state = 'open'; }
    else this.finish(o);
    if (o.cancelWanted && o.state === 'open' && !o.cancelling) setImmediate(() => this.cancelSafe(o));
  }

  private learnOid(o: EdgeOrder, oid: string): void { o.oid = oid; this.byOid.set(oid, o); }
  private finish(o: EdgeOrder): void { o.state = 'done'; o.cancelWanted = false; }

  execute(a: Action): void {
    if (this.stopped) { if (a.type === 'place') refuse(this.emit, a.cid, 'stopped'); return; }
    if (a.type === 'cancel') {
      const o = this.orders.get(a.cid);
      if (!o) { refuse(this.emit, a.cid, 'cancel_not_ours'); return; }
      if (o.state === 'done') return;
      o.cancelWanted = true; // also stops a placement still being signed from ever being sent
      if (o.state === 'open' && !o.cancelling) this.cancelSafe(o);
      return; // still placing / unknown: cancelled as soon as the venue id is known
    }
    // second line of defence (the machine's gate checks all of this first)
    let why: string | null = null;
    let flying = 0;
    for (const o of this.orders.values()) if (o.state === 'signing' || o.state === 'sending' || o.state === 'unknown') { flying++; if (o.token === a.token) why = 'in_flight'; }
    if (flying >= (this.o.maxInFlight ?? 1)) why = 'in_flight';
    if (this.inhibited) why = `inhibited:${this.inhibited}`;
    else if (this.killed()) why = 'kill_switch';
    else if (this.o.blockedTokens.has(a.token)) why = 'maker_market';
    else if (!Number.isInteger(a.price) || a.price < 1 || a.price > 99) why = 'bad_price';
    else if (!(a.size > 0) || Math.abs(a.size * 100 - Math.round(a.size * 100)) > 1e-6) why = 'bad_size';
    else if (a.tif === 'GTD' || a.expiresAt !== undefined) why = 'tif';
    else if (this.orders.has(a.cid)) why = 'duplicate_cid';
    if (why) { refuse(this.emit, a.cid, why); return; }
    const o: EdgeOrder = { cid: a.cid, token: a.token, size: a.size, tif: a.tif, hash: null, oid: null, state: 'signing', filled: 0, cancelWanted: false, cancelling: false, fills: new Set() };
    this.orders.set(a.cid, o);
    void this.place(a, o).catch((err) => {
      // signing failed, or the request was refused before anything was logged or sent: nothing can be resting
      if (o.state === 'signing' || err instanceof EndpointRefused) { this.finish(o); refuse(this.emit, a.cid, `edge_error:${String((err as Error)?.message ?? err).slice(0, 80)}`); }
      else if (o.state === 'sending') { o.state = 'unknown'; void this.resolve(o); }
    });
  }

  private async place(a: Extract<Action, { type: 'place' }>, o: EdgeOrder): Promise<void> {
    const t0 = performance.now();
    const k = preKey(a), hit = a.postOnly ? undefined : this.pre.get(k);
    if (hit) this.pre.delete(k); // one signature, one order: the next one is signed again in the background
    const fresh = !!hit && Date.now() - hit.at < PRESIGN_MAX_AGE_MS; // the venue accepts a signing time up to 65 minutes old
    const entry = fresh ? hit!.entry : await this.sign(a);
    this.preHits[fresh ? 0 : 1]++;
    this.pump();
    const t1 = performance.now();
    o.hash = entry.signed.orderHash.toLowerCase();
    this.byHash.set(o.hash, o);
    this.o.onSecret?.(entry.signed.signature);
    const why = this.blockedNow(o); // checked again right before sending: kill, halt, shutdown or a cancel may have come meanwhile
    if (why) { this.finish(o); refuse(this.emit, a.cid, why); return; }
    this.record({ op: 'place', cid: a.cid, hash: o.hash, token: a.token, side: a.side, price: a.price, size: a.size, tif: a.tif }, !(a.tif === 'FAK' || a.tif === 'FOK'));
    o.state = 'sending';
    const t2 = performance.now();
    const sent = this.http('POST', '/order/v1/orders/signed', orderRequestBody(entry), a.cid);
    if (process.env.TRADER_TIMING === '1') console.log(`timing ${a.cid} sign ${(t1 - t0).toFixed(2)} journal+checks ${(t2 - t1).toFixed(2)} request-built ${(performance.now() - t2).toFixed(2)} ms presigned ${fresh} (${this.preHits[0]}/${this.preHits[0] + this.preHits[1]}) h2 ${this.h2?.ready() ? `rtt ${this.h2.rttMs.toFixed(1)}` : 'off'}`);
    const r = await sent; // logged (hash inside, signature redacted) before it leaves
    const c = classifyPlace(r.s, r.d);
    if (c.kind === 'ack') { this.learnOid(o, c.oid); if (c.terminal) this.finish(o); else if (o.state === 'sending') o.state = 'open'; }
    else if (c.kind === 'rejected') this.finish(o);
    else if (o.state === 'sending') { o.state = 'unknown'; void this.resolve(o); }
    if (o.cancelWanted && o.state === 'open' && !o.cancelling) this.cancelSafe(o);
    if (o.state === 'open' && (o.tif === 'FAK' || o.tif === 'FOK')) this.later(() => void this.settle(o), 3_000); // its end should be on the stream by now
  }

  /** Read one of our orders by venue id; a terminal status finishes it (the read is logged, so the machine sees it too). */
  private async settle(o: EdgeOrder): Promise<void> {
    if (o.state !== 'open' || !o.oid || o.cancelling) return;
    const r = await this.http('GET', `/order/v1/orders/${o.oid}`, undefined, o.cid);
    const c = classifyLookup(r.s, r.d);
    if (c && (c.kind === 'rejected' || (c.kind === 'ack' && c.terminal))) this.finish(o);
  }

  /** Look an uncertain placement up by its hash until the venue says what happened. Never resends. */
  private async resolve(o: EdgeOrder): Promise<void> {
    for (const ms of this.delays) {
      await new Promise((r) => this.later(r, ms));
      if (o.state !== 'unknown') return; // the account stream resolved it meanwhile
      const r = await this.http('GET', `/order/v1/orders/by-hash/${o.hash}`, undefined, o.cid);
      const c = classifyLookup(r.s, r.d);
      if (!c || c.kind === 'unknown') continue;
      if (c.kind === 'rejected') { this.finish(o); return; }
      this.learnOid(o, c.oid);
      if (c.terminal) this.finish(o); else o.state = 'open';
      if (o.cancelWanted && o.state === 'open' && !o.cancelling) this.cancelSafe(o);
      return;
    }
    if (o.state === 'unknown') this.emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'unresolved', cid: o.cid }) });
  }

  /** cancel() with every failure surfaced: placements stop and the machine halts on "cancel_unresolved". */
  private cancelSafe(o: EdgeOrder): void {
    this.cancel(o).catch((err) => {
      this.inhibit('cancel_failed');
      this.emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'cancel_unresolved', cid: o.cid, why: String((err as Error)?.message ?? err).slice(0, 80) }) });
    });
  }

  /** Cancel one of our orders by its venue id; settle ambiguous replies by reading the order. */
  private async cancel(o: EdgeOrder): Promise<void> {
    if (!o.oid || o.cancelling || o.state === 'done') return;
    o.cancelling = true;
    try {
      const done = () => o.state === 'done'; // the account stream can finish it while we wait
      for (let attempt = 0; attempt < 6 && !done(); attempt++) {
        try { this.record({ op: 'cancel', cid: o.cid, oid: o.oid }); } catch { /* a cancel only reduces risk: it goes out even if the journal cannot be written */ }
        const r = await this.http('DELETE', `/order/v1/orders/${o.oid}`, undefined, o.cid);
        const c = classifyCancel(r.s, r.d);
        if (c === 'cancelled') { this.finish(o); return; }
        if (c === 'unknown' && attempt < 2) { await new Promise((res) => this.later(res, 250)); continue; } // the same cancel again
        const read = await this.http('GET', `/order/v1/orders/${o.oid}`, undefined, o.cid);
        const lk = classifyLookup(read.s, read.d);
        if (lk && (lk.kind === 'rejected' || (lk.kind === 'ack' && lk.terminal))) { this.finish(o); return; }
        await new Promise((res) => this.later(res, 1000));
      }
      if (!done()) this.emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'cancel_unresolved', cid: o.cid }) });
    } finally {
      o.cancelling = false;
    }
  }

  /** Re-read our open orders and positions, scoped to the tokens / conditions of the cycles we follow. */
  async resync(): Promise<void> {
    if (this.stopped) return;
    if (this.resyncing) { this.resyncAgain = true; return; } // one at a time: snapshots never overlap
    this.resyncing = true;
    try { await this.resyncOnce(); } finally { this.resyncing = false; }
    if (this.resyncAgain) { this.resyncAgain = false; await this.resync(); }
  }

  private async resyncOnce(): Promise<void> {
    const now = Date.now();
    const live = [...this.cycles.entries()].filter(([, c]) => c.obsAt + 120_000 > now).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    if (!live.length) return; // asking with an empty filter would list the whole account (the maker's orders)
    const tokens = live.flatMap(([, c]) => [c.up, c.down]);
    await this.http('POST', '/trade/v1/portfolio/open-orders/list', { token_ids: tokens, exchanges: ['AGARA'], limit: 500 });
    await this.http('POST', '/trade/v1/portfolio/positions/list', { condition_ids: live.map(([cond]) => cond), exchanges: ['AGARA'] });
  }

  /** Every order we placed is finished, and the venue lists none of them as open. */
  async confirmFlat(): Promise<boolean> {
    for (const o of this.orders.values()) if (o.state === 'open' && !o.cancelling) await this.settle(o);
    if (!this.idle()) return false;
    const tokens = [...new Set([...this.orders.values()].map((o) => o.token))].sort();
    if (!tokens.length) return true;
    const r = await this.http('POST', '/trade/v1/portfolio/open-orders/list', { token_ids: tokens, exchanges: ['AGARA'], limit: 500 });
    if (r.s !== 200) return false;
    let d: any;
    try { d = JSON.parse(r.d); } catch { return false; }
    // a complete, available snapshot only: anything less proves nothing
    if (!Array.isArray(d?.orders) || d.pagination?.next_cursor !== null || (d.unavailable_exchanges !== undefined && (!Array.isArray(d.unavailable_exchanges) || d.unavailable_exchanges.includes('AGARA')))) return false;
    return !d.orders.some((x: any) => (typeof x?.order_hash === 'string' && this.byHash.has(x.order_hash.toLowerCase())) || this.byOid.has(String(x?.internal_id)));
  }
}
