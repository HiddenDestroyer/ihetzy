// A venue-neutral paper wire format and its decoder. A paper executor that does not speak its venue's own frame
// shapes can log its traffic in this format; TradingMachine decodes it in front of the venue's own decoder
// (composeDecoder), so such a paper session replays exactly from its log. composeDecoder also routes `ctl` events
// (edge refusals) for decoders that ignore them, which is why TradingMachine and the dashboard always use it.
//
// Connection PAPER_CONN ('paper-venue'). Agara's paper executor (src/core/paper.ts, connection 'paper-acct', Agara frame
// shapes) does not use this format.
//   {k:'open'|'close', c:'paper-venue'}                     the paper account stream came up / went down
//   {k:'out', c:'paper-venue', d:{v:1, op:'place'|'cancel', cid, ...}}   what we "sent" (logged before it is processed)
//   {k:'in',  c:'paper-venue', d:{v:1, kind, ...}}          what the paper venue "replied":
//      connected                                           -> {u:'conn', src:'acct', up:true}
//      ack       cid oid status terminal                   -> {u:'ack'}
//      accepted  cid oid remaining                         -> {u:'accepted'}
//      fill      cid oid fillId token side price size fee liq -> {u:'fill'}   (price in the token's own space, cents)
//      cancelled cid oid reason remaining                  -> {u:'cancelled'}
//      rejected  cid reason                                -> {u:'rejected'}
//      resync    what:'orders'    scope:[token] rows:[{oid, token, remaining}]  -> {u:'resync'} (reqT = frame time)
//      resync    what:'positions' scope:[cond]  rows:[{token, shares}]
// Pure: time only from e.t.
import type { Event } from './events.ts';
import { SLOT, type Update } from '../sm/state.ts';
import type { VenueDecoder } from '../venue-api/types.ts';

export const PAPER_CONN = 'paper-venue';
export const PAPER_FRAME_VERSION = 1;

const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Decodes paper account traffic in this format (connection PAPER_CONN only; everything else gives nothing). */
export class PaperDecoder implements VenueDecoder {
  decode(e: Event): Update[] {
    const t = e.t;
    if (e.k === 'open' || e.k === 'close') return e.c === PAPER_CONN ? [{ t, u: 'conn', src: SLOT.account, up: false }] : [];
    if (e.k !== 'in' || e.c !== PAPER_CONN) return [];
    let m: any;
    try { m = JSON.parse(e.d); } catch { return [{ t, u: 'gap', src: SLOT.account }]; }
    if (!m || m.v !== PAPER_FRAME_VERSION) return [];
    switch (m.kind) {
      case 'connected': return [{ t, u: 'conn', src: SLOT.account, up: true }];
      case 'ack': return str(m.cid) && str(m.oid) ? [{ t, u: 'ack', cid: m.cid, oid: m.oid, status: String(m.status ?? ''), terminal: m.terminal === true }] : [];
      case 'accepted': return str(m.cid) && fin(m.remaining) ? [{ t, u: 'accepted', cid: m.cid, oid: str(m.oid) ? m.oid : undefined, remaining: m.remaining }] : [];
      case 'fill':
        if (!str(m.cid) || !str(m.token) || (m.side !== 'BUY' && m.side !== 'SELL') || !fin(m.price) || !fin(m.size) || !fin(m.fee)) return [];
        return [{ t, u: 'fill', cid: m.cid, oid: str(m.oid) ? m.oid : undefined, fillId: str(m.fillId) ? m.fillId : undefined, token: m.token, side: m.side, price: m.price, size: m.size, fee: m.fee, ...(m.liq === 'maker' || m.liq === 'taker' ? { liq: m.liq } : {}) }];
      case 'cancelled': return str(m.cid) ? [{ t, u: 'cancelled', cid: m.cid, oid: str(m.oid) ? m.oid : undefined, reason: String(m.reason ?? ''), ...(fin(m.remaining) ? { remaining: m.remaining } : {}) }] : [];
      case 'rejected': return str(m.cid) ? [{ t, u: 'rejected', cid: m.cid, reason: String(m.reason ?? 'rejected') }] : [];
      case 'resync': {
        if (!Array.isArray(m.scope) || !m.scope.every(str) || !Array.isArray(m.rows)) return [];
        if (m.what === 'orders') {
          const rows = m.rows.filter((r: any) => str(r?.oid) && str(r?.token) && fin(r?.remaining)).map((r: any) => ({ oid: r.oid, hash: null, token: r.token, remaining: r.remaining }));
          return rows.length === m.rows.length ? [{ t, u: 'resync', what: 'orders', reqT: t, scope: m.scope, rows }] : [];
        }
        if (m.what === 'positions') {
          const rows = m.rows.filter((r: any) => str(r?.token) && fin(r?.shares)).map((r: any) => ({ token: r.token, shares: r.shares }));
          return rows.length === m.rows.length ? [{ t, u: 'resync', what: 'positions', reqT: t, scope: m.scope, rows }] : [];
        }
        return [];
      }
      default: return [];
    }
  }
}

/** Operator / edge control input on connection 'ctl' (the same meaning as src/sm/state.ts Decoder.ctl): kill, an
 * executor refusal (a rejection of that order), an order the edge could not resolve. */
export function decodeCtl(t: number, d: string): Update[] {
  let m: any;
  try { m = JSON.parse(d); } catch { return []; }
  const cid = typeof m?.cid === 'string' ? m.cid : undefined, why = typeof m?.why === 'string' ? m.why : undefined;
  switch (m?.op) {
    case 'kill': return [{ t, u: 'ctl', op: 'kill', why: why ?? 'kill' }];
    case 'refused': return cid ? [{ t, u: 'rejected', cid, reason: `refused:${why ?? 'edge'}` }] : [];
    case 'unresolved': case 'cancel_unresolved': return [{ t, u: 'ctl', op: m.op, cid }];
    default: return [];
  }
}

/**
 * The decoder TradingMachine runs: frames in this paper format (PAPER_CONN) go to PaperDecoder, everything else to
 * the venue's decoder. `ctl: true` also decodes 'ctl' input here, for venues whose decoder does not (its ConnSpec for
 * 'ctl' says decoded: false). For Agara (ctl decoded by its own Decoder, no PAPER_CONN in its logs) the output is the
 * venue decoder's, unchanged.
 */
export function composeDecoder(venue: VenueDecoder, o: { ctl: boolean }): VenueDecoder {
  const paper = new PaperDecoder();
  return {
    decode(e: Event): Update[] {
      if ((e.k === 'in' || e.k === 'out' || e.k === 'open' || e.k === 'close') && e.c === PAPER_CONN) return paper.decode(e);
      if (o.ctl && e.k === 'in' && e.c === 'ctl') return decodeCtl(e.t, e.d);
      return venue.decode(e);
    },
  };
}
