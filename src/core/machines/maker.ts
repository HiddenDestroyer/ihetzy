// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// The maker's machine for live use AND replay: on every boot event it builds a fresh MakerMachine from the boot
// event's own config (`cfg.mm`: profile name, cid prefix, shadow flag, a latched halt), so
// `node src/core/replay.ts <maker log> --machine src/core/machines/maker.ts` rebuilds exactly the machine that ran,
// from the log alone. It prints one line per action and per operator note, so two runs compare byte for byte.
import type { Action, Event, Machine } from '../events.ts';
import { MakerMachine } from '../../mm/machine.ts';
import { V2_PROFILE } from '../../mm/quoters/v2.ts';
import type { MakerProfile, MmAction } from '../../mm/types.ts';

export interface MakerBootCfg { mm: { profile: string; cidPrefix?: string; shadow?: boolean; latched?: string | null } }

/** Profiles by name. Another maker's profile is added here, once. */
export const PROFILES: Record<string, MakerProfile> = { v2: V2_PROFILE };

export function buildMaker(cfg: MakerBootCfg): MakerMachine {
  const mm = cfg?.mm;
  const profile = mm && PROFILES[mm.profile];
  if (!profile) throw new Error(`boot event has no known maker profile (${mm?.profile ?? 'none'})`);
  return new MakerMachine(profile, { cidPrefix: mm.cidPrefix, shadow: mm.shadow ?? false, latched: mm.latched ?? null });
}

export const actionLine = (t: number, a: MmAction): string =>
  `${t.toFixed(3)} ${a.type} ${a.cid}${a.type === 'place' ? ` ${a.market} ${a.token} ${a.side} ${a.size}@${a.price} ${a.tif}${a.expiresAt !== undefined ? `:${a.expiresAt}` : ''} ${a.tag}` : a.type === 'cancel_all' || a.type === 'resync' ? ` ${a.why}` : a.type === 'merge' ? ` ${a.market} ${a.shares} ${a.why}` : ''}`;

export class MakerReplay implements Machine {
  inner: MakerMachine | null = null;
  readonly #out: (line: string) => void;
  #halted: string | null = null;
  constructor(out: (line: string) => void = () => {}) { this.#out = out; }

  update(e: Event): Action[] {
    if (e.k === 'boot') { this.inner = buildMaker(e.cfg as unknown as MakerBootCfg); this.#halted = this.inner.halted; }
    const m = this.inner;
    if (!m) {
      // A log (or a --from slice) without its boot event would otherwise "replay" with zero mismatches without ever
      // building a maker. Any event before the boot is refused loudly instead (an HTTP-response-only slice once
      // replayed "clean" without a maker).
      this.#out(`${e.t.toFixed(3)} error no_boot_event ${e.k}`);
      throw new Error(`maker replay: a '${e.k}' event (n=${e.n}) before any boot event: replay a run directory from its start (bootstrap missing)`);
    }
    const acts = m.update(e);
    for (const a of acts) this.#out(actionLine(e.t, a));
    for (const n of m.drainNotes()) this.#out(`${e.t.toFixed(3)} note ${n.level} ${n.event} ${JSON.stringify(n.fields)}`);
    if (m.halted !== this.#halted) { this.#halted = m.halted; this.#out(`${e.t.toFixed(3)} halted ${m.halted}`); }
    return acts as Action[]; // cancel_all / resync are compared with the logged `act` events like any action
  }

  /** An input without a boot event (empty, or a slice) replayed nothing: refused loudly. */
  finish(): void {
    if (!this.inner) throw new Error('maker replay: no boot event in the input (empty, or a slice without its start): nothing was replayed');
  }
}

export default (out: (line: string) => void): Machine => new MakerReplay(out);
