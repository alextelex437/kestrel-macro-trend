# kestrel-macro-trend
[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/alextelex437/kestrel-macro-trend/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/alextelex437/kestrel-macro-trend/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

This repository is the entry for the make.fun **predicted-crypto-week-02** bounty: an automated, long/short crypto perpetual trading bot running on [predicted.gg](https://predicted.gg). The name *Kestrel Macro Trend* reflects the core idea — combine several slow, volatility-adjusted price trends into a modest, unleveraged book of positions across ten Hyperliquid perpetuals, and leave them alone until they drift far enough to justify paying trading fees.

Two things live here: the runtime bot that talks to the venue, and a small bind-by-receipt package that links this repo to the trading account. Every order the bot submits is tagged with a deterministic `client_order_id` of the form `mf1.<commit8>.<n>` so the competition tape can be attributed back to a specific commit and order sequence.

## Repository layout

| File | Role |
| --- | --- |
| `node/bot.mjs` | The live trading bot: market data, signal, sizing, rebalancing, and order submission. Node 22 standard library only, no external dependencies. |
| `node/package.json` | Package metadata for the bot directory (`type: module`, Node >= 22, `npm start` alias). |
| `PREDICTED.json` | Bind-by-receipt record: an accepted `BTC-USD` order carrying an `mf1:` nonce together with the signed predicted.gg receipt proving ownership of that order. |
| `main.ts` | Sandbox entrypoint for the receipt handoff. Reads `PREDICTED.json` from `MAKEFUN_BOT_DIR` (default `/bot`), checks the handle, order, `mf1:` nonce, and matching signed receipt, then copies the file to `MAKEFUN_OUTPUT_DIR` (default `/output`). No network calls. |
| `.gitignore` | Keeps secrets and local state out of commits (`.env`, `bot-state.json`, logs). |
| `LICENSE` | Repository license. |

## How the bot works

**Market data.** For each of `AAVE`, `BTC`, `DOGE`, `ETH`, `HYPE`, `NEAR`, `SOL`, `UNI`, `XRP`, and `ZEC`, the bot requests `1h` `candleSnapshot` history from Hyperliquid's public info endpoint. It discards candles whose close time is still in the future, sorts the remainder, requires enough history for the longest lookback plus the volatility window, and rejects the coin if the newest closed candle is more than three hours old. Trading symbols on predicted.gg are `<COIN>-PERP.HYPERLIQUID`. A coin whose data fails these checks is skipped for that cycle rather than trading on bad input.

**Signal.** Log prices are used throughout. Realised volatility is the sample standard deviation of the most recent `VOL_WINDOW = 72` hourly log returns, floored at `MIN_HOURLY_VOL = 0.0008` so a quiet market cannot blow up the signal. Each lookback produces a z-score by dividing the log return over that horizon by `vol * sqrt(hours)`, then passing it through `tanh(z / SQUASH)` with `SQUASH = 2.0` to bound the contribution. Three legs are combined: +0.3 on 480 hours (20-day trend), +0.3 on 1008 hours (42-day trend), and −0.4 on 72 hours (three-day mean reversion). The negative short leg leans against brief pullbacks inside the slower trend.

**Sizing.** The ten scores are normalised by their total absolute value and multiplied by `GROSS_TARGET = 0.7`, so the book aims for roughly 70% gross exposure with no net leverage and no changes to margin settings. Individual weights are clamped to ±`MAX_WEIGHT = 0.35` of equity.

**Rebalancing.** A cycle runs at most once per clock hour. A coin is touched only when the gap between target and held weight exceeds a relative hysteresis band (`BAND = 0.5` of the larger absolute weight) and the resulting dollar change is at least `MIN_TRADE_USD = 150`. Orders are `market` with `time_in_force: gtc`, capped at `MAX_CHUNK_EQUITY_FRAC = 0.2` of equity per order (comfortably under the venue's 25% per-order limit), with notionals formatted to five significant figures and a `MIN_NOTIONAL_STR = '25'` floor. When a target is zero or flips side, the existing position is flattened at its exact held quantity before any new order is sent.

**State and tagging.** A JSON state file (default `node/bot-state.json`) records the last processed hour, the order sequence counter, and a high-water mark of equity; it is written atomically via a temp file and rename. Before each submission the bot builds `client_order_id = mf1.<commit8>.<orderSeq>` and increments the counter, so an ID is allocated even if the order is rejected or `DRY_RUN` is active.

## Running the bot

Requires Node.js 22 or newer. From the `node` directory:

```sh
CT_API_KEY=your_key RACE_COMMIT8=1234abcd node bot.mjs
```

To run a single rebalance cycle and exit, or to preview orders without sending them:

```sh
CT_API_KEY=your_key RACE_COMMIT8=1234abcd ONCE=1 node bot.mjs
CT_API_KEY=your_key RACE_COMMIT8=1234abcd DRY_RUN=1 ONCE=1 node bot.mjs
```

Environment variables:

| Variable | Meaning |
| --- | --- |
| `CT_API_KEY` or `PREDICTED_API_KEY` | Bearer token for predicted.gg. Required unless `DRY_RUN=1`. |
| `RACE_COMMIT8` | Eight lowercase hex characters identifying the commit being raced; used in every `client_order_id`. |
| `ONCE=1` | Exit after one cycle instead of looping forever. |
| `DRY_RUN=1` | Log the full order payloads without POSTing them. |
| `POLL_INTERVAL_SEC` | Seconds between loop iterations; default `900`, minimum `60`. Cycles themselves are gated to one per hour. |
| `BOT_STATE` | Path to the state JSON file; defaults to `bot-state.json` beside `bot.mjs`. |
| `PREDICTED_API_URL` or `CT_API_URL` | Override the predicted.gg API base (default `https://api.predicted.gg`). |
| `HL_INFO_URL` | Override the Hyperliquid info endpoint (default `https://api.hyperliquid.xyz/info`). |

HTTP requests time out after `HTTP_TIMEOUT_MS = 15000` ms. Errors during a cycle are logged and the loop continues; a failure during startup (missing key or malformed `RACE_COMMIT8`) is fatal.

For a closer look at the signal math, hysteresis rule, order chunking, and tagging constants, see [docs/design.md](docs/design.md).
