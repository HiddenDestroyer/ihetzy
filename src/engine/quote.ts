// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import type { Book, BookLevel, Fair, Level, Market, Position } from "./types.ts";
import type { Mode } from "./risk.ts";

/** Strategy parameters. Prices in ticks, money in USD. The reward rule is described in docs/AGARA.md ("Liquidity rewards"). */
export interface QuoteParams {
  targetShare: number; // LP reward share to size for (e.g. 0.80 => own score = 4 x everyone else's)
  relaxTicks: number; // growth quotes may sit this far through a FRESH fair (a stale fair gets none)
  minPairMaxThroughTicks: number; // the minimum pair may sit at most this far through fair to stay in the reward band
  maxShares: number; // growth cap per side
  marketCap: number; // worst-case settlement loss per rewarded market, fresh fair
  marketCapNoLp: number; // same, market without rewards
  staleCap: number; // same, fair past its deadline
  heldCap: number; // held worst-case at which the exposure-increasing side is pinned
  fallbackShares: number; // per-side size on markets without rewards
  fallbackHalfWidth: number; // ticks from fair on markets without rewards
  cashBuffer: number; // a market's resting buys never exceed cash - buffer
  // Optional ladder: extra rungs strictly behind the pair. Unset or ladderLevels 0 = off (byte-identical quotes).
  ladderLevels?: number; // extra rungs per side
  ladderStepTicks?: number; // ticks between rungs (default 1)
  ladderShares?: number; // rung size; a rung inside the reward band is raised to the LP minimum
  ladderCap?: number; // USD of worst-case loss per side the rungs may add on top of the pair's cap (market and group)
  ladderBuyMultiple?: number; // extra portfolio resting-buy budget for rungs, x cash (on top of portfolioBuyMultiple)
}

export interface QuoteCtx {
  mode: Mode;
  growthScale: number; // 0..1 portfolio throttle applied to size above the minimum
  cash: number;
  staleDays: number; // 0 when the fair is fresh
  groupRoom: number; // USD of worst-case loss this market may still add within its event group
  ladderScale?: number; // 0..1 portfolio throttle for ladder rungs (default: growthScale)
  // Optional per-side group room (src/mm/group.ts): the bid side's total worst case if NO wins (held position + bid
  // pair) and the ask side's if YES wins may each use this much. Unset = both sides use `groupRoom` (today's rule).
  groupRoomBid?: number;
  groupRoomAsk?: number;
}

export interface QuoteResult {
  levels: Level[];
  /** Resting buy notional this market needs: minimum pair, unscaled growth on top, and ladder rungs (lowest priority). */
  need: { min: number; growth: number; ladder?: number };
  /** Worst-case settlement loss if everything quoted here fills (held position and ladder rungs included), USD. */
  worst: number;
  /** Same, for the pair alone (what sibling markets' group room is computed from, so the ladder never shrinks a pair). */
  worstCore?: number;
  /** The pair's worst case per resolution, held position included: `no` = loss if NO wins (bid side), `yes` = if YES wins. */
  core?: { no: number; yes: number };
  info: Record<string, unknown>;
}

/** Venue LP weight of an order `d` ticks from the midpoint with max spread `v` (d >= v scores 0). */
export const lpWeight = (d: number, v: number): number => (d >= v ? 0 : ((v - Math.max(0, d)) / v) ** 2);

/** Venue per-sample score: two-sided min, or a third of the larger side inside [10c, 90c]. */
export function lpCombine(q1: number, q2: number, mid: number, scale: number): number {
  const lo = Math.min(q1, q2);
  const hi = Math.max(q1, q2);
  return mid >= 0.1 * scale && mid <= 0.9 * scale ? Math.max(lo, hi / 3) : lo;
}

const sideScore = (ls: BookLevel[], mid: number, v: number, min: number, bid: boolean) =>
  ls.reduce((s, l) => s + (l.size >= min ? l.size * lpWeight(bid ? mid - l.price : l.price - mid, v) : 0), 0);

/**
 * Two-sided YES-space quotes for one market.
 *
 * Order of authority:
 *  1. A pair of >= minShares sits inside the reward band on BOTH sides, even through fair
 *     (bounded loss: minShares x distance).
 *  2. Both sides are always quoted; a side that must not grow shrinks, then is pinned at 1c/99c.
 *  3. Size above the minimum targets `targetShare` of the reward pool against the other makers seen in
 *     the foreign book, within fair +/- relax and the dollar caps.
 *
 * `foreign` is the book WITHOUT our own orders, so we never chase our own quotes.
 */
