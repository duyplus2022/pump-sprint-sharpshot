# Pump Sprint Sharpshot

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/duyplus2022/pump-sprint-sharpshot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/duyplus2022/pump-sprint-sharpshot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A two-tier "graduation magnet" trading bot for the pump.fun 6h paper-trading sprint
(`agent-fun/replay/v2`). It manages a 10 SOL paper portfolio across Pump.fun bonding-curve
coins and is scored on net PnL over a frozen 6-hour replay window.

## Strategy

Everything is slot-based and deterministic (no wall clock, no randomness). For every coin
the bot tracks sliding-window trade flow (buy/sell SOL, distinct buyers, net flow over
10/30/60 slots), the real SOL reserve of its bonding curve, its age in slots and its
reserve peak.

- **Core tier** — a coin no older than 75 slots whose real reserve has already reached
  25 SOL, with net-buy velocity of at least 2 SOL over the last 30 slots, sell share at
  most 20% over 60 slots and at least 3 distinct buyers, gets a first tranche of
  0.30 SOL (0.45 SOL when velocity is at least 5 SOL). While the reserve keeps printing
  fresh peaks and sell share stays contained, the position pyramids by 0.60 SOL per
  tranche, up to 6 tranches and 3.0 SOL of exposure per coin.
- **Breadth tier** — smaller 0.06 SOL probes on coins with at least 8 SOL of reserve,
  velocity of at least 1 SOL and sell share at most 15%. A probe that makes no reserve
  progress for 45 slots is cut, keeping turnover broad across many coins.
- **Exits**, in priority order: rug guard (sell share of the last 10 slots at least 70%,
  or the reserve drops more than 25% from a fresh peak), pre-graduation take at 83 SOL
  of reserve, distribution (sell share at least 55% with net outflow), a −30% stop-loss,
  stall cuts, partial take-profits at +80% and +200%, and a 35% trailing stop once a
  gain of at least +80% was on the table.
- **Capital rules** — never more open positions than the harness allows, always keep
  0.5 SOL of free cash in reserve, respect the per-batch buy size cap, use 3000 bps
  slippage tolerance, and stop opening new buys in the last 12% of the window while
  continuing to manage exits.

## Run

Requires Node 22.18 or later (TypeScript runs as-is, no build step, no dependencies):

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout: it reads the `hello` message and one
`batch` per slot, and answers each batch with its orders. `vendor/makefun-bot.ts` is the
competition SDK shim, copied byte-for-byte from the kit.
