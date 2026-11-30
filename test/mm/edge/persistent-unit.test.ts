// The example live maker unit (infra/systemd/maker@.service), its start wrapper (infra/maker-run.sh), and the
// state-directory lock that keeps two makers off one account:
//   - the wrapper refuses (exit 2, which the unit never restarts) while KILL exists or the loss-stop latch is open, and
//     gives every start a fresh event-log directory; it execs the maker with --live;
//   - the unit restarts after a crash but never after 2 / 3 / 5, bounds crash loops and keeps its limits and sandbox;
//   - mm.lock: a running maker (any user) blocks a second one; a dead pid or a pid that is not a maker does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makerAlive, takeLock } from '../../../src/mm/run.ts';

const REPO = resolve(import.meta.dirname, '../../..');
const WRAPPER = join(REPO, 'infra/maker-run.sh');
const UNITS = join(REPO, 'infra/systemd');

function wrapperEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'maker-run-'));
  const state = join(dir, 'state'), data = join(dir, 'data');
  mkdirSync(state); mkdirSync(data);
  // a stand-in node: the latch check runs on the real node; the maker itself only records how it was called
  const node = join(dir, 'node');
  writeFileSync(node, `#!/bin/bash\nif [[ $1 == --input-type=module ]]; then exec ${JSON.stringify(process.execPath)} "$@"; fi\necho "$MM_LOG_DIR|$*" >> ${JSON.stringify(join(dir, 'exec'))}\n`);
  chmodSync(node, 0o755);
  // an EnvironmentFile line pointing elsewhere must not matter: the paths are the unit's arguments
  const env = { PATH: '/usr/bin:/bin', NODE_BIN: node, MM_STATE_DIR: join(dir, 'elsewhere'), MM_DATA_ROOT: join(dir, 'elsewhere'), AGARA_PRIVATE_KEY: 'NEVER_PRINT_wrapper' };
  const args = [state, data, join(dir, 'cfg'), 'config/mm.live.example.json'];
  const run = (over: Partial<Record<0 | 1 | 2 | 3, string>> & { argc?: number } = {}) => {
    const a = args.map((v, i) => over[i as 0] ?? v).slice(0, over.argc ?? 4);
    const r = spawnSync('bash', [WRAPPER, ...a], { cwd: REPO, env, encoding: 'utf8', timeout: 30_000 });
    assert.ok(!`${r.stdout}${r.stderr}`.includes('NEVER_PRINT'), 'the environment is never printed');
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const execs = () => (existsSync(join(dir, 'exec')) ? readFileSync(join(dir, 'exec'), 'utf8').trim().split('\n') : []);
  return { dir, state, data, run, execs };
}

test('maker-run.sh: a fresh event-log directory per start, then the maker with --live (same process)', () => {
  const w = wrapperEnv();
  const a = w.run();
  assert.equal(a.code, 0, a.err);
  const b = w.run();
  assert.equal(b.code, 0, b.err);
  const dirs = readdirSync(w.data).sort();
  assert.equal(dirs.length, 2, 'two starts, two directories, even within one second');
  for (const d of dirs) assert.match(d, /^\d{8}T\d{6}Z(-\d)?$/);
  const ex = w.execs();
  assert.equal(ex.length, 2);
  assert.deepEqual(ex.map((l) => l.split('|')[1]), ['src/mm/run.ts --config config/mm.live.example.json --live', 'src/mm/run.ts --config config/mm.live.example.json --live']);
  assert.deepEqual(ex.map((l) => l.split('|')[0]).sort(), dirs.map((d) => join(w.data, d)));
});

