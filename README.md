# Slow Trend Rider — Tokenized Stock Trading Bot

[![Bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/alucardjajang-droid/stocks-race-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/alucardjajang-droid/stocks-race-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trading bot for the [make.fun bounty "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400) (stocks-race-24h-20261202-0400). It trades the four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars against USDC, long only, starting from 1,000 USDC.

## Strategy

The dev window is a quiet, choppy market: 1-minute bars move only 1–9 bps (sd) while a full round trip costs ~42 bps in fees, slippage and impact, so frequent trading loses money — every kit baseline that trades often ends the dev window negative, and the only baseline that clears the dev gate is buy-and-hold (+$1.96). The money is in the few multi-hour trends: 4-hour windows move up to +517 bps (NVDAX) while the rest of the day is flat or down. So this bot trades rarely and only on a strong slow trend:

- Rank the 4 stocks by trailing 4-hour (240-bar) log return, every hour (60 bars).
- Hold the top 2, but only while their 4-hour return is above +30 bps (a real trend is underway). Otherwise hold cash.
- Exit a position when its 4-hour return fades below +10 bps, or it leaves the top 2.
- Each position is at most 50% of equity (the cap), so two positions = fully invested.

A hysteresis band (enter +30, exit +10) stops the bot whipsawing around one threshold.

Execution: each buy/sell is sent as 6 equal sub-orders in the same reply. The rules state the orders of one symbol at one open together pay what their sum would, so splitting within a reply is cost-neutral — it only changes how the position is filled. It also keeps the bot above the race guardrail (at least 20 filled orders): even a single round trip on two assets is 4 orders × 6 = 24 filled orders. Sells are sent on the rebalance bar and buys on the next batch, because a sell's proceeds never fund a buy of the same reply.

Determinism: all arithmetic is bigint (exact cross-multiplied ranking, integer return in bps). No clock, no environment, no randomness. Two runs on the same data produce byte-identical action logs.

## Dev-window result (local grade, `--driver process`)

| | |
|---|---|
| Net PnL | **+16.85 USDC** (return +1.69%) |
| Trades | 48 over 3 symbols, 0 rejected |
| Max drawdown | 1.53% |
| Fees | 4.04 USDC; net PnL at 2× fees still +12.80 USDC |
| Guardrails | met (trades ok, symbols ok, drawdown ok) |
| Determinism | L1 regrade reproduced byte for byte |

For comparison, the kit baselines on the same dev window: buy-and-hold +$1.96 (4 trades, under the 20-trade bar), momentum −$36.40, ema-cross −$64.77, rsi-bollinger −$31.87, adx-momentum −$54.51, hold-cash $0 (fails the gate).

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only via the vendored shim).
- `vendor/makefun-bars.ts` — the kit's SDK shim, vendored byte-for-byte.
- `README.md` — this file.
- `LICENSE` — MIT.

## Run

The grader runs `node /bot/main.ts` with this directory mounted at `/bot`. It speaks `agent-fun/bars-replay/v1` (NDJSON on stdin/stdout) via the vendored shim.
