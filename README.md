# Pump.fun Paper Sprint — Trend Rider

[![Pump.fun Paper Sprint](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ardanfthllh/pumpfun-paper-sprint-free/rank.svg)](https://make.fun/)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ardanfthllh/pumpfun-paper-sprint-free/reward.svg)](https://make.fun/)

A paper-trading bot for the [Pump.fun Paper Sprint](https://make.fun/)
competition (`u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c`):
free entry, six hours, top 10 bots share the $2 pool. The bot trades
pump.fun bonding-curve tokens with paper money on a forward replay of
real Solana chain data, ranked by net PnL.

## Strategy

A momentum rider, not a scalper. It only buys a coin that is already
running — broad buy flow from several different wallets, net SOL
flowing in faster in the newer half of the window, price up at least
30% over a 120-slot lookback and sitting near its window high — then
starts small (0.10 SOL), pyramids only while the ride is winning (up
to 0.34 SOL per coin), and cuts the whole position fast on a 10% stop
loss, a 12% trailing stop once up 8%, fading flow, or a 1200-slot time
limit. Tiny 0.02 SOL probe round trips keep the run above the 20-coin
guardrail when strong signals are scarce.

Local dev-window backtest (kit simulator): **-0.437 SOL net PnL**,
206 fills, 70 coins, 88 round trips, 13 wins, max drawdown 7.2% —
against the house pilot momentum baseline at -9.387 SOL with 95%
drawdown on the same window. Deterministic: no clock, no randomness,
no network, stdlib only.

## Run

The grader runs `node /bot/main.ts` (Node 22+). The bot speaks the
`agent-fun/replay/v2` protocol on stdin/stdout — hello, one batch per
slot, one reply per batch — and reads no files and no environment
paths at run time.

## Layout

- `main.ts` — entrypoint: wires the rider into the replay shim.
- `strategy.ts` — the trend-rider strategy and its tuned defaults.
- `vendor/makefun-bot.ts` — the kit's replay shim, vendored byte for
  byte from `sdk/ts/makefun-bot.ts`.

## License

MIT — see [LICENSE](LICENSE).
