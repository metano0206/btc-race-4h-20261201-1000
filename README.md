# BTC Scalp Race — momentum scalper

Entry for the make.fun bounty
[btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000):
a scalp race on 1-minute bars of Coinbase Wrapped BTC (CBBTC) against USDC,
$1,000 of paper money, long only, ranked by net PnL on a live 4-hour window.

## Strategy

One asset, at most one open position. A trade starts only when a closed bar
shows all of these at once: momentum of at least 30 bps over the last 15
bars with the fast EMA (10) at or above the slow EMA (40); a breakout — the
close at or above the highest close of the prior 20 bars; and a clean bar
shape — the close in the top quarter of its own bar's range, with the bar's
own return no more than 15 bps, so steady climbs are bought and single-bar
spikes are not.

The position is built in five legs of 200 USDC on consecutive bars: every
bar's pool depth resets, so five small fills pay far less price impact than
one 1,000 USDC fill at the same total. Every trade is then closed by
whichever fires first: take-profit at +150 bps over the cost basis, a
trailing stop armed at +70 bps and firing 30 bps under the peak gain, a
stop-loss at −45 bps, a momentum-reversal exit, or a 150-bar maximum hold.

Parameters were tuned on the published dev window with the kit's own
grade-local, checking each main parameter over several values and favouring
plateaus over single-point spikes; the final settings also stay profitable
with every fee doubled.

All decisions derive only from the bars and the account the harness sends —
never the clock, the environment or randomness — so the two grading
executions produce identical action logs.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` SDK shim,
  copied byte for byte from the competition kit.
- `LICENSE` — MIT.

## Live badges

![make.fun competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)
![make.fun rank](https://make.fun/badge/btc-race-4h-20261201-1000/metano0206/btc-race-4h-20261201-1000/rank.svg)
![make.fun reward](https://make.fun/badge/btc-race-4h-20261201-1000/metano0206/btc-race-4h-20261201-1000/reward.svg)
