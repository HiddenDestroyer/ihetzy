// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Apply reviewed fair values to config/fairs.json. The running maker re-reads that file within
// seconds, so a refresh needs no restart.
//
//   node src/ops/apply-fairs.ts refresh.json [more.json ...] [--dry-run] [--allow-large-move] [--dir=config]
//   --dir=<folder under the repo> picks the config folder (default config)
//
// Each input file is one object or an array of objects:
//   bucket event:  { event_slug, buckets: { "<question>": p, ... }, asOf, validUntil?, rationale, sourceUrls }
//   single market: { event_slug, probability, asOf, validUntil?, rationale, sourceUrls }
// A bucket refresh must name every bucket of the event and sum to 1. The new deadline is the
// earliest of validUntil, asOf + MAX_AGE_DAYS and the market's quote_until.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MAX_AGE_DAYS = 7;
const MAX_MOVE = 0.25; // a larger jump than this needs --allow-large-move

interface MarketRow { condition_id: string; event_slug: string; question: string; quote_until: string | null } // null: quoted to the venue's end
interface Refresh {
  event_slug: string;
  probability?: number;
  buckets?: Record<string, number>;
  asOf: string;
  validUntil?: string;
  rationale: string;
  sourceUrls?: string[];
}
interface FairRow { probability: number; asOf?: string; [k: string]: unknown }

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

export function applyRefresh(
  fairs: Record<string, FairRow>, markets: MarketRow[], r: Refresh, opts: { now: number; allowLargeMove?: boolean },
): string[] {
  const rows = markets.filter((m) => m.event_slug === r.event_slug);
  if (!rows.length) throw new Error(`no market for event ${r.event_slug}`);
  const asOf = Date.parse(r.asOf);
  if (!Number.isFinite(asOf) || asOf > opts.now + 60_000) throw new Error(`${r.event_slug}: bad asOf`);
  if (!r.rationale?.trim()) throw new Error(`${r.event_slug}: rationale is required`);

  const want = new Map<string, number>();
  if (r.buckets) {
    for (const m of rows) {
      if (!(m.question in r.buckets)) throw new Error(`${r.event_slug}: bucket "${m.question}" missing`);
      want.set(m.condition_id, r.buckets[m.question]);
    }
    if (Object.keys(r.buckets).length !== rows.length) throw new Error(`${r.event_slug}: unknown bucket name`);
    const sum = [...want.values()].reduce((a, b) => a + b, 0);
    if (Math.abs(sum - 1) > 0.005) throw new Error(`${r.event_slug}: buckets sum to ${sum.toFixed(4)}, not 1`);
  } else {
    if (rows.length !== 1) throw new Error(`${r.event_slug}: has ${rows.length} markets, give buckets`);
    want.set(rows[0].condition_id, r.probability as number);
  }

  const changes: string[] = [];
  for (const m of rows) {
    const p = Number(want.get(m.condition_id));
    if (!(p >= 0.005 && p <= 0.995)) throw new Error(`${r.event_slug} "${m.question}": ${p} is outside 0.005..0.995`);
    const old = fairs[m.condition_id];
    if (old && Math.abs(old.probability - p) > MAX_MOVE && !opts.allowLargeMove) {
      throw new Error(`${r.event_slug} "${m.question}": moves ${old.probability} -> ${p}; pass --allow-large-move if intended`);
    }
    const requested = r.validUntil ? Date.parse(r.validUntil) : Infinity;
    if (Number.isNaN(requested)) throw new Error(`${r.event_slug}: bad validUntil`);
    const deadline = Math.min(requested, asOf + MAX_AGE_DAYS * 86_400_000, m.quote_until ? Date.parse(m.quote_until) : Infinity);
    if (deadline <= opts.now) throw new Error(`${r.event_slug}: new deadline ${iso(deadline)} is already past`);
    fairs[m.condition_id] = {
      ...old,
      event_slug: m.event_slug, question: m.question,
      probability: Number(p.toFixed(4)), asOf: iso(asOf),
      validUntil: iso(deadline), effective_deadline: iso(deadline),
      refreshPolicy: "reviewed", fresh_at_snapshot: true,
      rationale: r.rationale.trim(), sourceUrls: r.sourceUrls ?? [],
      provenance: `apply-fairs ${iso(opts.now)}`,
    };
    changes.push(`${m.question.slice(0, 60)}: ${old ? old.probability : "new"} -> ${p.toFixed(4)} until ${iso(deadline)}`);
  }
  return changes;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const files = args.filter((a) => !a.startsWith("--"));
  const dir = (args.find((a) => a.startsWith("--dir=")) ?? "--dir=config").slice(6).replace(/\/+$/, "");
  if (!/^config(\/[a-z0-9_-]+)?$/.test(dir)) { console.error("--dir must be config or config/<name>"); process.exit(64); }
  if (!files.length) { console.error("usage: node src/ops/apply-fairs.ts refresh.json [...] [--dry-run] [--allow-large-move]"); process.exit(64); }
  const at = (rel: string) => fileURLToPath(new URL(`../../${dir}/${rel}`, import.meta.url));
  const doc = JSON.parse(readFileSync(at("fairs.json"), "utf8")) as { fairs: Record<string, FairRow> };
  const markets = (JSON.parse(readFileSync(at("markets.json"), "utf8")) as { markets: MarketRow[] }).markets;
  const now = Date.now();
  try {
    for (const f of files) {
      const body = JSON.parse(readFileSync(f, "utf8")) as Refresh | Refresh[];
      for (const r of Array.isArray(body) ? body : [body]) {
        for (const line of applyRefresh(doc.fairs, markets, r, { now, allowLargeMove: args.includes("--allow-large-move") })) console.log(line);
      }
    }
  } catch (e) {
    console.error(`nothing written: ${(e as Error).message}`);
    process.exit(2);
  }
  if (args.includes("--dry-run")) { console.log("dry run: nothing written"); process.exit(0); }
  const tmp = `${at("fairs.json")}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  renameSync(tmp, at("fairs.json"));
  console.log(`written ${dir}/fairs.json`);
}
