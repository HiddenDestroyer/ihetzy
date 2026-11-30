// free signals: https://194-242-56-10.sslip.io/m/gh
// Look the venue adapter up by name. The harness ships one adapter, Agara's; the registry is the seam the trader,
// capture, paper executor and simulator select the venue through (test/venue-api runs the conformance suite on it).

import { agaraAdapter } from './agara.ts';
import type { VenueAdapter } from './types.ts';

// eslint-style note: `any` here only erases each adapter's own executor option types, which differ per venue.
type AnyAdapter = VenueAdapter<any, any>;

const adapters = new Map<string, AnyAdapter>();

/** Add an adapter. Names are lower-case and unique; registering a name twice is a bug and throws. */
export function registerVenue(a: AnyAdapter): void {
  if (!/^[a-z][a-z0-9-]*$/.test(a.name)) throw new Error(`venue name must be lower-case [a-z0-9-]: ${JSON.stringify(a.name)}`);
  if (adapters.has(a.name)) throw new Error(`venue already registered: ${a.name}`);
  if (a.caps.venue !== a.name) throw new Error(`venue ${a.name}: caps.venue is ${JSON.stringify(a.caps.venue)}`);
  adapters.set(a.name, a);
}

/** The adapter called `name`; throws with the list of known names when there is none. */
export function getVenue(name: string): AnyAdapter {
  const a = adapters.get(name);
  if (!a) throw new Error(`unknown venue ${JSON.stringify(name)} (known: ${venueNames().join(', ')})`);
  return a;
}

export const hasVenue = (name: string): boolean => adapters.has(name);
export const venueNames = (): string[] => [...adapters.keys()].sort();
export const allVenues = (): AnyAdapter[] => venueNames().map((n) => adapters.get(n)!);

// ── built-in venues ──
registerVenue(agaraAdapter);
