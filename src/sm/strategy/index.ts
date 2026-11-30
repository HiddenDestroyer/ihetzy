// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { BtcLead, LEAD_PRESETS } from './btc-lead.ts';
import { CloseFav } from './close-fav.ts';
import { Momentum } from './momentum.ts';
import { PlaceCancel } from './place-cancel.ts';
import { Reversal } from './reversal.ts';
import { StaleQuote } from './stale-quote.ts';
import type { Strategy } from './types.ts';
import { VolEdge } from './vol-edge.ts';

/** Build a strategy by name from a plain config object (unset keys take the frozen defaults). */
export function makeStrategy(name: string, cfg: Record<string, unknown> = {}): Strategy {
  if (name === 'stale-quote') return new StaleQuote(cfg);
  if (name === 'momentum') return new Momentum(cfg);
  if (name === 'place-cancel') return new PlaceCancel(cfg);
  if (name === 'btc-lead') return new BtcLead(cfg);
  if (Object.hasOwn(LEAD_PRESETS, name)) return new BtcLead({ ...LEAD_PRESETS[name], ...cfg, name }); // eth-lead, sol-lead
  if (name === 'close-fav') return new CloseFav(cfg);
  if (name === 'vol-edge') return new VolEdge(cfg);
  if (name === 'reversal') return new Reversal(cfg);
  throw new Error(`unknown strategy ${name} (stale-quote | momentum | place-cancel | btc-lead | eth-lead | sol-lead | close-fav | vol-edge | reversal)`);
}
