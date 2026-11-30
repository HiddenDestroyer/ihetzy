// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { test } from 'node:test';
import { H2Client, H2Refused } from '../../src/core/net/h2.ts';

const until = async (f: () => boolean, ms = 3000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); } };

test('H2Client: posts on a warm session, reconnects after the server closes it, rejects while not ready', async () => {
  const sessions: http2.ServerHttp2Session[] = [];
  const server = http2.createServer();
  server.on('session', (s) => sessions.push(s));
  server.on('stream', (stream: http2.ServerHttp2Stream, h) => {
    let body = '';
    stream.on('data', (c) => { body += c; });
    stream.on('end', () => { stream.respond({ ':status': 202 }); stream.end(JSON.stringify({ path: h[':path'], auth: h.authorization, body })); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const c = new H2Client(`http://127.0.0.1:${port}`, { pingMs: 50 });
  try {
    await assert.rejects(c.request('POST', '/x', {}, '{}', 1000), /not ready/);
    await until(() => c.ready());
    const r = await c.request('POST', '/order/v1/orders/signed', { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, '{"a":1}', 1000);
    assert.equal(r.status, 202);
    assert.deepEqual(JSON.parse(r.text), { path: '/order/v1/orders/signed', auth: 'Bearer t', body: '{"a":1}' });
    await until(() => Number.isFinite(c.rttMs));
    sessions[0].destroy();
    await until(() => !c.ready());
    await until(() => c.ready());
    assert.equal((await c.request('GET', '/again', {}, undefined, 1000)).status, 202);
    assert.equal(sessions.length, 2);
  } finally {
    c.stop();
    for (const s of sessions) s.destroy();
    await new Promise((r) => server.close(r));
  }
  assert.equal(c.ready(), false);
});

test('H2Client: a stream refused before any response is H2Refused; any other reset is not', async () => {
  const server = http2.createServer();
  server.on('stream', (stream: http2.ServerHttp2Stream, h) => {
    stream.on('error', () => {});
    if (h[':path'] === '/refuse') stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);
    else if (h[':path'] === '/internal') stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
    else { stream.respond({ ':status': 200 }); stream.end('ok'); }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const c = new H2Client(`http://127.0.0.1:${(server.address() as { port: number }).port}`, { pingMs: 50 });
  try {
    await until(() => c.ready());
    await assert.rejects(c.request('POST', '/refuse', {}, '{}', 1000), (e) => e instanceof H2Refused && /REFUSED_STREAM/.test((e as Error).message));
    await assert.rejects(c.request('POST', '/internal', {}, '{}', 1000), (e) => !(e instanceof H2Refused));
    assert.equal((await c.request('POST', '/ok', {}, '{}', 1000)).text, 'ok'); // the session is still usable
  } finally {
    c.stop();
    await new Promise((r) => server.close(r));
  }
});

test('H2Client: retries only a stream refusal without any response headers, not a session error', async () => {
  for (const scenario of ['informational', 'goaway-excluded', 'goaway-included-error', 'goaway-excluded-error'] as const) {
    const sessions: http2.ServerHttp2Session[] = [];
    let processed = false;
    const server = http2.createServer();
    server.on('session', (s) => { sessions.push(s); s.on('error', () => {}); });
    server.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
      stream.on('error', () => {});
      stream.resume();
      if (headers[':path'] === '/seed') { stream.respond({ ':status': 200 }); stream.end('seed'); return; }
      if (scenario === 'informational') {
        stream.additionalHeaders({ ':status': 103, link: '</a>; rel=preload' });
        setTimeout(() => stream.close(http2.constants.NGHTTP2_REFUSED_STREAM), 20);
      } else if (scenario === 'goaway-included-error') {
        // This stream's application work completed, but no final response reached the client.
        stream.once('end', () => { processed = true; stream.session!.goaway(http2.constants.NGHTTP2_REFUSED_STREAM, stream.id); });
      } else {
        // /seed is stream 1, /target is stream 3: the GOAWAY explicitly excludes /target.
        stream.session!.goaway(scenario === 'goaway-excluded' ? http2.constants.NGHTTP2_NO_ERROR : http2.constants.NGHTTP2_REFUSED_STREAM, 1);
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const c = new H2Client(`http://127.0.0.1:${(server.address() as { port: number }).port}`, { pingMs: 50 });
    try {
      await until(() => c.ready());
      assert.equal((await c.request('POST', '/seed', {}, '{}', 1000)).status, 200);
      await assert.rejects(c.request('POST', '/target', {}, '{}', 1000), (e: unknown) => {
        if (scenario === 'goaway-excluded') return e instanceof H2Refused;
        if (scenario === 'goaway-included-error' || scenario === 'goaway-excluded-error') {
          return !(e instanceof H2Refused) && (e as NodeJS.ErrnoException).code === 'ERR_HTTP2_SESSION_ERROR';
        }
        return !(e instanceof H2Refused) && (e as NodeJS.ErrnoException).code === 'ERR_HTTP2_STREAM_ERROR';
      }, scenario);
      if (scenario === 'goaway-included-error') assert.equal(processed, true);
    } finally {
      c.stop();
      for (const s of sessions) s.destroy();
      await new Promise((r) => server.close(r));
    }
  }
});
