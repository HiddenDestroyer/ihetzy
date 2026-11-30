// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Read-only data source for the ops CLIs (src/ops). Built from the environment;
// it never places or cancels (the venue adapter is constructed read-only, without a signer, and every venue request
// passes the ops guard src/ops/venue-fetch.ts: reads only, no redirects, paced).
//
// Environment (besides the venue credentials AGARA_*):
//   OPS_CONFIG_DIR      directory with markets.json, fairs.json and (optional) maker.json; default <repo>/config;
//                       point it at the running maker's config directory to read that maker's markets.
//   OPS_MIN_REQUEST_MS  spacing of venue requests in ms (default 0: unpaced). 1000 for an account whose read token
//                       is shared with a live maker.
//   OPS_ACCOUNT         set for the maker on the state-machine core (src/mm): open orders on markets outside
//                       markets.json are reported (as "unmanaged:<token>") instead of being dropped.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { OpsMarket, OpsSource } from "../ops/types.ts";
import { installVenueFetch } from "../ops/venue-fetch.ts";
import { ReviewedFairs } from "../strategy/fairs.ts";
import { AgaraVenue } from "../venue/agara.ts";
import { loadExchangeEnv } from "./config.ts";

const MICRO = 1_000_000;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** Default quoting cutoff: one minute before a market's close; the maker document's quoteCutoffMs overrides it. */
const DEFAULT_CUTOFF_MS = 60_000;
/** One catalog read serves every call within this window (markets, fairs and orders all need it). */
const MARKETS_TTL_MS = 15_000;

export function opsConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPS_CONFIG_DIR ? resolve(env.OPS_CONFIG_DIR) : join(ROOT, "config");
}

/** The maker document's quoteCutoffMs (the maker stops quoting that long before a market's close), else 60 s. */
export function quoteCutoffMs(configDir: string): number {
  const f = join(configDir, "maker.json");
  if (!existsSync(f)) return DEFAULT_CUTOFF_MS;
  const v = (JSON.parse(readFileSync(f, "utf8")) as { quoteCutoffMs?: unknown }).quoteCutoffMs;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : DEFAULT_CUTOFF_MS;
}

export async function createOpsSource(env: NodeJS.ProcessEnv = process.env): Promise<OpsSource> {
  const e = { ...env };
  // The report/health units carry no signing key; reads only need the PAT.
  if (!e.AGARA_PRIVATE_KEY) e.AGARA_PRIVATE_KEY = `0x${"0".repeat(63)}1`;
  else if (/^[0-9a-fA-F]{64}$/.test(e.AGARA_PRIVATE_KEY)) e.AGARA_PRIVATE_KEY = `0x${e.AGARA_PRIVATE_KEY}`;
  const xenv = loadExchangeEnv(e);
  // before the adapter exists: its REST client binds the global fetch when it is constructed
  const gap = Number(env.OPS_MIN_REQUEST_MS ?? 0);
  installVenueFetch({ origins: [xenv.venue.baseUrl, xenv.venue.apiUrl], minIntervalMs: Number.isFinite(gap) && gap > 0 ? gap : 0 });
  const configDir = opsConfigDir(env);
  const cutoff = quoteCutoffMs(configDir);
  const venue = new AgaraVenue({ env: xenv, marketsFile: join(configDir, "markets.json"), readOnly: true });
  const fairs = new ReviewedFairs(join(configDir, "fairs.json"));
  let cache: { at: number; p: Promise<OpsMarket[]> } | null = null;
  const managed = (): Promise<OpsMarket[]> => {
    const now = Date.now();
    if (!cache || now - cache.at > MARKETS_TTL_MS) {
      const p = venue.listMarkets() as Promise<OpsMarket[]>;
      cache = { at: now, p };
      p.catch(() => { if (cache?.p === p) cache = null; });
    }
    return cache.p;
  };
  const quotable = async () => (await managed()).filter((m) => m.closeAt === null || Date.now() < m.closeAt - cutoff);
  await managed(); // token -> market map for orders and positions
  const keepUnmanaged = !!env.OPS_ACCOUNT;
  return {
    account: xenv.depositWallet.toLowerCase(),
    fetchRealized: (g, w) => venue.rest.getRealizedPnl(g, w),
    listMarkets: quotable,
    listAllMarkets: managed,
    listOpenOrders: async () => (await venue.listOpenOrders()).filter((o) => keepUnmanaged || !o.marketId.startsWith("unmanaged:")),
    listPositions: () => venue.listPositions(),
    getBook: (id) => venue.getBook(id),
    listFairs: async () => {
      const now = Date.now();
      return (await quotable()).flatMap((m) => {
        const f = fairs.fair(m as Parameters<ReviewedFairs["fair"]>[0], now);
        return f ? [{ marketId: m.id, p: f.p, expiresAt: f.expiresAt, source: f.source, reviewed: true }] : [];
      });
    },
    listTrades: async (sinceMs) =>
      (await venue.rest.listTrades(sinceMs > 0 ? new Date(sinceMs) : null)).map((r) => ({
        ts: Date.parse(String(r.executed_at)),
        notionalUsd: (Number(r.shares_micro) * Number(r.price_micro)) / MICRO / MICRO,
        role: String(r.role ?? "").toLowerCase() === "maker" ? "maker" : String(r.role ?? "").toLowerCase() === "taker" ? "taker" : "unknown",
      })),
    getAccountValue: async () => {
      const s = (await venue.rest.getPortfolioSummary()) as { exchanges?: { exchange?: string; portfolio_value_micro?: string | number | null }[] };
      const row = (s.exchanges ?? []).find((x) => x.exchange === "AGARA" && x.portfolio_value_micro != null);
      return row ? Number(row.portfolio_value_micro) / MICRO : null;
    },
  };
}
