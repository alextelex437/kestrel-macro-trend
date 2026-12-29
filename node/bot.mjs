// Kestrel Macro Trend — long/short crypto perpetual trend bot for predicted.gg
// (make.fun bounty predicted-crypto-week-02). Node 22, standard library only.
//
// The book is a slow, volatility-normalised trend blend on ten Hyperliquid perpetuals:
//   * a 20-day and a 42-day momentum leg (both trend-following), and
//   * a 3-day leg traded the other way round (short-horizon mean reversion),
// each expressed as a tanh-squashed z-score of the log return divided by realised
// hourly volatility.  The blend is scaled to 0.7 gross, capped at 0.35 per coin
// (no leverage, cross margin untouched) and only rebalanced when a target moves
// far enough from the held weight to be worth the fee (hysteresis band).
// Every order carries client_order_id = mf1.<commit8>.<n>.

import { readFileSync, writeFileSync, renameSync } from 'node:fs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const HL_INFO_URL = process.env.HL_INFO_URL || 'https://api.hyperliquid.xyz/info';

const UNIVERSE = ['AAVE', 'BTC', 'DOGE', 'ETH', 'HYPE', 'NEAR', 'SOL', 'UNI', 'XRP', 'ZEC'];

const LEGS = [
  { hours: 480, weight: 0.3 },   // 20-day trend
  { hours: 1008, weight: 0.3 },  // 42-day trend
  { hours: 72, weight: -0.4 },   // 3-day reversion (negative weight)
];
const VOL_WINDOW = 72;            // hourly returns used for realised volatility
const MIN_HOURLY_VOL = 0.0008;
const SQUASH = 2.0;

const GROSS_TARGET = 0.7;
const MAX_WEIGHT = 0.35;
const BAND = 0.5;                 // hysteresis: trade only when |delta| > BAND * max(|tgt|, |cur|)
const MIN_TRADE_USD = 150;        // smaller rebalances are not worth the fee
const MAX_CHUNK_EQUITY_FRAC = 0.2; // one order stays well below the venue's 25% equity cap
const MIN_NOTIONAL_STR = '25';

const HTTP_TIMEOUT_MS = 15000;
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC || 900));

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function envValue(name) {
  const v = process.env[name];
  return v === undefined ? '' : String(v);
}

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

/** Round to five significant figures and return a plain decimal string (Hyperliquid rule). */
function fiveSig(x) {
  const v = Number(x.toPrecision(5));
  return v.toFixed(Math.max(0, 4 - Math.floor(Math.log10(Math.abs(v)))));
}

