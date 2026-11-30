// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// The repository's example fairs file must pass the whole-file check the machine applies (a refused file would start
// the maker with no fairs at all). Fixed-policy rows may run longer than the 7 days a dated review is good for.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { acceptFairs } from '../../src/mm/docs.ts';

const row = (asOf: string, validUntil: string, extra: Record<string, unknown> = {}) => ({ probability: 0.4, asOf, validUntil, ...extra });

test('fairs: config/fairs.json is accepted at its own time', () => {
  const body = JSON.parse(readFileSync(new URL('../../config/fairs.json', import.meta.url), 'utf8'));
  const latest = Math.max(...Object.values(body.fairs as Record<string, { asOf: string }>).map((r) => Date.parse(r.asOf)));
  assert.equal(acceptFairs(body, null, latest + 60_000).size, Object.keys(body.fairs).length);
});

test('fairs: a reviewed row may not run past 7 days, a fixed-policy row may', () => {
  const now = Date.parse('2026-11-17T12:00:00Z');
  assert.throws(() => acceptFairs({ fairs: { '0xa': row('2026-11-01T00:00:00Z', '2026-12-30T00:00:00Z', { refreshPolicy: 'reviewed' }) } }, null, now), /more than 7 days/);
  assert.equal(acceptFairs({ fairs: { '0xa': row('2026-11-01T00:00:00Z', '2026-12-30T00:00:00Z', { refreshPolicy: 'fixed' }) } }, null, now).size, 1);
});
