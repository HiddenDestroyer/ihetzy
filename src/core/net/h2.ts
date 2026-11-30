// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// One warm HTTP/2 session for the order POST (measured clearly faster per request than fetch, whose pooled HTTP/1.1
// connections close after 4 s idle and queue behind the polling calls).
// A PING frame every 2 s keeps the session open; a closed session reconnects at once. While no session is ready the
// caller falls back to fetch, so this can only make an order faster, never block it.
import http2 from 'node:http2';

/**
 * The stream was refused before application processing: a RST_STREAM REFUSED_STREAM with no response header,
 * or a graceful GOAWAY whose last stream id is below ours (nghttp2 closes those streams with the same code). RFC 9113 section
 * 8.7: nothing was processed and the request may be sent again.
 */
export class H2Refused extends Error {}

export class H2Client {
  #origin: string;
  #s: http2.ClientHttp2Session | null = null;
  #ready = false;
  #stopped = false;
  #ping: ReturnType<typeof setInterval>;
  /** Last PING round trip in ms (to the CDN edge), NaN before the first answer. */
  rttMs = NaN;

  constructor(origin: string, o: { pingMs?: number } = {}) {
    this.#origin = new URL(origin).origin;
    this.#connect();
    this.#ping = setInterval(() => {
      const s = this.#s;
      if (!s || !this.#ready) return;
      try { s.ping((err, ms) => { if (err) this.#drop(s); else this.rttMs = ms; }); } catch { this.#drop(s); }
    }, o.pingMs ?? 2_000);
    this.#ping.unref();
  }

  ready(): boolean { const s = this.#s; return this.#ready && !!s && !s.closed && !s.destroyed; }

  #connect(): void {
    if (this.#stopped) return;
    let s: http2.ClientHttp2Session;
    try { s = http2.connect(this.#origin); } catch { setTimeout(() => this.#connect(), 1_000).unref(); return; }
    this.#s = s; this.#ready = false;
    s.once('connect', () => { if (this.#s === s) this.#ready = true; });
    s.on('error', () => this.#drop(s));
    s.on('goaway', () => this.#drop(s)); // the server will take no new streams on this session
    s.on('close', () => this.#drop(s));
  }

  #drop(s: http2.ClientHttp2Session): void {
    if (this.#s !== s) return;
    this.#s = null; this.#ready = false;
    try { s.close(); } catch { /* already gone */ }
    if (!this.#stopped) setTimeout(() => this.#connect(), 100).unref();
  }

  /** One request on the warm session. Rejects on any transport error or timeout (the caller treats that as "unknown");
   * rejects with H2Refused when the stream was refused unprocessed (the caller may send the same request again). */
  request(method: string, path: string, headers: Record<string, string>, body: string | undefined, timeoutMs: number): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const s = this.#s;
      if (!s || !this.ready()) { reject(new Error('h2 session not ready')); return; }
      const h: Record<string, string> = { ':method': method, ':path': path };
      for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
      let r: http2.ClientHttp2Stream;
      try { r = s.request(h, { endStream: body === undefined }); } catch (err) { reject(err as Error); return; }
      let status = 0; let receivedHeaders = false; const chunks: Buffer[] = [];
      r.setTimeout(timeoutMs, () => { r.close(http2.constants.NGHTTP2_CANCEL); reject(new Error(`h2 timeout after ${timeoutMs} ms`)); });
      r.on('headers', () => { receivedHeaders = true; }); // includes 1xx informational responses
      r.on('response', (rh) => { receivedHeaders = true; status = Number(rh[':status'] ?? 0); });
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => resolve({ status, text: Buffer.concat(chunks).toString('utf8') }));
      r.on('error', (err) => {
        // A nonzero GOAWAY destroys every stream with the session's error code, including streams it may have processed.
        // Only the stream error identifies an actual refusal; session errors stay unknown and resolve by order hash.
        const refused = !receivedHeaders && (err as NodeJS.ErrnoException).code === 'ERR_HTTP2_STREAM_ERROR' && r.rstCode === http2.constants.NGHTTP2_REFUSED_STREAM;
        reject(refused ? new H2Refused(String((err as Error)?.message ?? err)) : err);
      });
      if (body !== undefined) r.end(body);
    });
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#ping);
    const s = this.#s; this.#s = null; this.#ready = false;
    try { s?.close(); } catch { /* already gone */ }
  }
}
