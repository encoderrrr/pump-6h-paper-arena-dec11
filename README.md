# pump-6h-paper-arena-dec11

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/encoderrrr/pump-6h-paper-arena-dec11/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/encoderrrr/pump-6h-paper-arena-dec11/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Entry for the [make.fun "Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena" bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81).

## The bot

A deterministic paper-trading bot for the `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper capital over a six-hour pump.fun
bonding-curve replay, ranked by net PnL after every fee. Paper money only —
no real funds, no wallet, no network.

A round trip starts about 2.5% underwater (curve fees on each side plus a
transaction fee per order), and one batch may buy at most 1% of a coin's
real SOL reserve, so the bot is selective and small:

- **Entries** only on a dip that is already recovering on broad demand: at
  least 25 distinct buyers, a real reserve of at least 4 SOL, the price at
  least 20% below its high yet still near or above its launch price, at
  least 1.2 SOL of buys over the last 3,000 slots with sell volume at most
  70% of buy volume, a rebound of at least 25% across that window, and the
  creator still holding.
- **Size** targets 0.2 SOL per coin but the 1%-of-reserve cap usually
  binds first; at most 5 open positions, one position per coin, and a coin
  is never re-bought after a round trip.
- **Exits** are mechanical, checked on every batch: a +12% take-profit, a
  -5% hard stop-loss, a 1,000-slot maximum hold, an immediate exit if the
  creator sells, and an exit from a coin whose tape has gone quiet. Local
  grading showed winners need room: a tighter +7% target cut the dev score
  from positive to negative.
- **Guardrail pace**: the ranking bar asks for a round trip of at least
  0.01 SOL on at least 20 coins. If selective entries fall behind a pace
  of one round trip per 1,800 slots (24 coins targeted), the bot adds
  minimum-size pace trades on the most liquid still-active coins, with the
  same exits, so the bar is met without risking real size on second-choice
  entries.
- **Loss budget**: stakes halve if mark-to-market PnL falls below
  -0.5 SOL, and only pace trades continue below -1 SOL.

Decisions depend only on the hello, batch and fill messages and their slot
numbers — no clock, no randomness, no environment reads — so the two
grading executions produce identical action logs.

## Running it

`main.ts` at the repository root is the entrypoint, run by the grader as
`node main.ts` (Node 22, standard library only, no arguments). It speaks
the replay protocol on stdin/stdout through the vendored SDK shim in
`vendor/makefun-bot.ts`.
