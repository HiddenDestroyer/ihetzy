// Validate trader configs with the trader's own checks (validateConfig in src/core/trader.ts): the same check the trader
// runs at start, without starting anything (no network, no state, no lock). Like the trader it first applies the
// TRADER_LOG_DIR / TRADER_STATE_DIR / TRADER_KILL_FILE overrides (applyEnvOverrides) and resolves reversal threshold
// files, then validates the effective config: unknown keys are refused and every strategy is constructed.
//   node scripts/validate-config.ts <config.json> [...more]
// Exit 0 = every file passes; 1 = a problem (printed); 2 = usage.
// The checks only know registered strategies: an unregistered one (e.g. examples' hello-taker) fails here, by design.
import { readFileSync } from 'node:fs';
import { applyEnvOverrides, resolveQ90Files, validateConfig, type TraderConfig } from '../src/core/trader.ts';

const files = process.argv.slice(2);
if (!files.length) { console.error('usage: node scripts/validate-config.ts <config.json> [...]'); process.exit(2); }
const overrides = ['TRADER_LOG_DIR', 'TRADER_STATE_DIR', 'TRADER_KILL_FILE'].filter((k) => process.env[k]);
let bad = 0;
for (const f of files) {
  let problems: string[];
  try {
    const cfg = applyEnvOverrides(JSON.parse(readFileSync(f, 'utf8')) as TraderConfig);
    resolveQ90Files(cfg); // as the trader does before validating (reversal threshold tables)
    problems = validateConfig(cfg);
    if (cfg.executor === 'live') console.log(`${f}: executor live (needs --live on the command line as well)`);
  } catch (err) { problems = [(err as Error).message]; }
  const note = overrides.length ? ` (with ${overrides.join(', ')} from the environment)` : '';
  if (problems.length) { bad++; console.error(`${f}: FAIL${note}\n  ${problems.join('\n  ')}`); } else console.log(`${f}: ok${note}`);
}
process.exitCode = bad ? 1 : 0;
