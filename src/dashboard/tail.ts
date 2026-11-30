// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Incremental reader of an event-log directory (or one file) for the dashboard. Each poll() yields only the events
// written since the previous poll, so a live run can be followed without re-reading it. Files are read through a
// persistent inflater, from where the last poll stopped; a partial last line waits for the next poll.
//
// A file stays open while it may still grow: it is closed once a newer file exists AND it has not grown for two polls
// (the writer flushes an old hour's last bytes asynchronously after it opens the next hour).
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { constants, createGunzip } from 'node:zlib';
import type { Event } from '../core/events.ts';
import { listLogFiles } from '../core/log.ts';

/** Same synchronous gunzip as src/core/log.ts (its handle is kept open across calls; covered by test/core/log.test.ts). */
function inflater(): (chunk: Buffer) => Buffer {
  const inf = createGunzip() as any;
  const handle = inf._handle;
  handle.close = () => {};
  return (chunk) => {
    try { return inf._processChunk(chunk, constants.Z_SYNC_FLUSH); } finally { inf._handle = handle; inf.removeAllListeners('error'); }
  };
}

const BUF = Buffer.allocUnsafe(256 * 1024);

class FileTail {
  readonly path: string;
  private fd: number;
  private inflate = inflater();
  private text = new StringDecoder('utf8');
  private rest = '';
  dead = false;
  bytes = 0; // compressed bytes consumed
  idlePolls = 0;

  constructor(path: string) {
    this.path = path;
    this.fd = openSync(path, 'r');
  }

  /** Complete lines appended since the last call. */
  *lines(): Generator<string> {
    if (this.dead) return;
    for (;;) {
      const got = readSync(this.fd, BUF, 0, BUF.length, this.bytes);
      if (!got) return;
      this.bytes += got;
      let out: Buffer;
      try { out = this.inflate(BUF.subarray(0, got)); } catch { this.dead = true; return; } // corrupt tail: stop this file
      const parts = (this.rest + this.text.write(out)).split('\n');
      this.rest = parts.pop()!;
      yield* parts;
    }
  }

  size(): number { try { return fstatSync(this.fd).size; } catch { return this.bytes; } }
  close(): void { try { closeSync(this.fd); } catch { /* already closed */ } }
}

export class LogTail {
  readonly path: string;
  private readonly isDir: boolean;
  private open = new Map<string, FileTail>();
  private done = new Set<string>();
  files = 0; // files seen so far
  bytesRead = 0;

  constructor(path: string) {
    this.path = path;
    this.isDir = statSync(path).isDirectory();
  }

  /** New events since the previous poll, in log order. */
  *poll(): Generator<Event> {
    const files = this.isDir ? listLogFiles(this.path).map((f) => f.path) : [this.path];
    this.files = files.length;
    for (let i = 0; i < files.length; i++) {
      const p = files[i];
      if (this.done.has(p)) continue;
      let tail = this.open.get(p);
      if (!tail) { tail = new FileTail(p); this.open.set(p, tail); }
      const before = tail.bytes;
      for (const line of tail.lines()) {
        if (!line) continue;
        let e: Event;
        try { e = JSON.parse(line); } catch { continue; }
        yield e;
      }
      this.bytesRead += tail.bytes - before;
      tail.idlePolls = tail.bytes === before ? tail.idlePolls + 1 : 0;
      const last = i === files.length - 1;
      if (tail.dead || (!last && tail.idlePolls >= 2 && tail.size() <= tail.bytes)) { tail.close(); this.open.delete(p); this.done.add(p); }
    }
  }

  close(): void { for (const t of this.open.values()) t.close(); this.open.clear(); }
}
