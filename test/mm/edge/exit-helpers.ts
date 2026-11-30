// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Small helpers for the process-exit tests (process-exits.test.ts).
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** An open loss-stop trip in the P&L ledger of `stateDir` (src/ops/pnl.ts row shape). */
export function appendTrip(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true });
  appendFileSync(join(stateDir, 'pnl-ledger.jsonl'), JSON.stringify({ kind: 'trip', at: new Date().toISOString(), run_id: 'r', reason: 'realized_loss_limit', lineage_usd: -201, limit_usd: 200 }) + '\n');
}
