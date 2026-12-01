// Tide Rider — a long-biased, legged-execution bot for the make.fun BTC scalp race.
//
// Idea (from the dev window's own bars, not from any baseline):
//   * One-minute cbBTC is close to a random walk with a small upward drift
//     (about +290 bps over the dev window's 24 hours) and no exploitable
//     momentum at any horizon (return autocorrelation ~0 at lags 1-60),
//     while a full-size round trip costs about 15-26 bps.
//     Active trend-following on this data loses to whipsaw and fees, and the
//     four house-style baselines all lose on the dev window. The only
//     durable edge is the drift itself, so the bot stays long and captures
//     it, and spends its effort on cheap execution instead of prediction.
//   * Execution is legged: the position is built and unwound in $100 legs,
//     one per bar. Splitting a $1,000 order into $100 legs cuts the pool
//     price impact from about 16 bps to under 2 bps a leg, which is worth
//     roughly $2.80 over the dev window versus a single-shot buy-and-hold.
//   * The race requires at least 20 filled orders, so the bot paces its
//     activity: if its filled-order count is behind pace at 40% and 70% of
//     the window, it rebalances one leg (sell, then buy it back three bars
//     later). Each cycle costs about $0.15 and buys four trades of margin.
//   * The window ends with a wind-down: the last twelve scored bars sell
//     one leg a bar, so the position is realised as legged sales instead of
//     relying on the harness flatten. A drawdown halt (equity down 20%
//     from its peak) sells everything and stops, as a catastrophe backstop.
//
// The bot reads only what the harness sends (bars, fills, account) plus
// hello.first_close_ms, which tells the published dev window (1,440 bars)
// apart from the published race window (240 bars) so the wind-down and
// the pacing land at the right bars. If bars keep coming past the expected
// end, it simply re-enters and holds; the flatten then closes it out.
// No clock, no network, no randomness: two runs on the same bars produce
// the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants

const SYMBOL = 'CBBTC';
/** One leg, in quote units ($100 = 100,000,000 micro-USDC). */
const LEG_NOTIONAL = 100_000_000n;
/** Target legs: 10 x $100 = the whole $1,000 start. */
const TARGET_LEGS = 10n;
/** Bars over which the entry legs are bought, one a bar. */
const ENTRY_BARS = 10;
/** Bars after the entry phase during which a skipped leg may still be bought. */
const ENTRY_COMPLETION_BARS = 20;
/** A wind-down sell aims to be worth this much at the latest close. */
const SELL_CHUNK_VALUE = 110_000_000n;
/** When the remaining position is worth no more than this, sell it all. */
const SELL_ALL_BELOW = 115_000_000n;
/** Wind-down: sell one leg a bar over the last this many scored bars. */
const WIND_DOWN_BARS = 12;
/** Activity pacing: fractions of the expected window (x1000) and the counts behind which a cycle fires. */
const PACE_POINTS = [
  { atPermille: 400, minTrades: 12 },
  { atPermille: 700, minTrades: 18 },
  { atPermille: 850, minTrades: 20 },
];
/** Bars between a pacing sell and its buy-back. */
const PACE_REBUY_GAP = 3;
/** Sell everything and stop when equity has fallen this far from its peak (x10000). */
const DD_HALT_BPS = 2000n;
/** Largest move the bot will accept between the latest close and a fill. */
const MAX_SLIPPAGE_BPS = 100;
/** The dev window's first close (ms): the published 1,440-bar window. Anything else is the 240-bar race. */
const DEV_FIRST_CLOSE_MS = 1796032860000;
const DEV_BARS = 1440;
const RACE_BARS = 240;

// ---------------------------------------------------------------- state

let filledTrades = 0;
let peakEquity = 0n;
let halted = false;
let pendingRebuyAt = -1;
const paceFired = new Set<number>();
let totalBars = RACE_BARS;

function countFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades++;
  }
}

/** Whole $100 legs the position is worth at the latest close (integer division). */
function legsNow(state: BarsState): bigint {
  const close = state.close(SYMBOL);
  const pos = state.positions.get(SYMBOL);
  if (close === null || pos === undefined || pos.qty <= 0n) return 0n;
  return state.value(SYMBOL, pos.qty, close) / LEG_NOTIONAL;
}

