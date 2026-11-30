// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Keeping credentials out of the event log. Two independent layers:
//   1. structural: JSON frames and bodies keep their shape, but the value of every secret-bearing key
//      (stream `token`, order `signature`, anything named like a key/secret/password/authorization) is
//      replaced by "[REDACTED]" before the text is logged (`redactJson`);
//   2. value scrub: a log wrapper (`scrubbingLog`) replaces every occurrence of the process's actual
//      secret values (the PAT, the private key with and without 0x) and anything shaped like a PAT
//      (agt_...) in every string field of every event, whatever path it took to get there.
// Order hashes, addresses, token ids and amounts are not secret and stay readable.
import type { Event } from '../events.ts';
import type { EventInput } from '../log.ts';

export const REDACTED = '[REDACTED]';

/** Keys whose values never enter the log (compared lower-case, without - and _). */
const SECRET_KEYS = new Set(['token', 'signature', 'authorization', 'auth', 'pat', 'privatekey', 'apikey', 'secret', 'password', 'bearer', 'accesstoken', 'idtoken', 'refreshtoken', 'cookie', 'mnemonic', 'seedphrase']);
const norm = (k: string) => k.toLowerCase().replace(/[-_]/g, '');
export const isSecretKey = (k: string): boolean => SECRET_KEYS.has(norm(k));

/** A token-shaped value anywhere in a string: an Agara PAT (agt_…). */
const PAT_RE = /agt_[A-Za-z0-9._~+/=-]+/g;

function walk(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(walk);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = isSecretKey(k) && x !== null && x !== undefined && x !== '' ? REDACTED : walk(x);
    return o;
  }
  return typeof v === 'string' ? v.replace(PAT_RE, REDACTED) : v;
}

/** Redacted copy of a JSON text (same structure, secret values replaced). Non-JSON text gets the token scrub only. */
export function redactJson(text: string): string {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return text.replace(PAT_RE, REDACTED); }
  return JSON.stringify(walk(v));
}

/** Redacted copy of an object, then serialized. */
export function redactObject(v: unknown): string {
  return JSON.stringify(walk(JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)))));
}

/** Replace the given secret values (and PAT-shaped text) in a string. Values shorter than 8 chars are ignored. */
export function scrub(s: string, secrets: readonly string[]): string {
  let out = s;
  for (const v of secrets) if (v.length >= 8 && out.includes(v)) out = out.split(v).join(REDACTED);
  return out.replace(PAT_RE, REDACTED);
}

/** The secret values to scrub for a set of credentials: each value, plus a private key without its 0x. */
export function secretValues(...vals: (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const v of vals) {
    if (!v) continue;
    out.push(v);
    if (/^0x[0-9a-fA-F]{64}$/.test(v)) out.push(v.slice(2), v.slice(2).toLowerCase(), v.slice(2).toUpperCase());
  }
  return out;
}

const STRING_FIELDS = ['d', 'u', 'url', 'why'] as const;
/** A JSON text with a secret-named key. Only those are re-serialized (re-serializing would round u64 sequences). */
const SECRET_KEY_RE = /"(token|signature|authorization|auth|pat|private[-_]?key|api[-_]?key|secret|password|bearer|access[-_]?token|id[-_]?token|refresh[-_]?token|cookie|mnemonic|seed[-_]?phrase)"\s*:/i;

/** Wraps a log so every string field of every event is scrubbed before it is written. `secrets` may grow later
 * (the live edge adds each order signature as it is made). */
export function scrubbingLog<L extends { append(e: EventInput, t?: number): Event }>(log: L, secrets: readonly string[]): { append(e: EventInput, t?: number): Event } {
  return {
    append(e: EventInput, t?: number): Event {
      const x = { ...e } as Record<string, unknown>;
      // venue replies and account frames could echo a submitted body: redact their structure too (market data stays verbatim)
      if ((x.k === 'res' || (x.k === 'in' && x.c === 'agara-acct')) && typeof x.d === 'string' && SECRET_KEY_RE.test(x.d)) x.d = redactJson(x.d as string);
      for (const f of STRING_FIELDS) if (typeof x[f] === 'string') x[f] = scrub(x[f] as string, secrets);
      if (x.k === 'boot' && x.cfg) x.cfg = JSON.parse(scrub(redactObject(x.cfg), secrets));
      if (x.k === 'act') x.a = JSON.parse(scrub(JSON.stringify(x.a), secrets));
      return log.append(x as EventInput, t);
    },
  };
}
