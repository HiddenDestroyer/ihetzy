// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Live capture: network -> log.append -> queue -> machine.update -> actions -> log (`act`).
//   node src/core/capture.ts                      run until SIGTERM / SIGINT
//   CAPTURE_DIR=data/capture  CAPTURE_MAX_GB=20   where to write, total size cap (oldest deleted)
//   CAPTURE_VENUE=agara                           venue adapter (src/venue-api/registry.ts); its recording.start records
//   CAPTURE_BASE_URL=https://app.agara.xyz        venue API base (public endpoints only, no credentials); default the
//                                                 adapter's recording.defaultBase
// startCapture (re-exported here, src/venue-api/agara-recorder.ts) is the Agara recorder (the Agara adapter's
// recording.start): Agara markets, Pyth, Bybit, Binance and the stock perpetual feeds, opened on the shared
// log -> machine -> executor loop of src/core/loop.ts. Another venue's recorder is its adapter's recording.start.
//   CAPTURE_MACHINE=<module>                      machine factory module (default: MidPrinter)
//   CAPTURE_MACHINE_OUT=<file>|-|off              machine output (default <dir>/machine.out)
// Every event reaches the machine through one synchronous queue in exactly log order (src/core/loop.ts), so
// `node src/core/replay.ts <dir>` reproduces the machine's output byte for byte.
import { closeSync, openSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventLog } from './log.ts';
import { getVenue, hasVenue, venueNames } from '../venue-api/registry.ts';

// The Agara recorder lives in src/venue-api/agara-recorder.ts (see there why it must not be in this file); its old
// import path stays valid.
export { startCapture, type Capture, type CaptureOptions } from '../venue-api/agara-recorder.ts';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { // run directly (not imported)
  const env = process.env;
  const venueName = env.CAPTURE_VENUE || 'agara';
  if (!hasVenue(venueName)) { console.error(`CAPTURE_VENUE: unknown venue ${JSON.stringify(venueName)} (known: ${venueNames().join(', ')})`); process.exit(2); }
  const adapter = getVenue(venueName);
  const base = env.CAPTURE_BASE_URL || adapter.recording.defaultBase;
  if (!adapter.recording.start) { console.error(`venue ${adapter.name} has no in-process recorder (${adapter.recording.entry})`); process.exit(2); }
  if (!base) { console.error(`venue ${adapter.name}: set CAPTURE_BASE_URL (the adapter has no recording.defaultBase)`); process.exit(2); }
  const dir = env.CAPTURE_DIR || 'data/capture';
  const maxGb = Number(env.CAPTURE_MAX_GB || 20);
  const outPath = env.CAPTURE_MACHINE_OUT || join(dir, 'machine.out');
  const log = new EventLog(dir, { maxGb });
  const fd = outPath === 'off' ? -1 : outPath === '-' ? 1 : openSync(outPath, 'a');
  let lines: string[] = [];
  const flush = () => { if (lines.length && fd >= 0) writeSync(fd, lines.join('')); lines = []; };
  // imported here, not at the top (historical: replay.ts -> a machine -> the venue registry -> the Agara adapter -> this
  // file was an import cycle through replay.ts's top-level await; the Agara recorder has since moved out of this file)
  const { loadMachine } = await import('./replay.ts');
  const machine = (await loadMachine(env.CAPTURE_MACHINE))((line) => { lines.push(line + '\n'); });
  const cap = adapter.recording.start({ log, machine, base, cfg: { maxGb, machine: env.CAPTURE_MACHINE ?? 'mid-printer', binance: env.CAPTURE_BINANCE === '1', stocks: env.CAPTURE_STOCKS === '1', ...(env.CAPTURE_VENUE ? { venue: adapter.name } : {}) }, feeds: { binance: env.CAPTURE_BINANCE === '1', stocks: env.CAPTURE_STOCKS === '1' } });
  const flusher = setInterval(flush, 1_000);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 5_000).unref();
    clearInterval(flusher);
    await cap.stop();
    flush();
    if (fd > 2) closeSync(fd);
    await log.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}
