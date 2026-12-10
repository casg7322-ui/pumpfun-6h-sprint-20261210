# Dip-Reclaim Pyramid — Pump.fun 6h Paper Sprint bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/casg7322-ui/pumpfun-6h-sprint-20261210/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/casg7322-ui/pumpfun-6h-sprint-20261210/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

An entry for the [make.fun Pump.fun 6h Paper Sprint bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81):
a deterministic paper-trading bot for the `pumpfun-replay/v2` harness
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only — no real funds,
keys, or network are ever touched.

## Strategy

Three sleeves, sized by how much proof a curve has shown:

- **Dip-reclaim (main):** a curve that reached 25+ SOL of real reserves,
  dipped 35–55% from its high, and is basing near the trough with selling
  exhausted. The retest of the prior high banks a partial; a breakout above
  it earns adds toward completion. A break under the trough cuts the trade.
- **Pullback runner:** an uptrending curve (8+ SOL reserves, broad buying)
  bought on an 7–20% pullback, with adds only at real-SOL rungs
  (25/40/55/70) while the position is in profit, harvests at value multiples
  and reserve milestones, and exits on a stop, a value trail, or stagnation.
- **Breakout-after-dip:** the same dip, entered as price takes out the
  prior high.

Exits bank into strength, leave on a sustained real-SOL collapse or a fast
rug, and an equity brake shrinks sizes after drawdowns. Small guardrail
probes on liquid curves keep the run over the 20-coin round-trip bar.

## Run

The grader runs `node /bot/main.ts` (Node 22.18+). `main.ts` wires the
vendored protocol shim (`vendor/makefun-bot.ts`) to `strategy.ts`. The bot
is a pure function of the batch stream: no clock, no randomness, no I/O.

Built for make.fun by @beru — join with referral `e0ar5hn0`
(https://make.fun/r/e0ar5hn0).
