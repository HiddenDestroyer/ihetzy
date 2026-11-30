// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Adapter for the old recorder row format: mkt / ref / res / book / trade / px / by /
// conn / gap / boot -> the same Updates the raw decoder produces. Book rows are full top-5 views of the Up book, so
// each one is a snapshot. Cycle ids restart with the recorder (boot); the condition id is the stable key.
import type { Update } from './state.ts';

export class LegacyAdapter {
  private conds = new Map<number, { cond: string; up: string }>();

  decode(r: any): Update[] {
    const t = Number(r.t);
    const c = typeof r.i === 'number' ? this.conds.get(r.i) : undefined;
    switch (r.k) {
      case 'boot': this.conds.clear(); return [{ t, u: 'gap', src: 'agara' }, { t, u: 'gap', src: 'pyth' }, { t, u: 'gap', src: 'bybit' }];
      case 'mkt': {
        this.conds.set(r.i, { cond: r.cond, up: r.up });
        return [{ t, u: 'cycle', cond: r.cond, up: r.up, down: `${r.up}:down`, series: r.series, sym: r.sym, refAt: Number(r.refAt), obsAt: Number(r.obsAt) }];
      }
      case 'ref': return c && Number(r.ref) > 0 ? [{ t, u: 'ref', cond: c.cond, ref: Number(r.ref) }] : [];
      case 'res': return c && (r.outcome === 'Up' || r.outcome === 'Down') ? [{ t, u: 'result', cond: c.cond, outcome: r.outcome }] : [];
      case 'book': return c ? [{ t, u: 'book', token: c.up, snap: true, bids: r.b ?? [], asks: r.a ?? [] }] : [];
      case 'trade': return c ? [{ t, u: 'trade', cond: c.cond, price: Number(r.p), size: Number(r.sz) }] : [];
      case 'px': return [{ t, u: 'px', sym: r.s, p: Number(r.p), pt: Number(r.pt) }];
      case 'by': return [{ t, u: 'bybit', sym: r.s, b: Number(r.b), a: Number(r.a) }];
      case 'conn': {
        const src = r.what === 'agara' ? 'agara' : r.what === 'pyth' ? 'pyth' : r.what === 'bybit' ? 'bybit' : null;
        return src ? [{ t, u: 'conn', src, up: r.up !== false }] : [];
      }
      case 'gap': {
        if (r.what === 'bybit') return [{ t, u: 'gap', src: 'bybit' }];
        if (r.what !== 'agara') return [];
        const tok = typeof r.token === 'number' ? this.conds.get(r.token)?.up : undefined;
        return [{ t, u: 'gap', src: 'agara', token: tok }];
      }
      default: return [];
    }
  }
}
