// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Local measurement dashboard for one event-log directory (live, paper, replay or simulation):
//   node src/dashboard/serve.ts <log dir or file> [--machine <module>|auto|none] [--port 4400] [--poll 3] [--no-follow] [--gap-ms 5000]
// Listens on 127.0.0.1 only. Read-only: the machine's actions are compared with the log and never sent anywhere.
// Endpoints: /  (the page), /api/summary, /api/run, /api/feeds, /api/orders, /api/fills, /api/replay, /api/risk
// (?rows=N limits table rows, ?tag=T filters order and fill rows by strategy tag), /api/health (loading state).
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRun, pump } from './load.ts';
import { PAGE } from './page.ts';

export interface ServeOptions { machine?: string; port?: number; pollS?: number; follow?: boolean; gapMs?: number; maxRows?: number; host?: string }

export async function serve(path: string, o: ServeOptions = {}): Promise<{ server: Server; port: number; ready: Promise<void>; close: () => Promise<void> }> {
  const { dash, tail } = await openRun(path, { machine: o.machine, gapMs: o.gapMs, maxRows: o.maxRows });
  const follow = o.follow ?? true;
  let loading = true, loadError: string | null = null, polls = 0, stopped = false, timer: ReturnType<typeof setTimeout> | null = null;
  const tick = async (): Promise<void> => {
    try { await pump(dash, tail); polls++; } catch (err) { loadError = err instanceof Error ? err.message : String(err); }
    loading = false;
    if (follow && !stopped) { timer = setTimeout(() => void tick(), (o.pollS ?? 3) * 1000); timer.unref?.(); }
  };
  const ready = tick();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const send = (code: number, type: string, body: string) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    if (req.method !== 'GET') return send(405, 'text/plain', 'read-only');
    if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE);
    if (url.pathname === '/api/health') return send(200, 'application/json', JSON.stringify({ loading, follow, polls, error: loadError, events: dash.events, files: tail.files, bytesRead: tail.bytesRead }));
    const m = /^\/api\/(summary|run|feeds|orders|fills|replay|risk)$/.exec(url.pathname);
    if (!m) return send(404, 'text/plain', 'not found');
    const rows = Number(url.searchParams.get('rows') ?? 200);
    const s = dash.snapshot({ rows: Number.isFinite(rows) && rows >= 0 ? Math.min(rows, 5000) : 200, tag: url.searchParams.get('tag') || undefined });
    const body = m[1] === 'summary' ? { ...s, source: path, loading, follow, loadError } : s[m[1] as Exclude<keyof typeof s, 'generatedAt'>];
    return send(200, 'application/json', JSON.stringify(body));
  });
  const port = await new Promise<number>((done, fail) => {
    server.once('error', fail);
    server.listen(o.port ?? 4400, o.host ?? '127.0.0.1', () => { const a = server.address(); done(typeof a === 'object' && a ? a.port : o.port ?? 4400); });
  });
  const close = async () => { stopped = true; if (timer) clearTimeout(timer); await new Promise<void>((d) => server.close(() => d())); tail.close(); };
  return { server, port, ready, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const flag = (name: string) => { const i = args.indexOf(name); if (i >= 0) args.splice(i, 1); return i >= 0; };
  const machine = opt('--machine'), port = opt('--port'), poll = opt('--poll'), gap = opt('--gap-ms');
  const noFollow = flag('--no-follow');
  const path = args[0];
  if (!path) { console.error('usage: node src/dashboard/serve.ts <log dir or file> [--machine <module>|auto|none] [--port 4400] [--poll 3] [--no-follow] [--gap-ms 5000]'); process.exit(2); }
  const s = await serve(path, { machine, port: port ? Number(port) : 4400, pollS: poll ? Number(poll) : 3, follow: !noFollow, gapMs: gap ? Number(gap) : undefined });
  console.error(`dashboard for ${path}: http://127.0.0.1:${s.port}/ (${noFollow ? 'one pass' : 'following'})`);
  const t0 = Date.now();
  await s.ready;
  console.error(`loaded ${s.server.listening ? '' : '(server closed) '}in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}
