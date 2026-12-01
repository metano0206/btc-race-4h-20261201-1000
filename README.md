# Tide Rider 4h

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/metano0206/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/metano0206/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A long-biased, legged-execution trading bot for the make.fun BTC 4-hour
race ([`btc-race-4h-20261201-1000`](https://make.fun/bounty/btc-race-4h-20261201-1000)):
it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars.

- No prediction: one-minute cbBTC is close to a random walk with a small
  upward drift (+290 bps over the dev window) and no exploitable momentum
  at any horizon, so the bot stays long and captures the drift instead of
  chasing signals that lose to whipsaw and fees.
- Builds and unwinds its position in $100 legs, one per bar, to keep pool
  price impact small; a $50-leg split was tested and came out slightly
  worse on this window, so the $100 leg stays.
- Paces its activity so the race window clears the 20-trade bar, and
  unwinds one leg a bar over the last twelve bars.
- A drawdown halt (equity down 20% from its peak) sells everything and stops.

Entry point: `main.ts` (Node 22, TypeScript via type stripping).
The SDK shim under `vendor/` is a byte-for-byte copy of the kit's
`sdk/makefun-bars.ts`.

Dev window (grade-local, process driver): net PnL **+$27.40**, 26 trades,
win rate 100%, max drawdown 3.32%, deterministic across two runs
(action log byte-identical).
