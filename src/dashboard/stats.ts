// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Small bounded-memory helpers for the dashboard: a log-bucket latency histogram, a boot-config redactor, URL trimming.

/** Latency histogram with ~1% relative buckets: constant memory however many samples, percentiles within 1%. */
export class Hist {
  private buckets = new Map<number, number>();
  n = 0;
  sum = 0;
  min = Infinity;
  max = -Infinity;

  add(v: number): void {
    if (!Number.isFinite(v)) return;
    const x = Math.max(0, v);
    this.n++; this.sum += x;
    if (x < this.min) this.min = x;
    if (x > this.max) this.max = x;
    const k = x <= 0.01 ? 0 : Math.ceil(Math.log(x / 0.01) / Math.log(1.01));
    this.buckets.set(k, (this.buckets.get(k) ?? 0) + 1);
  }

  /** The p-quantile (0..1): upper edge of the bucket holding it, clamped to the observed range. */
  q(p: number): number | null {
    if (!this.n) return null;
    const target = Math.max(1, Math.ceil(p * this.n));
    let seen = 0;
    for (const k of [...this.buckets.keys()].sort((a, b) => a - b)) {
      seen += this.buckets.get(k)!;
      if (seen >= target) return Math.min(this.max, Math.max(this.min, k === 0 ? 0.01 : 0.01 * 1.01 ** k));
    }
    return this.max;
  }

  json(): { n: number; mean: number | null; p50: number | null; p90: number | null; p99: number | null; max: number | null } {
    const r = (v: number | null) => (v === null ? null : Math.round(v * 1000) / 1000);
    return { n: this.n, mean: this.n ? r(this.sum / this.n) : null, p50: r(this.q(0.5)), p90: r(this.q(0.9)), p99: r(this.q(0.99)), max: this.n ? r(this.max) : null };
  }
}

// Field names that may hold a credential. Numbers and booleans under such names are kept (limits such as maxTokens).
const SECRET_KEY = /(key|secret|token|passw|priv|sign|auth|cookie|session|mnemonic|seed|credential|bearer|jwt|wallet|address)/i;
// Values that look like a key whatever their field name: 32-byte hex (a private key) or a long opaque mixed token.
const SECRET_VAL = (s: string): boolean => /^(0x)?[0-9a-fA-F]{64,}$/.test(s) || (s.length >= 32 && /^[A-Za-z0-9+/=_.-]+$/.test(s) && /[A-Za-z]/.test(s) && /\d/.test(s));

/** A display copy of a boot config: secret-looking fields replaced, arrays and depth trimmed. Never the original. */
export function redactCfg(v: unknown, key = '', depth = 0): unknown {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (key && SECRET_KEY.test(key)) return '[redacted]';
  if (typeof v === 'string') return SECRET_VAL(v) ? '[redacted]' : v.length > 120 ? v.slice(0, 117) + '...' : v;
  if (depth >= 5) return '[...]';
  if (Array.isArray(v)) {
    const out = v.slice(0, 8).map((x) => redactCfg(x, '', depth + 1));
    if (v.length > 8) out.push(`(+${v.length - 8} more)`);
    return out;
  }
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = redactCfg(x, k, depth + 1);
    return out;
  }
  return String(v);
}

/** A URL without its query string or fragment (a token may ride there). */
export const stripQuery = (u: string): string => u.replace(/[?#].*$/, '');

export const round = (v: number, d = 4): number => { const f = 10 ** d; return Math.round(v * f) / f; };
