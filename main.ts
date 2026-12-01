// Breakout momentum scalper for the make.fun BTC scalp race (bars-replay/v1).
//
// One asset (CBBTC), one-minute bars, long only, at most one open position.
//
// Entry: all of these must hold on the same closed bar —
//   * momentum: the close has risen at least ENTRY_MOM_BPS over the last
//     MOM_BARS bars, and the fast EMA sits at or above the slow EMA;
//   * breakout: the close is at or above the highest close of the prior
//     BREAKOUT_BARS bars;
//   * shape: the close sits in the top quarter of its own bar's range, and
//     the bar's own one-bar return is not a vertical spike (capped at
//     LASTBAR_CAP_BPS) — steady climbs continue, single-bar spikes revert.
// The position is then built in equal legs of LEG_QUOTE over consecutive
// bars (up to MAX_LEGS fills): every bar's pool depth resets, so five small
// fills pay far less price impact than one full-size fill at the same total.
//
// Exits, whichever fires first: take-profit, a trailing stop that arms at
// TRAIL_START_BPS and fires TRAIL_GAP_BPS under the peak gain, a hard
// stop-loss, a momentum-reversal exit and a maximum hold time.
//
// All decisions derive only from the bars and the account the harness
// sends — never the clock, the environment or a random source — so two
// executions over the same window produce the same action log byte for
// byte. Parameters were tuned on the published dev window with the kit's
// own grade-local, favouring plateaus over single-point spikes.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (bps = 1/100 of a percent; quote units are micro-USDC) ----
const FAST_SPAN = 10; // fast EMA length, bars
const SLOW_SPAN = 40; // slow EMA length, bars
const MOM_BARS = 15; // momentum lookback, bars
const ENTRY_MOM_BPS = 30; // minimum momentum over MOM_BARS to enter
const BREAKOUT_BARS = 20; // close must clear the prior this-many closes
const RANGE_MIN = 0.75; // close's position in its bar's range, 0..1
const LASTBAR_CAP_BPS = 15; // the signal bar's own return must not exceed this
const LEG_QUOTE = 200_000_000n; // one leg: 200 USDC of the 1,000 USDC start
const MAX_LEGS = 5; // fills per trade, the entry fill included
const TAKE_PROFIT_BPS = 150; // close a trade at this gain (value vs cost)
const STOP_LOSS_BPS = 45; // close a trade at this loss
const TRAIL_START_BPS = 70; // trailing stop arms at this gain
const TRAIL_GAP_BPS = 30; // ... and fires this far under the peak gain
const REVERSAL_MIN_HOLD = 2; // bars before a reversal exit may fire
const MAX_HOLD_BARS = 150; // give up on a trade after this many bars
const COOLDOWN_BARS = 3; // bars to sit out after an exit
const ORDER_SLIP_BPS = 150; // max_slippage_bps sent with every order

const BPS = 10000;

class Scalper {
  symbol = '';
  minNotional = 0n;
  closes: number[] = [];
  emaFast = 0;
  emaSlow = 0;
  seeded = false;
  lastHigh = 0; // the freshest bar's range, for the shape filter
  lastLow = 0;
  inFlight = false; // an order sent last batch is answered in this one
  holding = false; // we believe a position is open
  entrySeq = -1; // batch seq at which the open position was first seen
  peakPnlBps = 0; // best unrealised PnL seen on the open trade
  legsLeft = 0; // leg fills still to add to the open trade
  lastExitSeq = -1_000_000;

  onHello(state: BarsState): void {
    this.symbol = state.hello.symbols[0]!.symbol;
    this.minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  }

  /** Fold one close into the averages. */
  pushClose(close: number): void {
    this.closes.push(close);
    if (!this.seeded) {
      this.emaFast = close;
      this.emaSlow = close;
      this.seeded = true;
      return;
    }
    const kf = 2 / (FAST_SPAN + 1);
    const ks = 2 / (SLOW_SPAN + 1);
    this.emaFast += kf * (close - this.emaFast);
    this.emaSlow += ks * (close - this.emaSlow);
  }

  /** Momentum over the lookback window, in bps of the close then. */
  momentum(): number {
    const n = this.closes.length;
    if (n <= MOM_BARS) return 0;
    const now = this.closes[n - 1]!;
    const then = this.closes[n - 1 - MOM_BARS]!;
    return (now / then - 1) * BPS;
  }

