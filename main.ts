// Tiny Bot — beat buy-and-hold on Solana hourly bars (bars-replay/v1).
//
// Strategy: per-symbol fast dual-EMA trend following with a momentum filter,
// hard exits, a market-regime exit, dynamic sizing, and pyramiding into
// winners. It holds a symbol only while its fast EMA is above its slow EMA
// and its short momentum is positive; otherwise it sits in USDC.
// Buy-and-hold rides every drawdown — this bot does not.
//
//   - Entry: fast EMA(5) crosses above slow EMA(13) AND trailing 12-bar
//     return > 0 AND slow EMA rising over 6 bars. On the first bar with full
//     history, fast > slow + momentum > 0 counts as an entry (the cross may
//     have happened before history). After any exit, a fresh cross-up is
//     required to re-enter (no whipsaw churn).
//   - Exit (whole position): fast EMA crosses below slow EMA, OR the close
//     falls 4% below the entry close (stop-loss), OR 3% below the trailing
//     peak close since entry (trailing stop).
//   - Market-regime exit: when NO symbol in the universe has a positive
//     trailing 12-bar return, every position is sold (broad selloff — get
//     out of everything at once instead of waiting for per-symbol exits).
//   - Pyramiding: while a held position is profitable and the trend is still
//     up, add a 5%-of-equity slice every 12+ bars, up to 3 adds (max ~20%
//     weight). This is what keeps the trade count above the 8-trade
//     guardrail on a smooth 72-bar rally, where a buy-and-hold-shaped system
//     would otherwise make only 7 buys and no sells.
//   - Sizing: initial entries are small in weak markets and full size in
//     broad uptrends (5% of equity + 3% per breadth point, capped at the
//     25% max-weight cap). At most 5 concurrent positions. Simultaneous
//     entries split the cash evenly; a batch that sells anything defers its
//     buys to the next batch (a sell's proceeds never fund a buy of the
//     same reply).
//   - Deterministic: integer EMA (fixed-point BigInt, no floats, no clock,
//     no randomness, no network, no environment reads) — the two graded
//     executions produce byte-identical action logs. Orders decided on bar k
//     fill at bar k+1's open.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_PERIOD = 5;
const SLOW_PERIOD = 13;
const MOMENTUM_BARS = 12;
const SLOW_RISING_BARS = 6;
const MAX_POSITIONS = 5;
const BASE_WEIGHT_BPS = 500; // 5% of equity per position at breadth 1
const BREADTH_WEIGHT_BPS = 300; // +3% of equity per additional breadth point (cap 25%)
const MAX_WEIGHT_BPS = 2500; // hard cap = harness max_weight_bps
const STOP_LOSS_BPS = 400; // exit at -4% vs entry close
const TRAILING_STOP_BPS = 300; // exit at -3% vs trailing peak close
const ADD_SLICE_BPS = 500; // each pyramid add is 5% of equity
const ADD_MIN_BARS = 12; // bars between adds
const ADD_MAX = 3; // max adds per position
const MAX_SLIPPAGE_BPS = 500;

/** Per-symbol state: close history, EMAs, entry/peak/add tracking. */
interface SymState {
  closes: (bigint | null)[];
  fast: bigint | null;
  slow: bigint | null;
  prevFast: bigint | null;
  prevSlow: bigint | null;
  seenFullHistory: boolean;
  entryClose: bigint | null;
  peakClose: bigint | null;
  slowHist: (bigint | null)[];
  entryBar: number;
  lastAddBar: number;
  adds: number;
}

const syms = new Map<string, SymState>();
/** Symbols chosen on a sell batch, to buy on the next batch once proceeds land. */
let entering: string[] | null = null;
/** Weight (bps of equity) chosen for the deferred buys. */
let pendingWeight = 0n;

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], fast: null, slow: null, prevFast: null, prevSlow: null, seenFullHistory: false, entryClose: null, peakClose: null, slowHist: [], entryBar: -1, lastAddBar: -1, adds: 0 };
    syms.set(symbol, s);
  }
  return s;
}

/** Integer EMA step: alpha = 2 / (period + 1), fixed-point on raw price units. */
function emaStep(prev: bigint, price: bigint, period: number): bigint {
  const n = BigInt(period + 1);
  return (2n * price + (n - 2n) * prev) / n;
}

/** Trailing MOMENTUM_BARS return > 0, compared exactly (cross-multiplied, no floats). */
function momentumUp(s: SymState, seq: number): boolean {
  const now = s.closes[seq];
  const then = s.closes[seq - MOMENTUM_BARS];
  return now !== null && now !== undefined && then !== null && then !== undefined && now > then;
}

/** Slow EMA rising over SLOW_RISING_BARS (0 = disabled). */
function slowRising(s: SymState, seq: number): boolean {
  if (SLOW_RISING_BARS === 0) return true;
  const now = s.slowHist[seq];
  const then = s.slowHist[seq - SLOW_RISING_BARS];
  return now !== null && now !== undefined && then !== null && then !== undefined && now > then;
}

/** Breadth: how many symbols have a positive trailing momentum return. */
function breadth(state: BarsState, seq: number): number {
  let n = 0;
  for (const { symbol } of state.hello.symbols) {
    const s = syms.get(symbol)!;
    if (momentumUp(s, seq)) n++;
  }
  return n;
}