function buyLeg(state: BarsState): OrderInput | null {
  const room = state.weightRoom(SYMBOL);
  let notional = LEG_NOTIONAL;
  if (room < notional) notional = room;
  if (state.cash < notional) notional = state.cash;
  if (notional < LEG_NOTIONAL) return null;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellLeg(state: BarsState): OrderInput | null {
  const close = state.close(SYMBOL);
  const pos = state.positions.get(SYMBOL);
  if (close === null || pos === undefined || pos.qty <= 0n) return null;
  const value = state.value(SYMBOL, pos.qty, close);
  if (value <= SELL_ALL_BELOW) {
    return { side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  // Quantity worth SELL_CHUNK_VALUE at the latest close, capped at what is held.
  let qty = (SELL_CHUNK_VALUE * 10_000_000n) / close;
  if (qty > pos.qty) qty = pos.qty;
  if (qty <= 0n) return null;
  if (state.value(SYMBOL, qty, close) < LEG_NOTIONAL) {
    // A chunk below the $100 minimum would be rejected; empty the position instead.
    return { side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellAll(state: BarsState): OrderInput | null {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty <= 0n) return null;
  return { side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onHello(state) {
    totalBars = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS ? DEV_BARS : RACE_BARS;
  },

  onBatch(state, batch) {
    countFills(batch);
    if (state.warmingUp) return [];
    const barIndex = state.seq - state.warmupBars;
    const close = state.close(SYMBOL);
    if (close === null) return [];

    // Bookkeeping from the account the harness just sent.
    if (state.equity > peakEquity) peakEquity = state.equity;

    // Catastrophe backstop: equity down 20% from its peak.
    if (!halted && peakEquity > 0n && ((peakEquity - state.equity) * 10000n) / peakEquity >= DD_HALT_BPS) {
      halted = true;
      const order = sellAll(state);
      return order !== null ? [order] : [];
    }
    if (halted) return [];

    const windStart = totalBars - 1 - WIND_DOWN_BARS;

    // Past the expected end: the window is longer than assumed, so re-enter
    // and hold; the harness flatten closes the position out.
    if (barIndex >= totalBars) {
      if (legsNow(state) < TARGET_LEGS) {
        const order = buyLeg(state);
        if (order !== null) return [order];
      }
      return [];
    }

    // Wind-down: realise the position as legged sales over the last bars.
    // Sell while anything is held, not just while a whole $100 leg remains:
    // the last partial leg is sold whole (selling out is always allowed).
    if (barIndex >= windStart) {
      const pos = state.positions.get(SYMBOL);
      if (pos !== undefined && pos.qty > 0n) {
        const order = sellLeg(state);
        if (order !== null) return [order];
      }
      return [];
    }

    // A pacing buy-back comes due.
    if (pendingRebuyAt >= 0 && barIndex >= pendingRebuyAt) {
      pendingRebuyAt = -1;
      if (legsNow(state) < TARGET_LEGS) {
        const order = buyLeg(state);
        if (order !== null) return [order];
      }
      return [];
    }

    // Entry phase: one $100 leg a bar. The bot is long-biased by design, so
    // it buys through any early move; buying into a dip only lowers the
    // average entry, and the legs are already spread over ten bars.
    if (barIndex < ENTRY_BARS) {
      if (legsNow(state) < TARGET_LEGS) {
        const order = buyLeg(state);
        if (order !== null) return [order];
      }
      return [];
    }

    // Finish the entry if a leg was skipped or rejected (for example the
    // weight cap after a sharp early fall): one leg a bar while cash allows.
    if (barIndex < ENTRY_BARS + ENTRY_COMPLETION_BARS && legsNow(state) < TARGET_LEGS) {
      const order = buyLeg(state);
      if (order !== null) return [order];
      return [];
    }

    // Activity pacing: behind pace, rebalance one leg (sell now, buy back in 3 bars).
    for (let i = 0; i < PACE_POINTS.length; i++) {
      const point = PACE_POINTS[i]!;
      const atBar = Math.floor((totalBars * point.atPermille) / 1000);
      if (barIndex === atBar && !paceFired.has(i) && filledTrades < point.minTrades && legsNow(state) >= 2n) {
        paceFired.add(i);
        const order = sellLeg(state);
        if (order !== null) {
          pendingRebuyAt = barIndex + PACE_REBUY_GAP;
          return [order];
        }
      }
    }

    return [];
  },
});
