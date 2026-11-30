// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// The event log contract. Everything the system sees or does is one Event, appended to the log in
// the order it happened: packets in -> state machine -> packets out. The state machines read only
// Events (never the system clock, never the network), so a replay of the log reproduces every
// decision exactly. See docs/ARCHITECTURE.md.
//
// Rules for the networking edge:
//   - an incoming message is logged as soon as it is seen, verbatim, before anything decodes it;
//   - an outgoing message or request is logged before it is sent;
//   - a strategy action is logged before it is carried out;
//   - auth headers, API keys and private keys never enter the log (request bodies only, with secret
//     fields such as an order signature or a stream token replaced by "[REDACTED]": src/core/net/redact.ts);
//   - operator inputs (kill switch, shutdown) arrive as `in` events on connection "ctl";
//   - a paper executor's simulated venue traffic is logged on connection "paper-acct" and with "paper:" URLs.

/** Connection name, stable across reconnects: "agara-mkt-0", "agara-acct", "pyth", "bybit". */
export type Conn = string;

interface Base {
  n: number; // sequence number, +1 per event within one log, never reused
  t: number; // local receive/send time, ms since epoch with sub-ms fraction
}

export type Event = Base & (
  | { k: "boot"; v: 1; cfg: Record<string, unknown> } // process start; cfg holds no secrets
  | { k: "open"; c: Conn; url: string }
  | { k: "close"; c: Conn; code?: number; why?: string }
  | { k: "in"; c: Conn; d: string } // one WebSocket message or one SSE data payload, verbatim
  | { k: "out"; c: Conn; d: string } // a WebSocket message we send
  | { k: "req"; id: number; m: string; u: string; d?: string; cid?: string } // HTTP request (method, url, body; cid = the action it carries out)
  | { k: "res"; id: number; s: number; d: string; ms: number } // HTTP response: status (0 = network error), body verbatim, round trip
  | { k: "timer" } // fires every second so the state machine can act when nothing else happens
  | { k: "act"; a: Action } // decided by the state machine; ignored by the edge in replay
);

export type Tif = "GTC" | "GTD" | "FAK" | "FOK";

/** What the state machine may ask the edge to do. `cid` is our own id, chosen deterministically. */
export type Action =
  | {
      type: "place"; cid: string; market: string; token: string; side: "BUY" | "SELL";
      price: number; // integer ticks in that token's price space
      size: number; // shares
      tif: Tif; postOnly?: boolean; expiresAt?: number;
      tag: string; // strategy and reason, for splitting good fills from bad ones later
    }
  | { type: "cancel"; cid: string };

/** A state machine: pure, synchronous, deterministic. Time comes from `e.t` only. */
export interface Machine {
  update(e: Event): Action[];
  /** Called by replay() after the last event: throws when the input could not have been a valid replay (e.g. empty). */
  finish?(): void;
}

// The log itself (src/core/log.ts):
//   class EventLog { constructor(dir: string, opts?: { maxGb?: number }); append(e: Omit<Event,"n"|"t">, t?: number): Event; close(): Promise<void> }
//     writes <dir>/YYYY-MM-DD/HH.jsonl.gz, one JSON object per line, flushed at least every second
//   function* readEvents(path: string, opts?: { from?: number; to?: number }): Generator<Event>
//     path is one file or a directory; yields in log order; tolerates a truncated last gzip member
