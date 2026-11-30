// The authenticated account stream (/trade/v1/account-stream) as a logged connection "agara-acct". The PAT travels
// in the subscribe frame (src/exchange/stream.ts #op); that frame is SENT verbatim but LOGGED redacted (same
// structure, token value "[REDACTED]"). Every incoming frame is logged on receipt like any other connection.
// Server error frames with a known (code, action, strategy) are honoured as src/exchange/stream.ts does.
import { ACCOUNT_PATH, wsUrl } from '../../exchange/stream.ts';
import { redactJson } from './redact.ts';
import { LoggedSocket, type Emit, type WsCtor } from './ws.ts';

const ACTIVE_ACTION_BY_CODE: Record<string, [string, string]> = { // copy of the table in src/exchange/stream.ts
  dependency_unavailable: ['reconnect', 'retry'], identity_token_expired: ['reconnect', 'refresh_identity_token'],
  internal_error: ['reconnect', 'none'], server_restarting: ['reconnect', 'retry'],
  slow_consumer: ['reconnect', 'none'], stream_subject_unavailable: ['resubscribe', 'none'],
};

export class AccountStream {
  readonly sock: LoggedSocket;
  readonly #pat: string;
  readonly #onSubscribed: () => void;

  constructor(o: { base: string; pat: string; emit: Emit; WebSocket?: WsCtor; onSubscribed: () => void }) {
    this.#pat = o.pat;
    this.#onSubscribed = o.onSubscribed;
    this.sock = new LoggedSocket({
      c: 'agara-acct', url: wsUrl(o.base, ACCOUNT_PATH), emit: o.emit, WebSocket: o.WebSocket,
      ping: '{"op":"ping"}', pingMs: 25_000, silenceMs: 35_000, // src/exchange/stream.ts defaults
      onOpen: () => this.#subscribe(),
      onMessage: (d) => this.#onMessage(d),
    });
  }

  start(): void { this.sock.start(); }
  stop(): void { this.sock.stop(); }
  get isOpen(): boolean { return this.sock.isOpen; }

  /** The real frame carries the token; the log gets the redacted copy. */
  #subscribe(): void {
    const frame = JSON.stringify({ op: 'subscribe', channels: [{ name: 'account_events', token: this.#pat }] });
    this.sock.send(frame, redactJson(frame));
  }

  #onMessage(d: string): void {
    let f: any;
    try { f = JSON.parse(d); } catch { return; }
    if (f?.op === 'subscribed' && f.channel === 'account_events') { this.#onSubscribed(); return; }
    if (f?.op !== 'error') return;
    if (f.failure) {
      const want = ACTIVE_ACTION_BY_CODE[f.failure.code];
      if (!want || want[0] !== f.action || want[1] !== f.failure.recovery?.strategy) return;
    }
    if (f.action === 'reconnect') this.sock.reconnect(`server: ${f.code ?? f.failure?.code ?? 'error'}`);
    else if (f.action === 'resubscribe') this.#subscribe();
  }
}
