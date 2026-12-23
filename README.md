# Breadth-Scaled Trend Rotator

[![make.fun competition](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/yzu666/clean-solana-20261223-entry/rank.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/yzu666/clean-solana-20261223-entry/reward.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413)

A deterministic TypeScript paper-trading bot for the
[Clean Hourly Solana Paper Bot Benchmark on make.fun](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413),
speaking the `agent-fun/bars-replay/v1` line protocol: a `hello` message,
then one `batch` of hourly bars at a time, answered with `orders` that fill
at the next bar's open. Paper money only.

## Strategy

- **Start half invested.** On the first tradable bar it buys an equal slice
  of every priced symbol (about 50% invested), so an early rally is not
  missed while no trend signal exists yet.
- **Score trend, favour dips.** Every eight bars each symbol is scored by
  volatility-normalised 3/9/18-bar log returns plus a small bonus for
  sitting below its 24-bar high. Only positive scores are held.
- **Exposure follows breadth.** Total exposure is the square of the share
  of symbols scoring positive: near fully invested in a broad rally,
  mostly cash in a broad sell-off. Weights reward strong scores and calmer
  symbols, capped at 24% of equity per symbol.
- **Trade sparingly.** A 5% no-trade band ignores small weight gaps, and
  buys that need sell proceeds queue for the next bar.
- **Cut losers.** A position down 12% from cost is sold between reviews.

No clock, environment, randomness or network is used; two runs on the same
bars produce byte-identical orders.

## Layout

- `main.ts` — the bot (Node 22.18+, TypeScript run as-is).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied unchanged.
- `LICENSE` — MIT.