test('maker-run.sh refuses with exit 2 (never restarted) on KILL, an open or unreadable latch, a missing setting', () => {
  const w = wrapperEnv();
  writeFileSync(join(w.state, 'KILL'), '');
  let r = w.run();
  assert.equal(r.code, 2);
  const line = JSON.parse(r.out.trim());
  assert.equal(line.event, 'start_refused');
  assert.equal(line.why, 'kill_file');
  assert.equal(line.level, 'error');
  assert.deepEqual(readdirSync(w.data), [], 'no run directory for a refused start');
  // the maker never ran, only its cancellation-only sweep (orders a dead process left), before the refusal
  assert.deepEqual(w.execs(), ['|src/mm/run.ts --config config/mm.live.example.json --live --cancel-only kill_file']);
  assert.match(line.detail, /cancel-only sweep confirmed flat/);
  // the latch
  const fresh = wrapperEnv();
  const ledger = join(fresh.state, 'pnl-ledger.jsonl');
  appendFileSync(ledger, JSON.stringify({ kind: 'trip', at: '2026-01-01T10:00:00.000Z', run_id: 'r', reason: 'realized_loss_limit', lineage_usd: -201, limit_usd: 200 }) + '\n');
  r = fresh.run();
  assert.equal(r.code, 2);
  assert.match(r.out, /"why":"loss_stop_latch","detail":"open trip since 2026-01-01T10:00:00.000Z \(realized_loss_limit\); cancel-only sweep confirmed flat"/);
  appendFileSync(ledger, JSON.stringify({ kind: 'clear_trip', at: '2026-01-01T11:00:00.000Z', reason: 'reviewed', operator: 't' }) + '\n');
  appendFileSync(ledger, '{"kind":"run_st');
  r = fresh.run();
  assert.equal(r.code, 2);
  assert.match(r.out, /ledger torn/);
  writeFileSync(ledger, 'not json\n{}\n');
  r = fresh.run();
  assert.equal(r.code, 2);
  assert.match(r.out, /ledger unreadable/);
  assert.deepEqual(fresh.execs().map((l) => l.split(' ').pop()), ['loss_stop_latch', 'loss_stop_latch', 'loss_stop_latch'], 'each refusal swept, nothing started');
  // a unit without its arguments, or with odd ones
  r = w.run({ argc: 3 });
  assert.equal(r.code, 2);
  assert.match(r.out, /"why":"unit_arguments"/);
  r = w.run({ 3: '../etc/x.json' });
  assert.equal(r.code, 2);
  r = w.run({ 0: 'relative/state' });
  assert.equal(r.code, 2);
  assert.equal(w.execs().length, 1, 'bad arguments: not even a sweep (only the KILL refusal above swept)');
});

/** [section] -> key -> values of a unit file (repeated keys collected). */
function unitFile(name: string): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  let sec = '';
  for (const raw of readFileSync(join(UNITS, name), 'utf8').split('\n')) {
    const l = raw.trim();
    if (!l || l.startsWith('#')) continue;
    const m = /^\[(.+)\]$/.exec(l);
    if (m) { sec = m[1]!; out[sec] ??= {}; continue; }
    const i = l.indexOf('=');
    ((out[sec]![l.slice(0, i)] ??= [])).push(l.slice(i + 1));
  }
  return out;
}

test('maker@.service: restart after a crash only, bounded; limits and sandbox; the wrapper', () => {
  const u = unitFile('maker@.service');
  const s = u.Service!, one = (k: string) => { assert.equal(s[k]?.length, 1, k); return s[k]![0]; };
  assert.equal(one('Restart'), 'on-failure');
  assert.deepEqual(one('RestartPreventExitStatus').split(/\s+/).sort(), ['2', '3', '5'], 'never after a refusal, a loss stop, a P&L book that would not open for good (3) or for a temporary reason (5); 4 restarts');
  assert.ok(Number(one('RestartSec')) >= 10);
  assert.ok(Number(u.Unit!.StartLimitBurst![0]) <= 5 && Number(u.Unit!.StartLimitIntervalSec![0]) >= 600, 'crash loops are bounded');
  // the paths are arguments: an EnvironmentFile overrides Environment=, it cannot override these
  assert.equal(one('ExecStart'), '/bin/bash /opt/agara-harness/%i/app/infra/maker-run.sh /opt/agara-harness/%i/live/state /opt/agara-harness/%i/live/data /opt/agara-harness/%i/config config/mm.live.example.json');
  assert.deepEqual(s.EnvironmentFile, ['/etc/agara-harness/%i.env']);
  assert.equal(one('User'), '<service user>');
  assert.ok(!/MM_/.test(one('Environment')), 'no MM_* path in the environment');
  for (const [k, v] of [['CPUWeight', '100'], ['Nice', '0'], ['MemoryHigh', '500M'], ['MemoryMax', '600M'], ['TasksMax', '64'], ['NoNewPrivileges', 'yes'],
    ['ProtectSystem', 'strict'], ['ProtectHome', 'yes'], ['PrivateTmp', 'yes'], ['KillSignal', 'SIGTERM'], ['KillMode', 'mixed'], ['TimeoutStopSec', '180'],
    ['StandardOutput', 'append:/opt/agara-harness/%i/live/logs/maker.jsonl'], ['StandardError', 'append:/opt/agara-harness/%i/live/logs/maker.jsonl']]) assert.equal(one(k!), v, k);
  assert.equal(one('ReadWritePaths'), '/opt/agara-harness/%i/live/data /opt/agara-harness/%i/live/state /opt/agara-harness/%i/live/logs');
  assert.ok(!s.CPUQuota, 'no CPU quota for the live maker');
  assert.ok(!s.UnsetEnvironment, 'the signing key stays in the environment');
  assert.equal(one('WatchdogSec'), '120');
  assert.equal(one('NotifyAccess'), 'all', 'the heartbeat pings through a systemd-notify child');
  assert.deepEqual(u.Install!.WantedBy, ['multi-user.target']);
  // the wrapper the unit runs is the one tested above
  assert.ok(existsSync(WRAPPER));
});

