# Design of the Kestrel Macro Trend bot

This document explains why `node/bot.mjs` turns market data into orders the way it does. The bot runs on Node 22 with only the standard library, trades the ten Hyperliquid perpetuals `AAVE`, `BTC`, `DOGE`, `ETH`, `HYPE`, `NEAR`, `SOL`, `UNI`, and `XRP`, `ZEC` via `<COIN>-PERP.HYPERLIQUID` symbols on predicted.gg, and aims for a low-turnover, unleveraged macro book rather than frequent tinkering.

## 1. Inputs and data hygiene

Every cycle pulls `1h` `candleSnapshot` data from `HL_INFO_URL` (default `https://api.hyperliquid.xyz/info`), starting `1008 + VOL_WINDOW + 80` hours back, where `VOL_WINDOW = 72`. The extra 80 hours of slack covers holidays, late candles, and the minimum-history check.

Only candles with a close timestamp strictly before `Date.now()` are used, so an unfinished hour can never leak into the signal. The bot requires at least `1008 + VOL_WINDOW + 2` closed candles, and rejects the feed if the last closed candle is older than three hours or if any raw candle is dated more than an hour in the future. A coin that fails any of these checks is omitted from that cycle's score map rather than silently trading on partial data.

## 2. Signal construction

All calculations are done on natural log closes. First, realised hourly volatility is estimated from the final `VOL_WINDOW = 72` hourly log returns as their sample standard deviation (dividing by `rets.length - 1`), with a floor of `MIN_HOURLY_VOL = 0.0008`. That floor keeps near-flat periods from producing enormous normalised scores.

Each leg compares the newest log close with the log close `leg.hours` bars earlier, then normalises by the volatility expected over that horizon:

```
z_hours = (logC[last] - logC[last - hours]) / (vol * sqrt(hours))
```

Dividing by `sqrt(hours)` puts a short and a long horizon on a comparable standard-deviation scale under a random walk. Each z-score is squashed by `tanh(z / SQUASH)` with `SQUASH = 2.0`, which softly limits the influence of any single extreme leg, and the three results are summed with the weights in `LEGS`:

| Horizon | `hours` | `weight` | Interpretation |
| --- | ---: | ---: | --- |
| 20-day trend | `480` | `+0.3` | slow upward momentum |
| 42-day trend | `1008` | `+0.3` | longer structural trend |
| 3-day reversion | `72` | `-0.4` | fade short-horizon extensions |

So a coin's raw score is `0.3·tanh(z480/2) + 0.3·tanh(z1008/2) − 0.4·tanh(z72/2)`. If the required historical log close is missing, `strategyScore` returns `0` for that coin.

## 3. Position sizing

`targetWeights` takes only the finite scores, adds up their absolute values, and allocates gross exposure in proportion to each score's share:

```
w_coin = (score_coin / sum(|score|)) * GROSS_TARGET
```

with `GROSS_TARGET = 0.7`. The sign of the score sets the direction: long for positive, short for negative. Each weight is then clipped to `[−MAX_WEIGHT, MAX_WEIGHT]` where `MAX_WEIGHT = 0.35`. If all scores are zero (total absolute score below `1e-9`), no targets are produced. In practice the ±0.35 cap keeps any single coin from dominating the book, while the 0.7 gross target means the strategy holds meaningful exposure without deploying leverage or altering the account's cross-margin configuration. Because weights are clipped after normalisation, realised gross exposure can end up somewhat below 0.7.

Coins that failed data validation are absent from the map; the remaining gross is redistributed among the coins that did produce valid scores.

## 4. The hysteresis band

Rebalancing every hour on tiny weight differences would burn fees for no benefit. For each coin with a target, the bot reads the current weight `curW` from `/v1/positions` (zero when flat) and computes the gap `target - curW`. A trade is considered only if

```
|target - curW| > BAND * max(|target|, |curW|)
```