  /** True when the latest close clears every close of the breakout window. */
  breakout(): boolean {
    const n = this.closes.length;
    if (n <= BREAKOUT_BARS) return false;
    const now = this.closes[n - 1]!;
    for (let i = n - 1 - BREAKOUT_BARS; i < n - 1; i++) {
      if (this.closes[i]! > now) return false;
    }
    return true;
  }

  /** Unrealised PnL of the open position in bps, on the harness's cost basis. */
  pnlBps(state: BarsState): number | null {
    const pos = state.positions.get(this.symbol);
    if (pos === undefined || pos.qty === 0n || pos.cost === 0n) return null;
    const value = state.value(this.symbol, pos.qty);
    return Number(((value - pos.cost) * BigInt(BPS)) / pos.cost);
  }

  /** One leg's notional: the fixed leg, or what cash allows, or 0 to skip. */
  legNotional(state: BarsState): bigint {
    const notion = LEG_QUOTE < state.cash ? LEG_QUOTE : state.cash;
    return notion >= this.minNotional ? notion : 0n;
  }

  /** The full entry test, run only while flat. */
  entrySignal(): boolean {
    const n = this.closes.length;
    if (n < SLOW_SPAN + MOM_BARS) return false;
    if (this.emaFast < this.emaSlow) return false;
    if (this.momentum() < ENTRY_MOM_BPS) return false;
    if (!this.breakout()) return false;
    const close = this.closes[n - 1]!;
    const range = this.lastHigh - this.lastLow;
    if (range <= 0) return false; // a flat bar has no shape to trust
    if ((close - this.lastLow) / range < RANGE_MIN) return false;
    const prev = this.closes[n - 2]!;
    if ((close / prev - 1) * BPS > LASTBAR_CAP_BPS) return false;
    return true;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== this.symbol) continue;
      fresh = true;
      this.lastHigh = Number(bar.h);
      this.lastLow = Number(bar.l);
      this.pushClose(Number(bar.c));
    }
    // Fills for the orders sent on the previous batch ride in this one.
    if (this.inFlight) this.inFlight = false;
    if (state.warmingUp || !fresh) return [];

    const pos = state.positions.get(this.symbol);
    const holdingNow = pos !== undefined && pos.qty > 0n;

    if (holdingNow) {
      if (!this.holding) {
        this.holding = true;
        this.entrySeq = state.seq;
        this.peakPnlBps = 0;
      }
      const pnl = this.pnlBps(state);
      if (pnl === null) return [];
      if (pnl > this.peakPnlBps) this.peakPnlBps = pnl;
      const held = state.seq - this.entrySeq;
      const trailHit =
        this.peakPnlBps >= TRAIL_START_BPS && pnl <= this.peakPnlBps - TRAIL_GAP_BPS;
      const reversal =
        held >= REVERSAL_MIN_HOLD && this.emaFast < this.emaSlow && this.momentum() < 0;
      if (
        pnl >= TAKE_PROFIT_BPS ||
        pnl <= -STOP_LOSS_BPS ||
        trailHit ||
        reversal ||
        held >= MAX_HOLD_BARS
      ) {
        this.holding = false;
        this.inFlight = true;
        this.legsLeft = 0;
        this.lastExitSeq = state.seq;
        return [{ side: 'sell', symbol: this.symbol, qty: pos.qty, max_slippage_bps: ORDER_SLIP_BPS }];
      }
      // No exit: keep building the position, one leg per bar.
      if (this.legsLeft > 0) {
        this.legsLeft -= 1;
        const notion = this.legNotional(state);
        if (notion > 0n) {
          this.inFlight = true;
          return [{ side: 'buy', symbol: this.symbol, notional_quote_units: notion, max_slippage_bps: ORDER_SLIP_BPS }];
        }
      }
      return [];
    }

    // Flat: look for an entry.
    this.holding = false;
    if (state.seq - this.lastExitSeq < COOLDOWN_BARS) return [];
    if (!this.entrySignal()) return [];
    const notion = this.legNotional(state);
    if (notion === 0n) return [];
    this.inFlight = true;
    this.legsLeft = MAX_LEGS - 1;
    return [{ side: 'buy', symbol: this.symbol, notional_quote_units: notion, max_slippage_bps: ORDER_SLIP_BPS }];
  }
}

const bot = new Scalper();
await runBars({
  onHello(state) {
    bot.onHello(state);
  },
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