async function fetchJson(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    let label = url;
    try { label = new URL(url).pathname; } catch { /* keep raw */ }
    throw new Error(`HTTP ${res.status} from ${label}: ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`non-JSON response from ${url}`);
  }
}

// ---------------------------------------------------------------------------
// predicted.gg client
// ---------------------------------------------------------------------------
function makeClient(apiKey) {
  const auth = { authorization: `Bearer ${apiKey}` };
  return {
    account: () => fetchJson(`${API_BASE}/v1/account`, { headers: auth }),
    positions: () => fetchJson(`${API_BASE}/v1/positions`, { headers: auth }),
    order: (payload) => fetchJson(`${API_BASE}/v1/orders`, { method: 'POST', headers: auth, body: payload }),
  };
}

// ---------------------------------------------------------------------------
// Market data (Hyperliquid public candles)
// ---------------------------------------------------------------------------
async function hourlyCloses(coin, nowMs) {
  const startTime = nowMs - (1008 + VOL_WINDOW + 80) * 3600 * 1000;
  const raw = await fetchJson(HL_INFO_URL, {
    method: 'POST',
    body: { type: 'candleSnapshot', req: { coin, interval: '1h', startTime } },
  });
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('empty candle response');
  // Keep closed candles only: a candle whose close time is still in the future is partial.
  const closed = raw
    .filter((c) => Number.isFinite(Number(c.T)) && Number(c.T) < nowMs)
    .sort((a, b) => Number(a.t) - Number(b.t));
  if (closed.length < 1008 + VOL_WINDOW + 2) throw new Error(`only ${closed.length} closed candles`);
  const lastT = Number(closed[closed.length - 1].T);
  // Check the raw feed too, since future-dated candles are filtered out of `closed` above.
  const newestFeedClose = raw.reduce((m, c) => {
    const t = Number(c.T);
    return Number.isFinite(t) && t > m ? t : m;
  }, -Infinity);
  if (nowMs - lastT > 3 * 3600 * 1000 || newestFeedClose - nowMs > 3600 * 1000) {
    throw new Error('stale or future candles');
  }
  return closed.map((c) => Number(c.c));
}

function strategyScore(closes) {
  const n = closes.length;
  const logC = closes.map((c) => Math.log(c));
  const rets = [];
  for (let i = n - VOL_WINDOW; i < n; i++) rets.push(logC[i] - logC[i - 1]);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  const vol = Math.max(Math.sqrt(variance), MIN_HOURLY_VOL);
  let score = 0;
  for (const leg of LEGS) {
    const past = logC[n - 1 - leg.hours];
    if (!Number.isFinite(past)) return 0;
    const z = (logC[n - 1] - past) / (vol * Math.sqrt(leg.hours));
    score += leg.weight * Math.tanh(z / SQUASH);
  }
  return score;
}

function targetWeights(scores) {
  // scores: Map coin -> score (missing coins are skipped entirely)
  const entries = [...scores.entries()].filter(([, s]) => Number.isFinite(s));
  const gross = entries.reduce((a, [, s]) => a + Math.abs(s), 0);
  const out = new Map();
  if (gross < 1e-9) return out;
  for (const [coin, s] of entries) {
    const w = (s / gross) * GROSS_TARGET;
    out.set(coin, clamp(w, -MAX_WEIGHT, MAX_WEIGHT));
  }
  return out;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
function loadState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return {
      orderSeq: Number.isFinite(parsed.orderSeq) ? parsed.orderSeq : 0,
      lastHour: Number.isFinite(parsed.lastHour) ? parsed.lastHour : -1,
      hwm: Number.isFinite(parsed.hwm) && parsed.hwm > 0 ? parsed.hwm : 0,
    };
  } catch {
    return { orderSeq: 0, lastHour: -1, hwm: 0 };
  }
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------
function symbolOf(coin) {
  return `${coin}-PERP.HYPERLIQUID`;
}

function heldBySymbol(positionsResponse) {
  const items = Array.isArray(positionsResponse) ? positionsResponse : positionsResponse.items || [];
  const map = new Map();
  for (const p of items) {
    const qty = Number(p.qty);
    if (!Number.isFinite(qty) || qty === 0) continue;
    map.set(String(p.symbol).toUpperCase(), { qty, qtyText: String(p.qty), weight: Number(p.weight) || 0 });
  }
  return map;
}

async function tradeCycle({ client, state, statePath, commit8, log, dryRun }) {
  const nowMs = Date.now();
  const hour = Math.floor(nowMs / 3600000);
  if (hour === state.lastHour) return;
  state.lastHour = hour;
  saveState(statePath, state);

  const acct = await client.account();
  const equity = Number(acct.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity ${acct.equity}`);
  if (equity > state.hwm) state.hwm = equity;
  saveState(statePath, state);

  const posRaw = await client.positions();
  const held = heldBySymbol(posRaw);

  const scores = new Map();
  for (const coin of UNIVERSE) {
    try {
      const closes = await hourlyCloses(coin, nowMs);
      scores.set(coin, strategyScore(closes));
    } catch (err) {
      log(`skip ${coin}: ${err.message}`);
    }
  }
  const targets = targetWeights(scores);

  const sendOrder = async (payload) => {
    const id = `mf1.${commit8}.${state.orderSeq}`;
    state.orderSeq += 1;
    saveState(statePath, state);
    const full = { client_order_id: id, asset_class: 'crypto', type: 'market', time_in_force: 'gtc', ...payload };
    if (dryRun) {
      log(`DRY ${JSON.stringify(full)}`);
      return;
    }
    try {
      const res = await client.order(full);
      const ord = res.order || res;
      log(`order ${id} ${payload.symbol} ${payload.side} ${payload.notional ? '$' + payload.notional : payload.qty + 'u'} -> ${ord.status || 'accepted'}`);
    } catch (err) {
      log(`order ${id} FAILED ${payload.symbol} ${payload.side}: ${err.message}`);
    }
  };

  for (const [coin, target] of targets.entries()) {
    const sym = symbolOf(coin);
    const pos = held.get(sym);
    const curW = pos ? pos.weight : 0;
    if (Math.abs(target - curW) <= BAND * Math.max(Math.abs(target), Math.abs(curW))) continue;
    const deltaUsd = (target - curW) * equity;
    if (Math.abs(deltaUsd) < MIN_TRADE_USD) continue;

    let baseW = curW;
    // Close first when the target is flat or flips sign, so no order crosses through dust.
    // Flattening the old side at its exact held size before opening the new side avoids
    // netting a reversal into a single order computed against the wrong starting position.
    if (pos && (target === 0 || Math.sign(target) !== Math.sign(curW))) {
      await sendOrder({ symbol: sym, side: pos.qty > 0 ? 'sell' : 'buy', qty: pos.qtyText.replace('-', '') });
      baseW = 0;
    }

    let remaining = (target - baseW) * equity;
    let guard = 0;
    while (Math.abs(remaining) >= MIN_TRADE_USD && guard++ < 10) {
      const chunk = Math.min(Math.abs(remaining), MAX_CHUNK_EQUITY_FRAC * equity);
      const str = fiveSig(chunk);
      if (Number(str) < Number(MIN_NOTIONAL_STR)) break;
      await sendOrder({ symbol: sym, side: remaining > 0 ? 'buy' : 'sell', notional: str });
      remaining -= Math.sign(remaining) * Number(str);
    }
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------
async function main() {
  const dryRun = envValue('DRY_RUN') === '1';
  const once = envValue('ONCE') === '1';
  const apiKey = envValue('CT_API_KEY') || envValue('PREDICTED_API_KEY');
  const commit8 = envValue('RACE_COMMIT8').toLowerCase();
  if (!dryRun && !apiKey) throw new Error('CT_API_KEY is required unless DRY_RUN=1');
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters');
  const statePath = envValue('BOT_STATE') || new URL('./bot-state.json', import.meta.url).pathname;

  const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
  const state = loadState(statePath);
  const client = makeClient(apiKey);

  const runOnce = async () => {
    try {
      await tradeCycle({ client, state, statePath, commit8, log, dryRun });
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
  };

  await runOnce();
  if (once) return;
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
    await runOnce();
  }
}

main().catch((err) => {
  console.error(`fatal: ${err.message}`);
  process.exit(1);
});
