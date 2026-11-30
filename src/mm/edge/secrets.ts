// free signals: https://194-242-56-10.sslip.io/m/gh
// Keeping credentials and order signatures out of everything the maker's live process writes, on top of
// src/core/net/redact.ts (which this file does not change):
//   - the shape of a 65-byte EVM signature (0x + 130 hex, either case, or the bare 130 hex) is scrubbed from every
//     string of every event, for the whole run: a bounded list of the run's signatures would forget old ones while a
//     venue reply or an error text can still echo them;
//   - the operator log (src/log.ts, which the live maker also uses and is not changed) is wrapped: every string of a
//     record, nested error fields included, is scrubbed with the same secret list as the event log.
import { REDACTED, scrub, scrubbingLog, secretValues } from '../../core/net/redact.ts';
import type { Event } from '../../core/events.ts';
import type { EventInput } from '../../core/log.ts';
import { log } from '../../log.ts';

/**
 * A 65-byte signature anywhere in a text. `0x` + exactly 130 hex digits whatever comes before it (a label
 * glued to it, as in `order_signature0x...`) and not followed by another hex digit (a longer hex blob is not one and is
 * never cut in half); a bare 130-hex run only when not glued to other letters or digits.
 */
export const SIGNATURE_RE = /0x[0-9a-fA-F]{130}(?![0-9a-fA-F])|(?<![0-9A-Za-z])[0-9a-fA-F]{130}(?![0-9A-Za-z])/g;
/** The whole value is a 65-byte signature. */
export const isSignatureShape = (s: string): boolean => /^(?:0x)?[0-9a-fA-F]{130}$/.test(s);

/** Signature shapes, then the given secret values and PAT-shaped text. */
export function scrubText(s: string, secrets: readonly string[]): string {
  const t = s.length >= 130 ? s.replace(SIGNATURE_RE, REDACTED) : s;
  return scrub(t, secrets);
}

/** The credential values of an environment: the PAT and the signing key (with and without 0x, both casings). */
export function credentialSecrets(env: Record<string, string | undefined>): string[] {
  const k = env.AGARA_PRIVATE_KEY?.trim();
  const k0x = k && /^[0-9a-fA-F]{64}$/.test(k) ? `0x${k}` : k;
  return [...new Set(secretValues(env.AGARA_PAT?.trim(), env.AGARA_PAT, k0x, k?.toLowerCase(), k?.toUpperCase()))];
}

/** Add values to a secret list in place (the list is shared with the log wrappers), skipping duplicates. */
export function addSecrets(list: string[], ...vals: (string | undefined)[]): void {
  for (const v of secretValues(...vals)) if (!list.includes(v)) list.push(v);
}

const sigOnly = (v: unknown, depth = 0): unknown => {
  if (typeof v === 'string') return v.length >= 130 ? v.replace(SIGNATURE_RE, REDACTED) : v;
  if (depth > 12 || !v || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => sigOnly(x, depth + 1));
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) o[k] = sigOnly(x, depth + 1);
  return o;
};

/** The event log wrapper of the process: signature shapes in every string field (nested ones too), then
 * src/core/net/redact.ts scrubbingLog (structural redaction of replies, the secret list, PAT shapes). */
export function secretSafeLog<L extends { append(e: EventInput, t?: number): Event }>(log: L, secrets: readonly string[]): { append(e: EventInput, t?: number): Event } {
  const inner = scrubbingLog(log, secrets);
  return { append: (e, t) => inner.append(sigOnly(e) as EventInput, t) };
}

/** A scrubbed copy of any value for the operator log: strings scrubbed, errors as { name, message, code, cause, errors }. */
export function scrubValue(v: unknown, secrets: readonly string[], depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof v === 'string') return scrubText(v, secrets);
  if (typeof v === 'function' || typeof v === 'symbol') return undefined;
  if (!v || typeof v !== 'object') return v;
  if (seen.has(v) || depth > 12) return '[cycle or too deep]';
  seen.add(v);
  if (v instanceof Error) {
    const e = v as Error & { code?: unknown; cause?: unknown; errors?: unknown };
    const o: Record<string, unknown> = { name: scrubText(String(e.name), secrets), message: scrubText(String(e.message), secrets) };
    if (e.code !== undefined) o.code = scrubValue(e.code, secrets, depth + 1, seen);
    if (e.cause !== undefined) o.cause = scrubValue(e.cause, secrets, depth + 1, seen);
    if (Array.isArray(e.errors)) o.errors = scrubValue(e.errors, secrets, depth + 1, seen);
    return o;
  }
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, secrets, depth + 1, seen));
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) o[scrubText(k, secrets)] = scrubValue(x, secrets, depth + 1, seen);
  return o;
}

type Fields = Record<string, unknown>;
export interface OperatorLog {
  debug(event: string, fields?: Fields): void;
  info(event: string, fields?: Fields): void;
  warn(event: string, fields?: Fields): void;
  error(event: string, fields?: Fields): void;
}

/** src/log.ts with every record scrubbed first (event name and all fields). `secrets` may grow later. */
export function operatorLog(secrets: readonly string[], base: OperatorLog = log): OperatorLog {
  const at = (level: keyof OperatorLog) => (event: string, fields?: Fields): void => {
    let f: Fields | undefined;
    try { f = fields === undefined ? undefined : (scrubValue(fields, secrets) as Fields); } catch { f = { scrub_failed: true }; }
    base[level](scrubText(String(event), secrets), f);
  };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

/** One finished operator line (JSON) scrubbed again: the final sink of the process, for lines written by code that
 * logs through src/log.ts directly (the venue adapter, the core). Scrubbed as text, not re-serialized (no number is
 * rounded): the values replaced contain no character JSON escapes, and "[REDACTED]" keeps the line valid JSON. */
export function scrubLine(line: string, secrets: readonly string[]): string {
  return scrubText(line, secrets);
}