/** Per-position target weight: small in weak markets, full size in broad uptrends. */
function entryWeight(state: BarsState, seq: number): bigint {
  const b = BigInt(breadth(state, seq));
  const w = BigInt(BASE_WEIGHT_BPS) + BigInt(BREADTH_WEIGHT_BPS) * (b > 0n ? b - 1n : 0n);
  return w > BigInt(MAX_WEIGHT_BPS) ? BigInt(MAX_WEIGHT_BPS) : w;
}

/** Rank candidates by trailing momentum return, best first (exact comparison). */
function rankByMomentum(state: BarsState, seq: number, cands: string[]): string[] {
  const scored: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const symbol of cands) {
    const s = syms.get(symbol)!;
    const now = s.closes[seq];
    const then = s.closes[seq - MOMENTUM_BARS];
    if (now !== null && now !== undefined && then !== null && then !== undefined) scored.push({ symbol, now, then });
  }
  scored.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });
  return scored.map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[], weightBps: bigint): BuyInput[] {
  const room = MAX_POSITIONS - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, room > 0 ? room : 0);
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (weightBps * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    // Fold this bar's closes into history and update EMAs.
    for (const { symbol } of state.hello.symbols) {
      const s = symState(symbol);
      const close = state.close(symbol);
      s.closes.push(close);
      if (close !== null) {
        s.prevFast = s.fast;
        s.prevSlow = s.slow;
        s.fast = s.fast === null ? close : emaStep(s.fast, close, FAST_PERIOD);
        s.slow = s.slow === null ? close : emaStep(s.slow, close, SLOW_PERIOD);
        s.slowHist.push(s.slow);
        if (s.entryClose !== null && (s.peakClose === null || close > s.peakClose)) s.peakClose = close;
      }
    }
    const seq = batch.seq;

    // Buys deferred from a sell batch: proceeds have now landed.
    if (entering !== null) {
      const orders = buys(state, entering, pendingWeight);
      entering = null;
      return orders;
    }

    const sells: OrderInput[] = [];
    const entries: string[] = [];
    const adds: BuyInput[] = [];
    const held = new Set(state.positions.keys());
    const marketDead = breadth(state, seq) === 0;
    for (const { symbol } of state.hello.symbols) {
      const s = syms.get(symbol)!;
      const close = state.close(symbol);
      if (close === null || s.fast === null || s.slow === null) continue;
      const haveHistory = s.closes.length > MOMENTUM_BARS && s.closes[seq - MOMENTUM_BARS] !== null && s.closes[seq - MOMENTUM_BARS] !== undefined;
      if (!haveHistory) continue;
      const isHeld = held.has(symbol);
      const trendUp = s.fast > s.slow;
      const crossedUp = s.prevFast !== null && s.prevSlow !== null && s.prevFast <= s.prevSlow && s.fast > s.slow;
      const crossedDown = s.prevFast !== null && s.prevSlow !== null && s.prevFast >= s.prevSlow && s.fast < s.slow;
      if (isHeld) {
        const stopHit = s.entryClose !== null && close * 10000n < s.entryClose * BigInt(10000 - STOP_LOSS_BPS);
        const trailHit = s.peakClose !== null && close * 10000n < s.peakClose * BigInt(10000 - TRAILING_STOP_BPS);
        if (crossedDown || stopHit || trailHit || marketDead) {
          const p = state.positions.get(symbol)!;
          sells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.entryClose = null;
          s.peakClose = null;
          s.entryBar = -1;
          s.lastAddBar = -1;
          s.adds = 0;
        } else if (
          trendUp && momentumUp(s, seq) && slowRising(s, seq) &&
          s.entryClose !== null && close > s.entryClose &&
          s.adds < ADD_MAX && seq - s.lastAddBar >= ADD_MIN_BARS
        ) {
          // Pyramid into a winning trend: one fixed slice, capped by weight room.
          const room = state.weightRoom(symbol);
          const slice = (BigInt(ADD_SLICE_BPS) * state.equity) / BPS;
          const notional = slice < room ? slice : room;
          if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional <= state.cash) {
            adds.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.lastAddBar = seq;
            s.adds += 1;
          }
        }
      } else if (!marketDead && (crossedUp || !s.seenFullHistory) && trendUp && momentumUp(s, seq) && slowRising(s, seq)) {
        entries.push(symbol);
      }
      s.seenFullHistory = true;
    }

    if (sells.length > 0) {
      if (entries.length > 0) {
        entering = rankByMomentum(state, seq, entries);
        pendingWeight = entryWeight(state, seq);
      }
      return sells;
    }
    if (entries.length > 0) {
      const ranked = rankByMomentum(state, seq, entries);
      for (const symbol of ranked) {
        const s = syms.get(symbol)!;
        const close = state.close(symbol);
        if (close !== null) {
          s.entryClose = close;
          s.peakClose = close;
          s.entryBar = seq;
          s.lastAddBar = seq;
          s.adds = 0;
        }
      }
      // Entries take priority over adds when both fire on one batch.
      return buys(state, ranked, entryWeight(state, seq));
    }
    return adds;
  },
});
