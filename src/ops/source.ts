// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Wiring point between ops and the exchange/strategy layers. Ops CLIs (such as pnl.ts)
// run as separate processes, so they build their own read-only OpsSource from the environment.
//
// Expected module: src/exchange/ops-source.ts exporting
//   export async function createOpsSource(env: NodeJS.ProcessEnv): Promise<OpsSource>
// built with READ-ONLY credentials (ops tools get no signing key).
// OPS_SOURCE_MODULE may point at another module with the same export (e.g. a fixture).
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { OpsSource } from "./types.ts";

// Credentials come from the process environment only; no .env file is read.

export async function loadOpsSource(env: NodeJS.ProcessEnv = process.env): Promise<OpsSource> {
  const spec = env.OPS_SOURCE_MODULE
    ? pathToFileURL(path.resolve(env.OPS_SOURCE_MODULE)).href
    : new URL("../exchange/ops-source.ts", import.meta.url).href;
  let mod: { createOpsSource?: (env: NodeJS.ProcessEnv) => OpsSource | Promise<OpsSource> };
  try {
    mod = await import(spec);
  } catch (e) {
    throw new Error(`ops source module unavailable (${(e as Error)?.name ?? "Error"}): expected src/exchange/ops-source.ts exporting createOpsSource(env)`);
  }
  if (typeof mod.createOpsSource !== "function") throw new Error("ops source module lacks createOpsSource(env)");
  return await mod.createOpsSource(env);
}

/**
 * Resolve the directories: OPS_STATE_DIR (the maker's state: heartbeat, P&L baseline and ledger; default ./state),
 * OPS_LOG_DIR (this tool's logs; default ./logs), OPS_ALERT_DIR (an ops tool's own state, kept apart from the
 * maker's; default the state dir) and OPS_MAKER_LOG (the operator log of the maker on the state-machine core; optional).
 */
export function opsDirs(env: NodeJS.ProcessEnv = process.env): { stateDir: string; logDir: string; alertDir: string; makerLog: string | undefined } {
  const stateDir = path.resolve(env.OPS_STATE_DIR || "state");
  return {
    stateDir,
    logDir: path.resolve(env.OPS_LOG_DIR || "logs"),
    alertDir: env.OPS_ALERT_DIR ? path.resolve(env.OPS_ALERT_DIR) : stateDir,
    makerLog: env.OPS_MAKER_LOG ? path.resolve(env.OPS_MAKER_LOG) : undefined,
  };
}
