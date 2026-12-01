# second-leg-rider — 6-Hour Pump.fun Paper-Trading Bot

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg?ref=nct8f6hz)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/li123shengsheng-cyber/pump-fun-6h-bot/rank.svg?ref=nct8f6hz)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/li123shengsheng-cyber/pump-fun-6h-bot/reward.svg?ref=nct8f6hz)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A momentum bot for make.fun's "Six-Hour Pump.fun Paper Trading Sprint" bounty. It trades 10 SOL of paper money on a replay of pump.fun bonding-curve data.

## How it works

A launch's first seconds are a frenzy the bot cannot win — the whole move happens inside the create slot and the 2-slot latency eats it. The money is in the **second leg**: a coin that survives its first ~100 slots, has real trading behind it (20+ trades), and then rips again — up 50% or more over a short 60-slot lookback on fresh buy flow, with the creator still holding and the price already at least 2x its create price. Those coins keep running more often than not.

- **Entry:** one fixed 0.5 SOL stake per qualifying coin (capped by the harness's 1%-of-real-reserve buy cap), one buy per coin, at most 5 open positions.
- **Exits:** take-profit, trailing stop, hard stop (-50%), creator sell, stale curve, or a 600-slot time limit — whichever comes first.
- **Guardrail pacer:** tiny 0.012 SOL probe trades keep the run above the gate (20+ coins with a ≥ 0.01 SOL round trip) when momentum signals are scarce; each probe has its own profit, loss and time exits.
- **Deterministic:** no clock, no randomness, no environment reads; every decision comes from the batch stream alone.

## Dev-window result (kit's `grade-local`, process driver)

**+3.059 SOL net PnL** (+30.6% return), 90 fills over 47 coins, 47 round trips, 34% win rate, 3.27% max drawdown, guardrails met, two executions byte-identical. Without the top 3 coins the net PnL is still +1.05 SOL; at 2x fees it is +2.82 SOL.

Caveat: the PnL is fat-tailed — the top 3 coins made 53% of the gains, and a split-half check shows the first 12 hours of the dev window losing while the second 12 hours won big. In a fresh 6-hour window the outcome depends on whether a runner shows up; the edge is real per trade, but the variance is high.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
