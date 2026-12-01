# pump-fun-paper-trading

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/satsuki-sys/pump-fun-paper-trading/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/satsuki-sys/pump-fun-paper-trading/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A paper-trading bot for pump.fun memecoin bonding curves, built for the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on make.fun. It runs under the `agent-fun/replay/v2` harness as
`node /bot/main.ts` (Node 22, no dependencies, no network at run time).

## Strategy

Most pump.fun coins bleed to zero, but the money is in the coins that run
to completion. On the development window, a coin whose real SOL first
crosses 20 completes 21% of the time, peaks +50% or more from the crossing
price 53% of the time, and 2x 38% of the time — while most coins never get
near 20 SOL at all. And the crossing tape selects hard: coins that cross
within 30 slots complete far more often than slow ones, coins with at most
15 distinct buyers at the crossing complete far more often than crowded
ones, and coins whose creator sold before the crossing almost never
complete (3%).

So the bot only buys fast, few-buyer, dev-clean crossings of 20 SOL of
real reserves, with a tight slippage cap on the buy so a fill is refused
when the price runs away in the latency slots (a rejected buy stays a
candidate and is retried on a calmer batch — the bot never chases a
vertical pump). The exit is a trailing stop armed once the position is up,
wide enough to survive the chop (the price dips to half its crossing level
on average before it runs), plus a loose floor stop, a time stop for
stalled coins, and an exit when the creator sells or a single wallet
dumps. Buying the dip after a crossing is a trap on this data, so the bot
never does it.

Development-window backtest (local engine port of the harness): **+0.023
SOL net PnL**, 28 coins, 10 wins of 28 trips, max drawdown 4.1% — against
hold-cash 0.000, equal-weight −0.019, sniper −0.529, reversion −4.015 and
momentum −9.366 on the same window. Two full end-to-end replays of the
bot process produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint; hands the strategy to the SDK shim.
- `strategy.ts` — the trading logic (the whole strategy, parameters at the top).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte.
- `tools/sim.ts` — a local, dependency-free port of the harness replay engine, for offline backtests.
- `tools/backtest.ts` — `node tools/backtest.ts <kit dir> ['{...overrides}']`.
- `tools/sweep.ts` — `node tools/sweep.ts <kit dir> '<base json>' '<grid json>' [top]`.

## License

MIT. See `LICENSE`.
