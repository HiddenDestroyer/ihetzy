// free signals: https://194-242-56-10.sslip.io/m/gh
// Registering a second, conforming adapter must not break the conformance suite: the suite iterates the registry and
// its registry test is not an exhaustive list. The second adapter is a renamed copy of the Agara adapter, registered
// before the suite is loaded, so every conformance check also runs against it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerVenue, venueNames } from '../../src/venue-api/registry.ts';
import { agaraAdapter } from '../../src/venue-api/agara.ts';

registerVenue({ ...agaraAdapter, name: 'renamed-venue', caps: { ...agaraAdapter.caps, venue: 'renamed-venue' } });
await import('./conformance.test.ts');

test('a second registered adapter is listed beside agara and runs through the conformance suite', () => {
  for (const n of ['agara', 'renamed-venue']) assert.ok(venueNames().includes(n), n);
});