test('mm.lock: a running maker blocks a second one; a dead pid or a pid that is not a maker is taken over; release removes only its own lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mm-lock-'));
  const release = takeLock(dir);
  assert.equal(readFileSync(join(dir, 'mm.lock'), 'utf8').trim(), String(process.pid));
  assert.throws(() => takeLock(dir), /another maker process holds/);
  release();
  assert.ok(!existsSync(join(dir, 'mm.lock')));
  // a live process that is a maker (any user: EPERM counts as alive) blocks
  writeFileSync(join(dir, 'mm.lock'), '424242'); // the old format had no newline
  assert.throws(() => takeLock(dir, { holderAlive: () => true }), /another maker process holds/);
  // a dead pid, or a pid reused by something else after a reboot, does not
  const r2 = takeLock(dir, { holderAlive: () => false });
  assert.equal(readFileSync(join(dir, 'mm.lock'), 'utf8').trim(), String(process.pid));
  assert.ok(!existsSync(join(dir, 'mm.lock.takeover')), 'the takeover file is gone after a takeover');
  // release removes only our own lock (another process's lock that replaced it stays)
  writeFileSync(join(dir, 'mm.lock'), '424243\n');
  r2();
  assert.equal(readFileSync(join(dir, 'mm.lock'), 'utf8').trim(), '424243');
  // an empty lock (a crash of the old code between create and write) is not guessed at: refused
  writeFileSync(join(dir, 'mm.lock'), '');
  assert.throws(() => takeLock(dir, { holderAlive: () => false }), /unreadable/);
  // a stale lock is removed only under <lock>.takeover: while another start holds it, or a dead one left it, refuse
  writeFileSync(join(dir, 'mm.lock'), '424244\n');
  writeFileSync(join(dir, 'mm.lock.takeover'), `${process.ppid}\n`);
  assert.throws(() => takeLock(dir, { holderAlive: () => false }), /takeover is held by live pid .*another start/);
  writeFileSync(join(dir, 'mm.lock.takeover'), `${2 ** 22 + 54321}\n`);
  assert.throws(() => takeLock(dir, { holderAlive: () => false }), /takeover is held by dead pid .*remove it by hand/);
  assert.equal(readFileSync(join(dir, 'mm.lock'), 'utf8').trim(), '424244', 'the stale lock was not touched');
  // makerAlive: /proc decides when it is there
  const proc = mkdtempSync(join(tmpdir(), 'mm-proc-'));
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
  try {
    const pid = child.pid!;
    assert.equal(makerAlive(pid, join(proc, 'none')), true, 'no /proc (macOS): a live pid counts');
    mkdirSync(join(proc, String(pid)));
    writeFileSync(join(proc, String(pid), 'cmdline'), ['/usr/bin/node', 'src/mm/run.ts', '--config', 'config/mm.live.example.json', '--live'].join('\0') + '\0');
    assert.equal(makerAlive(pid, proc), true);
    writeFileSync(join(proc, String(pid), 'cmdline'), ['/usr/sbin/sshd', '-D'].join('\0') + '\0');
    assert.equal(makerAlive(pid, proc), false, 'a reused pid is not a maker');
  } finally { child.kill(); }
  assert.equal(makerAlive(2 ** 22 + 12345, proc), false, 'a dead pid');
});
