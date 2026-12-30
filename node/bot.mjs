// Vji Perps Steady — live crypto perpetuals bot for predicted-perps-week-01.
// Node 22+, standard library only. Paper trading on predicted.gg; this file
// runs on the entrant's own machine during the race window, never in the
// grading sandbox (which runs main.ts offline with no secrets).
//
// Strategy summary (full reasoning in risk.mjs and README.md):
//   - Long-or-flat perpetuals only: BTC/ETH/SOL-PERP.HYPERLIQUID, sent with
//     asset_class "crypto". No spot orders ever (a spot fill is out of class
//     on the perp window), no shorts, no leverage in practice: hard caps of
//     8% / 5% / 3% of equity keep gross exposure at or under 16%, the rest
//     is cash ballast, so funding bleed and liquidation distance stay trivial.
//   - Trend filter from Kraken public hourly OHLC (no key; predicted.gg
//     serves no quotes). A contract is held only while spot price sits above
//     both its 24h and 168h EMAs; a break of either flattens it in full.
//   - Entries ramp in tranches of at most 2.5% of equity per hourly cycle
//     and a 0.35% rebalance band suppresses churn. Exits are never rationed.
//   - Every race order is a market order tagged
//     client_order_id = "mf1.<commit8>.<n>" with a monotonically increasing
//     counter seeded from the clock, so restarts never reuse an id and the
//     >= 80% tagged-order gate holds by construction (100% tagged).
//
// Modes:
//   node node/bot.mjs            continuous loop (POLL_INTERVAL_SEC, 3600)
//   ONCE=1 node node/bot.mjs     one evaluation cycle, then exit
//   DRY_RUN=1 ONCE=1 node node/bot.mjs
//                                one cycle, prints planned orders, sends none
//   node node/bot.mjs status     equity + positions only; places no orders
//
// Required environment (never commit keys):
//   CT_API_KEY     API key of the bound predicted.gg agent (@vji-perps-steady)
//   RACE_COMMIT8   first 8 hex chars of the submitted commit SHA (not status)
// Optional: PREDICTED_API_URL / CT_API_URL, POLL_INTERVAL_SEC.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  MAX_DAILY_LOSS_FRAC,
  UNIVERSE,
  buysAllowed,
  dailyDrawdownFrac,
  dailyLossTripped,
  floorQty,
  planOrder,
  targetFraction,
  trendSignal,
} from './risk.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
// Kraken hourly candles older than this mean the feed is stale: hold, don't trade.
const MAX_FEED_AGE_SEC = 3 * 3600;

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

function apiBase() {
  const raw =
    process.env.PREDICTED_API_URL?.trim() ||
    process.env.CT_API_URL?.trim() ||
    'https://api.predicted.gg';
  return raw.replace(/\/+$/, '');
}

/** JSON call against predicted.gg with the agent key; throws with status+body. */
async function apiJson(state, path, init = {}) {
  const res = await fetch(`${state.baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

/**
 * Hourly closes for one Kraken spot pair. interval=60 returns up to ~720
 * candles (~30 days), plenty for the 168h EMA. The final candle is still
 * forming, so the trend read uses settled candles only; the forming close
 * is kept separately as the freshest reference price for sizing.
 */
async function fetchTrend(pair) {
  const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Kraken OHLC ${pair}: HTTP ${res.status}`);
  const doc = await res.json();
  if (!doc.result) {
    throw new Error(`Kraken OHLC ${pair}: ${(doc.error ?? []).join(', ') || 'no result'}`);
  }
  const key = Object.keys(doc.result).find((k) => k !== 'last');
  const candles = doc.result[key] ?? [];
  const closes = candles.map((c) => Number(c[4])).filter((n) => Number.isFinite(n) && n > 0);
  if (closes.length < 200) throw new Error(`Kraken OHLC ${pair}: only ${closes.length} closes`);
  const lastOpenTs = Number(candles[candles.length - 1]?.[0]);
  if (!Number.isFinite(lastOpenTs) || Date.now() / 1000 - lastOpenTs > MAX_FEED_AGE_SEC) {
    throw new Error(`Kraken OHLC ${pair}: stale candles, holding positions untouched`);
  }
  const settled = closes.slice(0, -1);
  const signal = trendSignal(settled);
  if (!signal) throw new Error(`Kraken OHLC ${pair}: trend signal unavailable`);
  return { ...signal, referencePrice: closes[closes.length - 1] };
}