with `BAND = 0.5`. In words, the target has to move by more than half the size of the larger of the target and the current weight. This relative test scales naturally: a 0.02-weight position can be nudged by a small absolute amount, while a 0.30-weight position needs a much larger shift before the bot acts. It also makes the band insensitive to whether a position is being opened, trimmed, or flipped.

A second, absolute filter then requires `|deltaUsd| = |(target - curW) * equity|` to be at least `MIN_TRADE_USD = 150`; smaller rebalances are skipped as uneconomical. Equity comes from `/v1/account` and is also tracked as a high-water mark in the state file.

## 5. Execution rules

**Hourly gate.** `tradeCycle` computes the current clock hour as `Math.floor(nowMs / 3600000)` and returns immediately if it equals `state.lastHour`. The hour is recorded and persisted before any API work, so a slow or failed cycle cannot trigger a duplicate pass. When looping, `POLL_SEC` controls wake-ups (`Math.max(60, Number(process.env.POLL_INTERVAL_SEC || 900))` seconds).

**Closing before flips.** If a position exists and the target is flat or has the opposite sign (`target === 0 || Math.sign(target) !== Math.sign(curW)`), the bot first sends a single order to close the old side completely: `sell` for a long, `buy` for a short, with `qty` equal to the absolute value of the held quantity taken verbatim from `pos.qtyText` (stripping a leading minus sign). It then treats the starting weight `baseW` as `0` and works out the new side from there. This avoids netting a reversal into one order sized off the wrong starting position and prevents dust from surviving a side flip.

**Order chunks.** The remaining dollar amount `(target - baseW) * equity` is worked off in a loop that runs while the remainder is at least `MIN_TRADE_USD` and no more than 10 iterations. Each iteration sends a `market` order with `time_in_force: 'gtc'` and `asset_class: 'crypto'` for a notional of

```
chunk = min(|remaining|, MAX_CHUNK_EQUITY_FRAC * equity)
```

where `MAX_CHUNK_EQUITY_FRAC = 0.2`. Staying at or below 20% of equity leaves headroom under the venue's 25% per-order cap. The side is `buy` while `remaining > 0` and `sell` otherwise, and the remainder is reduced by the exact notional actually sent. If rounding pushes a chunk below `MIN_NOTIONAL_STR = '25'`, the loop stops.

**Five significant figures.** Hyperliquid requires plain decimal strings with at most five significant digits, and `fiveSig` enforces that for every notional: it rounds via `Number(x.toPrecision(5))` and formats with `toFixed(max(0, 4 - Math.floor(Math.log10(Math.abs(v)))))`, avoiding scientific notation regardless of magnitude. The rounded string, not the raw float, is what gets subtracted from `remaining`, so the bot tracks exactly what it ordered.

## 6. Order tagging and state

Every order gets `client_order_id = mf1.<commit8>.<state.orderSeq>`. `commit8` is the lowercased eight-hex-character value of `RACE_COMMIT8`, and `orderSeq` is a monotonically increasing counter persisted in the state file (`BOT_STATE`, defaulting to `bot-state.json` next to `bot.mjs`). `sendOrder` assigns the ID, increments the counter, and saves state *before* calling the API; `saveState` writes to `<path>.tmp` and renames it into place. That way an ID is never reused, even if the HTTP call fails or the process restarts, and there is a durable record of the last ID sent. In `DRY_RUN=1` mode the complete payload is logged with the same ID but never POSTed. Order responses and failures are logged with their ID for reconciliation against predicted.gg's tape.

The state file also holds `lastHour` (hourly gate) and `hwm` (equity high-water mark). Individual order errors and per-cycle errors are caught and logged so one bad request does not stop subsequent orders or future cycles; only invalid startup configuration — a missing `CT_API_KEY` / `PREDICTED_API_KEY` when not in dry run, or a malformed `RACE_COMMIT8` — is fatal.
