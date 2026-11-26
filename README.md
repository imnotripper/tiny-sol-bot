[![make.fun · u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1.svg)](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1?utm_source=github&utm_medium=readme&utm_campaign=u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)
[![rank](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/imnotripper/tiny-sol-bot/rank.svg)](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)
[![reward](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/imnotripper/tiny-sol-bot/reward.svg)](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1?utm_source=github&utm_medium=readme&utm_campaign=u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)

# tiny-sol-bot

A paper-trading bot for [Tiny Bot, Easy $2: Beat Buy-and-Hold on Solana](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1). It trades 10,000 USDC of paper money on hourly Solana DEX bars (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF); the score is net PnL in USDC, and a place needs a better score than buy-and-hold.

## Strategy

Per-symbol fast dual-EMA trend following with a momentum filter, hard exits, a market-regime exit, dynamic sizing, and pyramiding into winners. It holds a symbol only while its fast EMA is above its slow EMA and its short momentum is positive; otherwise it sits in USDC. Buy-and-hold rides every drawdown — this bot does not.

- **Entry:** fast EMA(5) crosses above slow EMA(13) AND trailing 12-bar return > 0 AND slow EMA rising over 6 bars. On the first bar with full history, fast > slow + momentum > 0 counts as an entry (the cross may have happened before history). After any exit, a fresh cross-up is required to re-enter (no whipsaw churn).
- **Exit (whole position):** fast EMA crosses below slow EMA, OR the close falls 4% below the entry close (stop-loss), OR 3% below the trailing peak close since entry (trailing stop).
- **Market-regime exit:** when NO symbol in the universe has a positive trailing 12-bar return, every position is sold (broad selloff — get out of everything at once instead of waiting for per-symbol exits).
- **Pyramiding:** while a held position is profitable and the trend is still up, add a 5%-of-equity slice every 12+ bars, up to 3 adds (max ~20% weight). This keeps the trade count above the 8-trade guardrail on a smooth 72-bar rally, where a buy-and-hold-shaped system would otherwise make only 7 buys and no sells.
- **Sizing:** initial entries are small in weak markets and full size in broad uptrends (5% of equity + 3% per breadth point, capped at the 25% max-weight cap). At most 5 concurrent positions. Simultaneous entries split the cash evenly; a batch that sells anything defers its buys to the next batch (a sell's proceeds never fund a buy of the same reply).
- **Deterministic:** integer EMA (fixed-point BigInt, no floats, no clock, no randomness, no network, no environment reads) — the two graded executions produce byte-identical action logs.

## How to run

```sh
node main.ts
```

Zero dependencies; runs on Node 22.18+ (the grader runs Node 22.23.4).

## Grade-local results (dev window)

`node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process` (dev window: 136 hourly bars, a broad downtrend where every house baseline loses money):

| bot | net PnL (USDC) | return | max drawdown | trades |
| --- | --- | --- | --- | --- |
| buy-and-hold | −869.34 | −8.69% | 10.9% | 7 |
| momentum | −268.23 | −2.68% | 5.7% | 19 |
| ema-cross | −173.04 | −1.73% | 2.5% | 28 |
| macd-cci | −20.22 | −0.20% | 2.5% | 17 |
| rsi-bollinger | −56.49 | −0.56% | 5.2% | 8 |
| adx-momentum | −114.42 | −1.14% | 1.4% | 11 |
| hold-cash | 0.00 | 0.00% | 0.0% | 0 |
| **tiny-sol-bot (this entry)** | **−198.80** | **−1.99%** | **2.7%** | **27** |

Dev-window sweep (all on the same 136-bar downtrend window; the final window is unseen future data, so parameters were chosen for shape, not for the best dev cell): EMA 8/21 + 24-bar momentum −159.18 (16 trades); breadth-gated strict entries −39.37 but only 6 trades — fails the 8-trade guardrail on a 72-bar window, rejected; fast EMA 5/13 + dynamic sizing −218.94 (24 trades); + pyramiding −231.47 (28 trades); + 3% trailing stop **−198.80 (27 trades)** — the submitted shape. The strict variants win the dev cell by trading almost nothing; they were rejected because a 72-bar final window gives them 3–5 trades, below the 8-trade guardrail, which ranks them below every compliant entry. The submitted bot trades in every regime (whipsaw in downtrends, pyramiding in rallies) while staying far above buy-and-hold (−869.34) on the dev window.