/**
 * Account equity plus current positions keyed by symbol. Position qty is
 * signed (negative would be a short this bot never opens but would still
 * correctly buy back). qtyText preserves the venue's exact decimal string
 * so a flatten can sell precisely what is held.
 */
async function readAccount(state) {
  const [account, posList] = await Promise.all([
    apiJson(state, '/v1/account'),
    apiJson(state, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  const positions = new Map();
  for (const p of posList.items ?? []) {
    positions.set(String(p.symbol), {
      qty: Number(p.qty ?? 0),
      qtyText: String(p.qty ?? '0'),
      instrumentType: p.instrument_type ?? null,
    });
  }
  return { equity, positions, fundingTotal: account.funding_total ?? null };
}

async function status(state) {
  const { equity, positions, fundingTotal } = await readAccount(state);
  console.log(`equity: $${equity.toFixed(2)} (paper)`);
  if (fundingTotal !== null) console.log(`funding_total: ${fundingTotal}`);
  let any = false;
  for (const [symbol, pos] of [...positions.entries()].sort()) {
    if (pos.qty !== 0) {
      any = true;
      console.log(`position: ${symbol} qty=${pos.qtyText} type=${pos.instrumentType ?? '?'}`);
    }
  }
  if (!any) console.log('positions: none (all cash)');
}

/**
 * Build the wire order for a planned trade. Buys are sized by notional
 * (dollars), sells by quantity floored to the contract step — except a
 * flatten, which sells the venue's exact held quantity so nothing is left
 * behind as dust. position_effect "close" on a flatten makes the venue cut
 * any fill to what is actually held, so an exit can never flip short.
 */
function buildOrder(state, entry, plan, pos, referencePrice) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const base = {
    client_order_id: clientOrderId,
    symbol: entry.symbol,
    asset_class: ASSET_CLASS,
    side: plan.side,
    type: 'market',
    time_in_force: TIME_IN_FORCE,
  };
  if (plan.side === 'buy') {
    return { ...base, notional: plan.notional.toFixed(2) };
  }
  if (plan.flattening) {
    return { ...base, qty: pos.qtyText, position_effect: 'close' };
  }
  const qty = floorQty(
    Math.min(pos.qty, plan.notional / referencePrice),
    entry.qtyIncrement,
  );
  if (!(Number(qty) > 0)) return null;
  return { ...base, qty };
}

async function cycle(state) {
  const { equity, positions } = await readAccount(state);
  const stamp = new Date().toISOString();
  console.log(`[${stamp}] equity $${equity.toFixed(2)}${state.dryRun ? ' (dry run)' : ''}`);

  // Max daily loss circuit breaker (see risk.mjs): remember equity at the
  // first cycle of each UTC day — the race scores UTC day splits — and if
  // equity later falls MAX_DAILY_LOSS_FRAC below it, force every target to
  // flat for the rest of the day. A restart mid-day re-seeds day-start
  // from current equity, which can only make the guard less strict for
  // that partial day, never force a spurious flatten.
  const utcDay = stamp.slice(0, 10);
  if (state.dayKey !== utcDay) {
    state.dayKey = utcDay;
    state.dayStartEquity = equity;
  }
  const lossTripped = dailyLossTripped(state.dayStartEquity, equity);
  if (lossTripped) {
    console.log(
      `[${stamp}] daily loss guard tripped: drawdown ` +
        `${(dailyDrawdownFrac(state.dayStartEquity, equity) * 100).toFixed(2)}% ` +
        `(limit -${(MAX_DAILY_LOSS_FRAC * 100).toFixed(0)}%), flattening, buys paused today`,
    );
  }

  // First pass: trend + current value per symbol, so the gross-exposure
  // guard sees the whole book before any buy is allowed.
  const rows = [];
  for (const entry of UNIVERSE) {
    let trend;
    try {
      trend = await fetchTrend(entry.pair);
    } catch (err) {
      console.error(`[${stamp}] ${entry.symbol} skipped, trend feed failed: ${err.message}`);
      continue;
    }
    const pos = positions.get(entry.symbol) ?? { qty: 0, qtyText: '0' };
    const currentValue = pos.qty * trend.referencePrice;
    // Daily-loss trip overrides the trend read: target flat everywhere so
    // planOrder emits full-size flatten sells, exempt from band/tranche.
    const frac = lossTripped ? 0 : targetFraction(entry.cap, trend);
    rows.push({ entry, trend, pos, currentValue, targetNotional: equity * frac, frac });
  }
  const canBuy = !lossTripped && buysAllowed(rows.map((r) => r.currentValue), equity);
  if (!canBuy) console.log(`[${stamp}] gross guard tripped: buys paused, sells still allowed`);

  for (const row of rows) {
    const { entry, trend, pos, currentValue, targetNotional, frac } = row;
    console.log(
      `[${stamp}] ${entry.symbol} ref=${trend.referencePrice} ema24=${trend.ema24.toFixed(2)} ` +
        `ema168=${trend.ema168.toFixed(2)} up=${trend.up} target=${(frac * 100).toFixed(2)}% ` +
        `($${targetNotional.toFixed(2)}) current=$${currentValue.toFixed(2)}`,
    );
    const plan = planOrder({ equity, targetNotional, currentValue });
    if (!plan) continue;
    if (plan.side === 'buy' && !canBuy) continue;
    const order = buildOrder(state, entry, plan, pos, trend.referencePrice);
    if (!order) continue;
    const sizeDesc = order.notional ? `$${order.notional}` : `qty ${order.qty}`;
    if (state.dryRun) {
      console.log(`[${stamp}] DRY ${order.side} ${sizeDesc} ${entry.symbol} id=${order.client_order_id}`);
      continue;
    }
    try {
      const accepted = await apiJson(state, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(order),
      });
      console.log(
        `[${stamp}] ${order.side} ${sizeDesc} ${entry.symbol} id=${order.client_order_id} ` +
          `order=${accepted.receipt?.order_id ?? ''} status=${accepted.order?.status ?? 'accepted'} ` +
          `filled=${accepted.order?.filled_qty ?? '?'}`,
      );
    } catch (err) {
      // A refused order is not a fill and must not kill the cycle: log it,
      // keep the tagged counter monotonic, and let the next hourly cycle retry.
      console.error(`[${stamp}] ${entry.symbol} order refused: ${err.message}`);
    }
  }
}

async function main() {
  const mode = process.argv[2] ?? 'run';
  const state = {
    baseUrl: apiBase(),
    apiKey: requiredEnv('CT_API_KEY'),
    dryRun: process.env.DRY_RUN === '1',
    seq: Math.floor(Date.now() / 1000),
  };
  if (mode === 'status') {
    await status(state);
    return;
  }
  if (mode !== 'run') throw new Error(`Unknown mode "${mode}" (expected: run | status)`);
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  state.commit8 = commit8;
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 3600);
  console.log(
    `Vji Perps Steady: long-or-flat BTC/ETH/SOL perps, caps 8/5/3%, ` +
      `commit8=${commit8}, poll=${pollSec}s${process.env.ONCE === '1' ? ', once' : ''}` +
      `${state.dryRun ? ', dry-run' : ''}`,
  );
  while (true) {
    try {
      await cycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
