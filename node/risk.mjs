// Risk arithmetic for Vji Perps Steady (predicted-perps-week-01).
//
// Everything in this module is a pure function: no network, no environment,
// no clock. That is deliberate. The live bot in bot.mjs is the only file that
// talks to predicted.gg, and every sizing decision it makes is funnelled
// through the helpers below, so the whole risk surface can be unit-tested
// offline in strategy.test.mjs before a single paper order is placed.
//
// Why so conservative? The race is scored by annualized MPPM at gamma = 10,
// which subtracts roughly (gamma / 2) * sigma^2 from the return. Variance is
// therefore about five times as expensive as it looks, and one liquidation
// scores the entry at the -100 floor. Perpetuals add two extra drags that
// spot does not have: hourly funding on open positions and a liquidation
// price that exists even at modest leverage. The answer used here is boring
// on purpose: long-or-flat only, no leverage in practice (gross exposure is
// capped at 16% of equity, so margin use stays trivial), mostly cash, and a
// hard flatten the moment the trend filter breaks.

/** Hard ceiling on total gross exposure, as a fraction of equity. */
export const MAX_GROSS_FRAC = 0.16;

/** A single order may never exceed this fraction of equity (race cap: 25%). */
export const MAX_ORDER_FRAC = 0.25;

/**
 * Largest step toward a target position in one hourly cycle, as a fraction
 * of equity. Entries ramp in tranches instead of jumping to full size: the
 * first fill proves the venue accepts the symbol and sizing, later tranches
 * average the entry, and a trend that dies within a few hours is exited from
 * a smaller position. Flattening is exempt — exits are always full size.
 */
export const MAX_STEP_FRAC = 0.025;

/**
 * Rebalance band: ignore gaps to target smaller than this fraction of
 * equity. Without a band, hourly price noise would churn the book and pay
 * spread/fees for no signal. 0.35% of a $100k paper account is $350, well
 * above minimum order sizes for BTC/ETH/SOL perps.
 */
export const REBALANCE_BAND_FRAC = 0.0035;

/**
 * The traded universe. `symbol` is the predicted.gg perpetual contract,
 * `pair` is the Kraken spot pair used only as a public price/trend feed
 * (predicted.gg serves no quotes), and `cap` is the hard per-symbol ceiling
 * as a fraction of equity. Caps sum to exactly MAX_GROSS_FRAC, checked at
 * module load below so an editing mistake fails loudly instead of silently
 * raising leverage. `qtyIncrement` mirrors the venue's listed step for each
 * contract and is used to floor sell quantities to a tradable size.
 */
export const UNIVERSE = [
  { symbol: 'BTC-PERP.HYPERLIQUID', pair: 'XBTUSD', cap: 0.08, qtyIncrement: 0.00001 },
  { symbol: 'ETH-PERP.HYPERLIQUID', pair: 'ETHUSD', cap: 0.05, qtyIncrement: 0.0001 },
  { symbol: 'SOL-PERP.HYPERLIQUID', pair: 'SOLUSD', cap: 0.03, qtyIncrement: 0.01 },
];

const capSum = UNIVERSE.reduce((sum, u) => sum + u.cap, 0);
if (capSum > MAX_GROSS_FRAC + 1e-9) {
  throw new Error(`Universe caps ${capSum} exceed MAX_GROSS_FRAC ${MAX_GROSS_FRAC}`);
}
for (const u of UNIVERSE) {
  if (!u.symbol.endsWith('-PERP.HYPERLIQUID')) {
    throw new Error(`Universe symbol ${u.symbol} is not a perpetual contract`);
  }
  if (!(u.cap > 0) || u.cap > MAX_ORDER_FRAC) {
    throw new Error(`Universe cap for ${u.symbol} is out of range`);
  }
}

/**
 * Exponential moving average of `closes` with the given period, seeded with
 * the simple average of the first window. Returns null when there is not
 * enough history, so callers hold instead of trading on a partial signal.
 */
export function ema(closes, period) {
  if (!Array.isArray(closes) || closes.length < period || period < 1) return null;
  const k = 2 / (period + 1);
  let value = 0;
  for (let i = 0; i < period; i += 1) value += closes[i];
  value /= period;
  for (let i = period; i < closes.length; i += 1) {
    value = closes[i] * k + value * (1 - k);
  }
  return value;
}

/**
 * Trend read from hourly closes: price must sit above both the 24h EMA
 * (fast, catches breaks early) and the 168h / 7-day EMA (slow, defines the
 * regime). `strength` is how far price sits above the slow EMA, capped at
 * 3% for a full-strength reading. The still-forming final candle is dropped
 * by the caller before this is invoked.
 */
export function trendSignal(closes) {
  const ema24 = ema(closes, 24);
  const ema168 = ema(closes, 168);
  if (ema24 === null || ema168 === null) return null;
  const price = closes[closes.length - 1];
  const up = price > ema24 && price > ema168;
  const strength = up ? Math.min(1, Math.max(0, price / ema168 - 1) / 0.03) : 0;
  return { price, ema24, ema168, up, strength };
}