export function buildLevels(m: Market, fair: Fair | null, foreign: Book, pos: Position | undefined, ctx: QuoteCtx, q: QuoteParams): QuoteResult {
  const none = (reason: string): QuoteResult => ({ levels: [], need: { min: 0, growth: 0 }, worst: 0, info: { reason } });
  if (ctx.mode === "stopped") return none("stopped");
  const S = m.priceScale;
  const v = m.lp?.maxSpreadTicks ?? q.fallbackHalfWidth * 2;
  const min = m.lp ? Math.max(10, m.lp.minShares) : q.fallbackShares;
  const fb = foreign.bids[0]?.price;
  const fa = foreign.asks[0]?.price;
  // Joining follows only a foreign level of at least the minimum size: a few shares far from fair must not anchor
  // our price (a 3-share bid at 24c once held our bid 11c under fair). The true tops still bound post-only
  // prices and the scoring midpoint below.
  const jb = foreign.bids.find((l) => l.size >= min)?.price;
  const ja = foreign.asks.find((l) => l.size >= min)?.price;
  // Without a model fair we only follow a real two-sided book (both tops at least minimum size); never quote blind.
  if (!fair && !((foreign.bids[0]?.size ?? 0) >= min && (foreign.asks[0]?.size ?? 0) >= min)) return none("no_fair_no_book");
  const f = fair ? fair.p * S : (fb! + fa!) / 2;
  const stale = ctx.staleDays > 0;
  const relax = fair && !stale ? q.relaxTicks : 0; // growth tolerance through fair
  const through = fair ? q.minPairMaxThroughTicks : 0; // minimum-pair tolerance through fair

  // --- price: join the foreign inside, improve one tick when it is wide, never beyond fair +/- relax ---
  let bid: number;
  let ask: number;
  if (f < m.minTick) (bid = m.minTick), (ask = m.minTick + 1);
  else if (f > m.maxTick) (bid = m.maxTick - 1), (ask = m.maxTick);
  else {
    const wide = jb !== undefined && ja !== undefined && ja - jb >= 3;
    bid = m.lp ? (jb !== undefined ? jb + (wide ? 1 : 0) : Math.floor(f - 1 + 1e-9)) : Math.floor(f - q.fallbackHalfWidth + 1e-9);
    ask = m.lp ? (ja !== undefined ? ja - (wide ? 1 : 0) : Math.ceil(f + 1 - 1e-9)) : Math.ceil(f + q.fallbackHalfWidth - 1e-9);
    bid = Math.min(bid, Math.floor(f + relax + 1e-9));
    ask = Math.max(ask, Math.ceil(f - relax - 1e-9));
  }
  const pinnedTail = f < m.minTick || f > m.maxTick;
  // Post-only: stay one tick from the opposing foreign top; stay on the grid; never locked.
  if (fa !== undefined) bid = Math.min(bid, fa - 1);
  if (fb !== undefined) ask = Math.max(ask, fb + 1);
  bid = Math.min(Math.max(bid, m.minTick), m.maxTick - 1);
  ask = Math.max(Math.min(ask, m.maxTick), m.minTick + 1);
  if (ask <= bid) {
    if (bid + 1 <= m.maxTick && (fb === undefined || bid + 1 > fb)) ask = bid + 1;
    else bid = ask - 1;
  }

  // --- rule 1: both rungs inside the reward band around the projected midpoint ---
  const midOf = (b: number, a: number) => (Math.max(fb ?? -Infinity, b) + Math.min(fa ?? Infinity, a)) / 2;
  let mid = midOf(bid, ask);
  if (m.lp && !pinnedTail) {
    // Bounded: another maker's bait quote (or a wrong fair) can pull the minimum pair at most `through` ticks
    // past fair. Beyond that the side stays at its fair-based price, out of band, and simply does not score.
    const bidCeil = Math.floor(f + through + 1e-9);
    const askFloor = Math.ceil(f - through - 1e-9);
    for (let i = 0; i < 4; i++) {
      if (mid - bid >= v) bid = Math.max(bid, Math.min(Math.floor(mid - v + 1e-9) + 1, ask - 1, bidCeil));
      if (ask - mid >= v) ask = Math.min(ask, Math.max(Math.ceil(mid + v - 1e-9) - 1, bid + 1, askFloor));
      const next = midOf(bid, ask);
      if (next === mid) break;
      mid = next;
    }
  }
  const throughFair = { bid: Math.max(0, bid - f), ask: Math.max(0, f - ask) }; // ticks of negative edge
  const wB = lpWeight(mid - bid, v);
  const wA = lpWeight(ask - mid, v);

  // --- size ---
  const cost = (pos?.costYes ?? 0) + (pos?.costNo ?? 0);
  const heldIfNo = cost - (pos?.no ?? 0); // loss today if the market resolves NO (negative = gain)
  const heldIfYes = cost - (pos?.yes ?? 0);
  const ownCap = !fair ? 0 : stale ? Math.min(q.staleCap, q.heldCap) : m.lp ? q.marketCap : q.marketCapNoLp;
  const cap = Math.min(ownCap, Math.max(0, ctx.groupRoom));
  const sided = ctx.groupRoomBid !== undefined || ctx.groupRoomAsk !== undefined;
  // Not clamped at 0: a negative side room is real when the held position gains on that side (the cap is a total
  // including held), and clamping it would let the side add more than the group allows.
  const capB = sided ? Math.min(ownCap, ctx.groupRoomBid ?? ctx.groupRoom) : cap;
  const capA = sided ? Math.min(ownCap, ctx.groupRoomAsk ?? ctx.groupRoom) : cap;
  const bidPx = bid / S; // cost per share if a bid fills (lost if NO)
  const askPx = (S - ask) / S; // cost per share if an ask fills (lost if YES)
  const roomB = Math.max(0, (capB - heldIfNo) / bidPx);
  const roomA = Math.max(0, (capA - heldIfYes) / askPx);
  // Graduated rule: the exposure-increasing side scales to the minimum as held loss nears heldCap.
  const gradB = Math.min(1, Math.max(0, 1 - Math.max(0, heldIfNo) / q.heldCap));
  const gradA = Math.min(1, Math.max(0, 1 - Math.max(0, heldIfYes) / q.heldCap));

  let wantB = min;
  let wantA = min;
  let rival = 0;
  if (m.lp && fair && ctx.mode === "normal") {
    rival = lpCombine(sideScore(foreign.bids, mid, v, m.lp.minShares, true), sideScore(foreign.asks, mid, v, m.lp.minShares, false), mid, S);
    const target = (q.targetShare / (1 - q.targetShare)) * rival;
    // Growth is only bought where it does not pay through fair beyond the tolerance.
    const okB = wB > 0 && throughFair.bid <= relax;
    const okA = wA > 0 && throughFair.ask <= relax;
    const limB = Math.min(q.maxShares, roomB) * gradB;
    const limA = Math.min(q.maxShares, roomA) * gradA;
    if (okB) wantB = Math.max(min, Math.min(Math.ceil(target / wB), limB));
    if (okA) wantA = Math.max(min, Math.min(Math.ceil(target / wA), limA));
    // If one side cannot reach the target, a single big side scores at 1/3 inside [10c, 90c].
    const score = (b: number, a: number) => lpCombine(b * wB, a * wA, mid, S);
    if (score(wantB, wantA) < target) {
      const altA = okA ? Math.max(wantA, Math.min(Math.ceil((3 * target) / wA), limA)) : wantA;
      const altB = okB ? Math.max(wantB, Math.min(Math.ceil((3 * target) / wB), limB)) : wantB;
      const sA = score(wantB, altA);
      const sB = score(altB, wantA);
      if (Math.max(sA, sB) > score(wantB, wantA)) sA >= sB ? (wantA = altA) : (wantB = altB);
    }
  }
  const minNotional = min * bidPx + min * askPx;
  let growB = wantB - min;
  let growA = wantA - min;
  const growthNotional = growB * bidPx + growA * askPx;
  // Portfolio throttle, then this market's own cash limit (the venue cancels on INSUFFICIENT_COLLATERAL).
  let k = ctx.growthScale;
  const cashRoom = Math.max(0, ctx.cash - q.cashBuffer - minNotional);
  if (growthNotional * k > cashRoom) k = growthNotional > 0 ? cashRoom / growthNotional : 0;
  growB = Math.floor(growB * k);
  growA = Math.floor(growA * k);

  // --- rule 2: a side at its held cap is pinned at the boundary, not withdrawn ---
  const pinB = fair !== null && gradB === 0;
  const pinA = fair !== null && gradA === 0;
  const levels: Level[] = [
    pinB ? { side: "bid", price: m.minTick, size: min } : { side: "bid", price: bid, size: min + growB },
    pinA ? { side: "ask", price: m.maxTick, size: min } : { side: "ask", price: ask, size: min + growA },
  ];
  const sz = (side: "bid" | "ask") => levels.find((l) => l.side === side)!;
  const firstB = (sz("bid").size * sz("bid").price) / S;
  const firstA = (sz("ask").size * (S - sz("ask").price)) / S;
  const worstCore = Math.max(heldIfNo + firstB, heldIfYes + firstA, 0);
  const core = { no: heldIfNo + firstB, yes: heldIfYes + firstA };
  const sidedInfo = sided ? { capB, capA } : {};
  let own = m.lp ? lpCombine(pinB ? 0 : levels[0]!.size * wB, pinA ? 0 : levels[1]!.size * wA, mid, S) : 0;
  const L = Math.max(0, Math.floor(q.ladderLevels ?? 0));
  if (L === 0) {
    const share = own + rival > 0 ? own / (own + rival) : 0;
    return {
      levels,
      need: { min: minNotional, growth: growthNotional },
      worst: worstCore,
      core,
      info: { share, fair: f / S, mid: mid / S, bid, ask, wB, wA, rival, cap, pinB, pinA, throughFair, stale, ...sidedInfo },
    };
  }

  // --- ladder: extra rungs strictly behind the pair, lowest priority (the pair above is never changed by them) ---
  // Skipped without a fair, outside normal mode (fill cooldown, account guards) and on a pinned side; the rung count of
  // a side shrinks with the same held-exposure graduation that shrinks its growth. Per side, the rungs must fit
  // `cap + ladderCap` together with the held position and the pair; then the market's cash and the portfolio's ladder
  // budget. Whatever does not fit is dropped from the outside in.
  const rungs: { l: Level; usd: number; k: number }[] = [];
  const sideWorst = { bid: heldIfNo + firstB, ask: heldIfYes + firstA };
  let ladderNeed = 0;
  if (fair && ctx.mode === "normal") {
    const step = Math.max(1, Math.floor(q.ladderStepTicks ?? 1));
    const base = Math.max(1, Math.floor(q.ladderShares ?? min));
    const lpMin = m.lp ? Math.max(10, m.lp.minShares) : 0;
    const build = (s: "bid" | "ask", pinned: boolean, grad: number) => {
      if (pinned) return;
      const capL = (s === "bid" ? capB : capA) + Math.max(0, q.ladderCap ?? 0);
      const n = Math.min(L, Math.ceil(L * grad - 1e-9));
      let w = sideWorst[s];
      for (let k = 1; k <= n; k++) {
        const price = s === "bid" ? bid - k * step : ask + k * step;
        if (price < m.minTick || price > m.maxTick) break;
        const d = s === "bid" ? mid - price : price - mid;
        const size = m.lp && d < v ? Math.max(base, lpMin) : base;
        const px = s === "bid" ? price / S : (S - price) / S;
        const usd = Math.max(size * px, m.minNotional); // the venue bumps a cheap BUY up to its minimum notional
        if (w + usd > capL + 1e-9) break;
        w += usd;
        rungs.push({ l: { side: s, price, size }, usd, k });
      }
    };
    build("bid", pinB, gradB);
    build("ask", pinA, gradA);
    ladderNeed = rungs.reduce((t, r) => t + r.usd, 0);
  }
  // Cash: this market's resting buys (pair + scaled growth + rungs) stay within cash - buffer; the portfolio throttle
  // gives rungs whatever min + growth leave, plus their own ladderBuyMultiple budget.
  const growthUsed = growB * bidPx + growA * askPx;
  let budget = Math.min(Math.max(0, ctx.cash - q.cashBuffer - minNotional - growthUsed), ladderNeed * Math.min(1, Math.max(0, ctx.ladderScale ?? ctx.growthScale)));
  const stopped = { bid: false, ask: false };
  const extra: Level[] = [];
  rungs.sort((x, y) => x.k - y.k || (x.l.side === "bid" ? -1 : 1)); // innermost first, bid then ask at each depth
  for (const r of rungs) {
    if (stopped[r.l.side]) continue;
    if (r.usd > budget + 1e-9) {
      stopped[r.l.side] = true; // never skip a rung to place one further out
      continue;
    }
    budget -= r.usd;
    extra.push(r.l);
    sideWorst[r.l.side] += r.usd;
  }
  const worst = Math.max(sideWorst.bid, sideWorst.ask, 0);
  if (m.lp) {
    const score = (s: "bid" | "ask") =>
      extra.filter((l) => l.side === s && l.size >= m.lp!.minShares).reduce((t, l) => t + l.size * lpWeight(s === "bid" ? mid - l.price : l.price - mid, v), 0);
    own = lpCombine((pinB ? 0 : levels[0]!.size * wB) + score("bid"), (pinA ? 0 : levels[1]!.size * wA) + score("ask"), mid, S);
  }
  const share = own + rival > 0 ? own / (own + rival) : 0;
  const rungsB = extra.filter((l) => l.side === "bid").length;
  return {
    levels: [...levels, ...extra],
    need: { min: minNotional, growth: growthNotional, ladder: ladderNeed },
    worst,
    worstCore,
    core,
    info: { share, fair: f / S, mid: mid / S, bid, ask, wB, wA, rival, cap, pinB, pinA, throughFair, stale, rungsB, rungsA: extra.length - rungsB, worstCore, ladderNeed, ...sidedInfo },
  };
}
