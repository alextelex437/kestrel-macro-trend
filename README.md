# kestrel-macro-trend


[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/alextelex437/kestrel-macro-trend/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/alextelex437/kestrel-macro-trend/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Entry for the make.fun bounty **predicted-crypto-week-02** ("Race a live crypto bot, spot or perps, on predicted.gg for a week").

A long/short crypto perpetual trend bot, paper-traded on [predicted.gg](https://api.predicted.gg). Every order carries `client_order_id = mf1.<commit8>.<n>` for repo-to-tape attribution, and `asset_class: "crypto"`.

## Files

| Path | Purpose |
| --- | --- |
| `PREDICTED.json` | Bind-by-receipt file: the resting `BTC-USD` limit order with the deterministic `mf1:<base32>` nonce and its signed predicted.gg receipt. |
| `main.ts` | Sandbox entrypoint (Node 22): reads `PREDICTED.json` from `/bot`, validates the receipt, writes it to `/output/PREDICTED.json`. |
| `node/bot.mjs` | The live trading bot (Node 22, standard library only). |
| `node/package.json` | Node package metadata. |

## Strategy

* **Universe**: ten liquid Hyperliquid perpetuals listed on predicted.gg: `AAVE`, `BTC`, `DOGE`,
  `ETH`, `HYPE`, `NEAR`, `SOL`, `UNI`, `XRP`, `ZEC` (`<COIN>-PERP.HYPERLIQUID`), long or short.
* **Prices**: Hyperliquid's public hourly candle feed (`candleSnapshot`), closed candles only,
  at most three hours stale.
* **Signal**: a slow macro trend blend. For each coin, the 20-day (480h) and 42-day (1008h) log
  returns are divided by realised hourly volatility (72h window) and scaled by `sqrt(hours)` to
  form z-scores, squashed with `tanh`, then blended with a short-horizon reversion leg (the
  3-day z-score enters with a negative weight): `0.3*tanh(z480/2) + 0.3*tanh(z1008/2) - 0.4*tanh(z72/2)`.
  The blend was chosen on 170 days of hourly data: slow trend is the positive edge, three-day
  moves are on average given back.
* **Sizing**: the score vector is scaled to 0.7 gross (no leverage) with each coin capped at
  ±0.35 of equity. A position is only traded when its target differs from the held weight by
  more than half of the larger of the two (hysteresis band), and never for less than $150, which
  keeps turnover near 0.6x equity per day.
* **Execution**: market orders, rebalanced once per hour, each order at most 20% of equity
  (below predicted.gg's 25% per-order rule), notionals rounded to five significant figures.
  Closes and sign flips flatten first by exact held quantity.

## Run

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs        # loops hourly
CT_API_KEY=... RACE_COMMIT8=<commit8> ONCE=1 node bot.mjs # one cycle
```

Optional: `POLL_INTERVAL_SEC`, `BOT_STATE`, `DRY_RUN=1`, `PREDICTED_API_URL`.
