// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Config documents for the machine: config/maker.json, fairs.json, markets.json and the profile's own documents are
// pushed on `ctl` as { op: 'doc', name, body } at boot and again whenever a file changes on disk AND parses as JSON
// (checked every few seconds). A half-written or broken file is skipped: the machine keeps the last valid copy.
// `name` is the file name without `.json` ('maker', 'fairs', 'markets', ...).
// A document body is redacted by context before it is pushed: the value of any key that names a credential (a token,
// an API key, a private key, a signature, a password, authorization, ...) becomes "[REDACTED]", so a secret placed in
// a config file by mistake never enters the event log. Ordinary fields keep their values: token ids (`yes_token_id`,
// `no_token_id`, `tokenId`) and anything else whose name only contains such a word. A part nested deeper than 64
// levels is replaced by a marker (with a warning in the operator log): it is never pushed unredacted.
import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { REDACTED } from '../../core/net/redact.ts';
import type { CtlIn } from '../types.ts';

/** Key names (lower-case, without - _ . and spaces) that hold a credential, by their ending ... */
const SECRET_END = /(token|secret|password|passwd|passphrase|apikey|privatekey|privkey|secretkey|signature|authorization|credential|credentials|mnemonic|seedphrase|bearer|cookie)$/;
/** ... or as a whole. */
const SECRET_NAME = new Set(['auth', 'pat', 'sig', 'jwt', 'pk']);

export function isDocSecretKey(k: string): boolean {
  const n = k.toLowerCase().replace(/[-_.\s]/g, '');
  return SECRET_NAME.has(n) || SECRET_END.test(n);
}

/** Nesting (objects and arrays) a document may have; anything deeper is replaced by TOO_DEEP, never passed on as is. */
export const MAX_DOC_DEPTH = 64;
export const TOO_DEEP = '[REDACTED: nested too deep]';

/**
 * A copy of a parsed document with the value of every credential-named key replaced (any depth). A subtree nested
 * deeper than MAX_DOC_DEPTH cannot be checked and is replaced by TOO_DEEP; `found.tooDeep` counts them.
 */
export function redactDoc(v: unknown, depth = 0, found: { tooDeep: number } = { tooDeep: 0 }): unknown {
  if (!v || typeof v !== 'object') return v;
  if (depth > MAX_DOC_DEPTH) { found.tooDeep++; return TOO_DEEP; }
  if (Array.isArray(v)) return v.map((x) => redactDoc(x, depth + 1, found));
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) o[k] = isDocSecretKey(k) && x !== null && x !== undefined && x !== '' ? REDACTED : redactDoc(x, depth + 1, found);
  return o;
}

/** A JSON.parse error without the snippet of the file text Node puts in its message (it could hold a secret). */
const parseError = (err: unknown): string => {
  const m = /position (\d+)/.exec(String((err as Error)?.message ?? ''));
  return m ? `invalid JSON at position ${m[1]}` : 'invalid JSON';
};

export const BASE_DOCS = ['maker.json', 'fairs.json', 'markets.json'];

export const docName = (file: string): string => basename(file).replace(/\.json$/, '');

export class DocWatcher {
  readonly #dir: string;
  readonly #files: string[];
  readonly #ctl: (c: CtlIn) => void;
  readonly #warn: (event: string, fields: Record<string, unknown>) => void;
  readonly #seen = new Map<string, { mtime: number; size: number; text: string }>();
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(o: { dir: string; extra?: readonly string[]; ctl: (c: CtlIn) => void; warn?: (event: string, fields: Record<string, unknown>) => void }) {
    this.#dir = o.dir;
    const extra = (o.extra ?? []).map((f) => (f.endsWith('.json') ? f : `${f}.json`));
    this.#files = [...new Set([...BASE_DOCS, ...extra])];
    this.#ctl = o.ctl;
    this.#warn = o.warn ?? (() => {});
  }

  get files(): string[] { return [...this.#files]; }

  /** Read every document now. Returns the names that could not be read or parsed (empty = all pushed). */
  check(): string[] {
    const bad: string[] = [];
    for (const f of this.#files) {
      const path = join(this.#dir, f);
      try {
        const st = statSync(path);
        const prev = this.#seen.get(f);
        if (prev && prev.mtime === st.mtimeMs && prev.size === st.size) continue;
        const text = readFileSync(path, 'utf8');
        if (prev && prev.text === text) { this.#seen.set(f, { mtime: st.mtimeMs, size: st.size, text }); continue; }
        let body: unknown;
        try { body = JSON.parse(text); } catch (err) {
          // a broken edit: keep the last valid copy, look again when the file changes
          if (prev?.mtime !== st.mtimeMs) this.#warn('doc_unparsable', { file: f, err: parseError(err) });
          this.#seen.set(f, { mtime: st.mtimeMs, size: st.size, text: prev?.text ?? '' });
          bad.push(docName(f));
          continue;
        }
        this.#seen.set(f, { mtime: st.mtimeMs, size: st.size, text });
        const found = { tooDeep: 0 };
        const safe = redactDoc(body, 0, found);
        if (found.tooDeep) this.#warn('doc_too_deep', { file: f, maxDepth: MAX_DOC_DEPTH, replaced: found.tooDeep });
        this.#ctl({ op: 'doc', name: docName(f), body: safe });
      } catch (err) {
        if (!this.#seen.has(f)) bad.push(docName(f));
        if (!this.#seen.has(f)) this.#warn('doc_unreadable', { file: f, err: (err as Error).message });
      }
    }
    return bad;
  }

  start(everyMs = 5_000): void { this.#timer ??= setInterval(() => this.check(), everyMs); }
  stop(): void { clearInterval(this.#timer); this.#timer = undefined; }
}