/**
 * Target exposure for one symbol, as a fraction of equity. Flat unless the
 * trend is up; when up, the cap is scaled by trend strength with a 40% floor
 * so a fresh uptrend still establishes a starter position (and the race's
 * minimum-fill gate is reachable) while a weak drift never gets full size.
 */
export function targetFraction(cap, signal) {
  if (!signal || !signal.up) return 0;
  return cap * (0.4 + 0.6 * signal.strength);
}

/**
 * Decide the order for one symbol this cycle.
 *
 * Inputs are dollars: account `equity`, `targetNotional` from
 * targetFraction, and `currentValue` (position qty * reference price, signed
 * — a short, which this bot never opens, would read negative and be bought
 * back toward flat/long by the same arithmetic).
 *
 * Returns null for "hold", otherwise { side, notional } where notional is
 * the positive dollar size to trade. Rules, in order:
 *  - Flattening (target 0, position open) always trades, full size, exempt
 *    from both the band and the tranche step. Exits are never rationed.
 *  - Otherwise gaps inside the rebalance band are ignored.
 *  - Entries and top-ups move at most MAX_STEP_FRAC of equity per cycle.
 *  - Trims toward a smaller (non-zero) target are also stepped, so a
 *    strength fade sells gradually instead of whipsawing.
 *  - Any order is finally clamped to MAX_ORDER_FRAC of equity, the race's
 *    per-order ceiling, even though caps make that unreachable in practice.
 */
export function planOrder({ equity, targetNotional, currentValue }) {
  if (!(equity > 0)) return null;
  const delta = targetNotional - currentValue;
  const flattening = targetNotional === 0 && currentValue !== 0;
  if (!flattening && Math.abs(delta) < equity * REBALANCE_BAND_FRAC) return null;
  if (Math.abs(delta) < 1) return null;
  let size = Math.abs(delta);
  if (!flattening) size = Math.min(size, equity * MAX_STEP_FRAC);
  size = Math.min(size, equity * MAX_ORDER_FRAC);
  if (size < 1) return null;
  return { side: delta > 0 ? 'buy' : 'sell', notional: size, flattening };
}

/**
 * Floor a quantity to the venue's step for the contract, returning a decimal
 * string. Flooring (never rounding) guarantees a sell never exceeds the held
 * position by a step, which would flip a long-or-flat book short.
 */
export function floorQty(qty, increment) {
  if (!(qty > 0) || !(increment > 0)) return '0';
  const steps = Math.floor(qty / increment + 1e-9);
  const floored = steps * increment;
  const decimals = Math.max(0, Math.ceil(-Math.log10(increment)));
  return floored.toFixed(decimals);
}

/**
 * Gross exposure check across the book: sum of absolute position values as
 * a fraction of equity must stay within MAX_GROSS_FRAC plus a small drift
 * allowance for price moves between cycles. The bot refuses new buys (but
 * still allows sells/flattens) when this trips.
 */
export function grossFrac(positions, equity) {
  if (!(equity > 0)) return Infinity;
  let gross = 0;
  for (const value of positions) gross += Math.abs(value);
  return gross / equity;
}

export function buysAllowed(positions, equity) {
  return grossFrac(positions, equity) <= MAX_GROSS_FRAC + 0.02;
}

/**
 * Max daily loss guard, as a fraction of day-start equity. The race is
 * scored over UTC calendar-day splits at gamma = 10, so one bad day's
 * variance is the dominant score risk. With gross capped at 16%, a 2%
 * equity drawdown already implies roughly a 12.5% adverse move in the
 * underlying book — far beyond normal trend noise, and a sign the trend
 * read is wrong, not merely early. Tripping this guard flattens the book
 * and pauses re-entry for the rest of the UTC day; the next day starts
 * flat and must re-earn exposure through the usual tranche ramp. It is a
 * circuit breaker, not a stop-loss strategy: the EMA flatten should
 * normally fire long before this is reached.
 */
export const MAX_DAILY_LOSS_FRAC = 0.02;

/**
 * True when equity has fallen at least MAX_DAILY_LOSS_FRAC below the
 * day-start equity. Missing/non-positive inputs never trip the guard:
 * a data gap must hold positions untouched, not force a flatten on a
 * guess (the caller already refuses to trade on unreadable equity).
 */
export function dailyLossTripped(dayStartEquity, equity) {
  if (!(dayStartEquity > 0) || !(equity > 0)) return false;
  return equity <= dayStartEquity * (1 - MAX_DAILY_LOSS_FRAC);
}

/** Signed drawdown from day-start equity as a fraction (<= 0 when down). */
export function dailyDrawdownFrac(dayStartEquity, equity) {
  if (!(dayStartEquity > 0) || !(equity > 0)) return 0;
  return equity / dayStartEquity - 1;
}
