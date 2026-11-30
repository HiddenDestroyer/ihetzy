// free signals: https://194-242-56-10.sslip.io/m/gh
// A small deterministic machine module for the dashboard tests (loaded with --machine): on its 1st, 2nd and 3rd
// timer it places one order on token T1 / market M1, on its 4th timer it cancels the third, and on a ctl kill it
// halts. It writes a note line on the kill, like the maker does, so the dashboard's note counting is exercised.
import type { Action, Event, Machine } from '../../src/core/events.ts';

export class FixtureMachine implements Machine {
  timers = 0;
  halted: string | null = null;
  blocked = new Map<string, number>();
  readonly out: (line: string) => void;
  constructor(out: (line: string) => void) { this.out = out; }

  update(e: Event): Action[] {
    if (e.k === 'in' && e.c === 'ctl' && e.d.includes('"kill"')) { this.halted ??= 'kill'; this.out(`${e.t.toFixed(3)} note warn killed {}`); return []; }
    if (e.k !== 'timer') return [];
    const n = ++this.timers;
    if (this.halted) { this.blocked.set('halted', (this.blocked.get('halted') ?? 0) + 1); return []; }
    if (n === 1) return [{ type: 'place', cid: 'c1', market: 'M1', token: 'T1', side: 'BUY', price: 41, size: 5, tif: 'FAK', tag: 'fx:a' }];
    if (n === 2) return [{ type: 'place', cid: 'c2', market: 'M1', token: 'T1', side: 'BUY', price: 10, size: 5, tif: 'GTC', tag: 'fx:b' }];
    if (n === 3) return [{ type: 'place', cid: 'c3', market: 'M1', token: 'T1', side: 'SELL', price: 60, size: 5, tif: 'GTC', tag: 'fx:a' }];
    if (n === 4) return [{ type: 'cancel', cid: 'c3' }];
    return [];
  }
}

export default (out: (line: string) => void): Machine => new FixtureMachine(out);
