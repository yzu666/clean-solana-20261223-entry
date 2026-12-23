// Clean Hourly Solana paper bot: breadth-scaled trend rotation on hourly bars.
//
// Protocol: agent-fun/bars-replay/v1. The harness sends a hello, then one
// batch of bars per hour; this bot answers each batch with orders that fill
// at the next bar's open. Paper money only, long only, deterministic: no
// clock, no environment, no randomness, no network.
//
// Strategy, in one paragraph: start half invested equally across the
// universe so an early rally is not missed outright, then every eight bars
// score every symbol by volatility-normalised multi-horizon trend (3/9/18
// bar log returns) plus a small bonus for sitting below its 24-bar high
// (buying a dip inside an intact trend). Only positive scores are held.
// Total exposure is the square of market breadth (the share of symbols
// scoring positive), so a broad sell-off parks most of the account in cash
// while a broad rally is nearly fully invested. Weights favour strong
// scores and calmer symbols, capped at 24% of equity each. A 5% no-trade
// band keeps turnover (and the 15 bps round-trip cost) down, sell proceeds
// queue the matching buys for the next bar because they cannot fund buys in
// the same reply, and a position down 12% from cost is cut between reviews.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACKS = [3, 9, 18];
const VOL_WINDOW = 24;
const DIP_WEIGHT = 0.2;
const REBALANCE_EVERY = 8;
const FIRST_REVIEW = 3;
const INITIAL_EXPOSURE = 0.5;
const MAX_EXPOSURE = 0.99;
const WEIGHT_CAP = 0.24;
const NO_TRADE_BAND = 0.05;
const STOP_LOSS = 0.12;
const MAX_SLIPPAGE_BPS = 2000;

/** Close history per symbol, oldest first, warm-up bars included. */
const closes = new Map<string, number[]>();
/** Target weights whose buys wait for sell proceeds to land. */
let queuedBuys: Map<string, number> | null = null;
let started = false;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function equityUsd(state: BarsState): number {
  return Number(state.equity) / 1e6;
}

function positionUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos) return 0;
  return Number(state.value(symbol, pos.qty)) / 1e6;
}

interface Score {
  symbol: string;
  score: number;
  vol: number;
}

function scoreSymbol(symbol: string): Score | null {
  const h = closes.get(symbol);
  if (!h || h.length < 4) return null;
  const last = h[h.length - 1]!;
  let trend = 0;
  let used = 0;
  for (const look of LOOKBACKS) {
    if (h.length > look) {
      trend += Math.log(last / h[h.length - 1 - look]!) / Math.sqrt(look);
      used++;
    }
  }
  if (used === 0) return null;
  trend /= used;
  let sq = 0;
  let n = 0;
  for (let i = Math.max(1, h.length - VOL_WINDOW); i < h.length; i++) {
    const r = Math.log(h[i]! / h[i - 1]!);
    sq += r * r;
    n++;
  }
  const vol = Math.max(n > 0 ? Math.sqrt(sq / n) : 0.01, 0.002);
  const high24 = Math.max(...h.slice(-VOL_WINDOW));
  const dip = Math.min(1 - last / high24, 0.15);
  return { symbol, score: trend / vol + DIP_WEIGHT * dip * 10, vol };
}

/** Target weights (share of equity) for the next review, or null to hold. */
function targetWeights(state: BarsState): Map<string, number> | null {
  const scored: Score[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = scoreSymbol(symbol);
    if (s) scored.push(s);
  }
  if (scored.length === 0) return null;
  const positive = scored.filter((s) => s.score > 0);
  const breadth = positive.length / state.hello.symbols.length;
  const exposure = MAX_EXPOSURE * breadth * breadth;
  const weights = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) weights.set(symbol, 0);
  if (positive.length === 0 || exposure <= 0) return weights;
  // Raw weight: reward score, penalise volatility; then cap-and-redistribute
  // so the cap never strands exposure the breadth rule asked for.
  const raw = new Map<string, number>();
  for (const s of positive) {
    raw.set(s.symbol, Math.exp(Math.min(s.score, 2)) / Math.sqrt(s.vol / 0.01));
  }
  let remaining = exposure;
  let pool = [...raw.keys()];
  while (pool.length > 0 && remaining > 1e-9) {
    const total = pool.reduce((sum, sym) => sum + raw.get(sym)!, 0);
    const capped = pool.filter((sym) => (remaining * raw.get(sym)!) / total > WEIGHT_CAP);
    if (capped.length === 0) {
      for (const sym of pool) weights.set(sym, (remaining * raw.get(sym)!) / total);
      break;
    }
    for (const sym of capped) {
      weights.set(sym, WEIGHT_CAP);
      remaining -= WEIGHT_CAP;
    }
    pool = pool.filter((sym) => !capped.includes(sym));
  }
  return weights;
}

/**
 * Orders moving current holdings toward target weights. Sells go out now;
 * buys are limited to cash already in hand, and any shortfall is queued
 * for the next bar (sell proceeds cannot fund same-reply buys).
 */
function ordersToward(state: BarsState, targets: Map<string, number>, queueRest: boolean): OrderInput[] {
  const equity = equityUsd(state);
  const orders: OrderInput[] = [];
  const buys: { symbol: string; usd: number }[] = [];
  for (const [symbol, target] of targets) {
    const current = positionUsd(state, symbol);
    const gap = target * equity - current;
    if (Math.abs(gap) < NO_TRADE_BAND * equity && target > 0) continue;
    if (gap < -1) {
      const pos = state.positions.get(symbol);
      if (!pos || current <= 0) continue;
      const fraction = Math.min(1, -gap / current);
      const qty = (pos.qty * BigInt(Math.floor(fraction * 1e6))) / 1000000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (gap > 1) {
      buys.push({ symbol, usd: gap });
    }
  }
  const cashUsd = Number(state.cash) / 1e6;
  const wanted = buys.reduce((sum, b) => sum + b.usd, 0);
  const budget = Math.min(wanted, cashUsd * 0.995);
  if (wanted > budget + 1 && queueRest) queuedBuys = targets;
  for (const buy of buys) {
    const spend = wanted > 0 ? (buy.usd * budget) / wanted : 0;
    if (spend >= 1) {
      orders.push({
        side: 'buy',
        symbol: buy.symbol,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const price = priceOf(state, symbol);
      if (price !== null && price > 0) {
        const h = closes.get(symbol) ?? [];
        h.push(price);
        closes.set(symbol, h);
      }
    }
    if (state.warmingUp) return [];
    const tradable = batch.seq - state.warmupBars;

    // Hard stop between reviews: a broken position leaves immediately.
    const stops: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const value = Number(state.value(symbol, pos.qty));
      if (pos.cost > 0n && value < Number(pos.cost) * (1 - STOP_LOSS)) {
        stops.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (stops.length > 0) return stops;

    if (!started) {
      started = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => priceOf(state, s) !== null);
      if (priced.length === 0) return [];
      const targets = new Map<string, number>();
      for (const { symbol } of state.hello.symbols) {
        targets.set(symbol, priced.includes(symbol) ? INITIAL_EXPOSURE / priced.length : 0);
      }
      return ordersToward(state, targets, false);
    }

    if (queuedBuys !== null) {
      const targets = queuedBuys;
      queuedBuys = null;
      return ordersToward(state, targets, false);
    }

    if (tradable >= FIRST_REVIEW && (tradable - FIRST_REVIEW) % REBALANCE_EVERY === 0) {
      const targets = targetWeights(state);
      if (targets) return ordersToward(state, targets, true);
    }
    return [];
  },
});
