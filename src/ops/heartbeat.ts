// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Liveness plumbing between the maker process and the ops checks.
//  - writeHeartbeat(): the engine calls it every ~15 s from its main loop (state/heartbeat.json).
//  - pingSystemdWatchdog(): call it from the same loop; when the unit sets WatchdogSec= systemd
//    kills and restarts a maker whose loop stopped making progress (a hang, not just a crash).
import { spawn } from "node:child_process";
import * as path from "node:path";
import { readJson, writeJsonAtomic } from "./statefile.ts";
import type { Heartbeat } from "./types.ts";

export const heartbeatFile = (stateDir: string) => path.join(stateDir, "heartbeat.json");

export function writeHeartbeat(stateDir: string, hb: Omit<Heartbeat, "version">): void {
  writeJsonAtomic(heartbeatFile(stateDir), { version: 1, ...hb } satisfies Heartbeat);
}

export function readHeartbeat(stateDir: string): Heartbeat | null {
  try {
    const hb = readJson<Heartbeat>(heartbeatFile(stateDir));
    return hb && hb.version === 1 && typeof hb.at === "number" ? hb : null;
  } catch { return null; }
}

let lastPing = 0;

/**
 * Tell systemd the main loop is alive (sd_notify WATCHDOG=1). Node cannot write to a unix
 * datagram socket natively, so this spawns `systemd-notify` (unit needs NotifyAccess=all);
 * pings are throttled to a quarter of WATCHDOG_USEC. No-op outside systemd.
 */
export function pingSystemdWatchdog(env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): boolean {
  const usec = Number(env.WATCHDOG_USEC);
  if (!env.NOTIFY_SOCKET || !Number.isFinite(usec) || usec <= 0) return false;
  if (now - lastPing < usec / 4000) return false;
  lastPing = now;
  try {
    const child = spawn("systemd-notify", ["WATCHDOG=1"], { stdio: "ignore", detached: false });
    child.on("error", () => { /* missing binary: the heartbeat-age check still alerts */ });
    child.unref();
    return true;
  } catch { return false; }
}
