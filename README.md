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

- **Core tier** — a coin whose real reserve has reached 25 SOL and holds at least 85%
  of its peak, with net-buy velocity of at least 1 SOL over the last 30 slots, fresh net
  buying in the last 15 slots, sell share at most 40% over 60 slots and at least 5
  distinct buyers, gets a first tranche of 0.45 SOL (0.60 SOL when velocity is at least
  4 SOL). Bundle-launched coins (12+ SOL bought in their first 3 slots) are only
  eligible after slot 40, once their own launch wallets have had their chance to dump.
  While the reserve keeps printing fresh peaks at 35+ SOL and the position holds its
  value, it pyramids by 0.60 SOL per tranche, up to 6 tranches and 1.6 SOL of exposure.
- **Breadth tier** — smaller 0.05 SOL probes on coins with at least 10 SOL of reserve
  showing the same shape at lighter thresholds. A probe that grows into core shape
  upgrades to the core tier; one that makes no reserve progress for 60 slots is cut.
  After any full exit a coin rests 400 slots before re-entry (a rug or stop-loss exit
  bans it for the window), so the bot never churns the same coin.
- **Exits**, in priority order: rug guard (a collapse-scale sell wave — 85%+ sell share
  backed by 6+ SOL of sells with net outflow, a 16+ SOL sell wave, or the reserve
  falling more than 40% from a fresh peak), pre-graduation take at 83 SOL of reserve,
  distribution (sell share at least 70% with strong net outflow and the reserve broken
  below 85% of its peak), a −32% stop-loss, stall cuts, partial take-profits at +40%
  and +110%, and a 30% trailing stop once a gain of at least +40% was on the table.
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
