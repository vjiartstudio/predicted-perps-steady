// Offline self-tests for the Vji Perps Steady risk arithmetic.
// Run with: node --test strategy.test.mjs   (from the node/ directory)
// No network, no keys: these tests pin the sizing contract that bot.mjs
// relies on, so a careless edit to caps, bands or tranche steps fails here
// instead of on the live paper account.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_DAILY_LOSS_FRAC,
  MAX_GROSS_FRAC,
  MAX_ORDER_FRAC,
  MAX_STEP_FRAC,
  REBALANCE_BAND_FRAC,
  UNIVERSE,
  buysAllowed,
  dailyDrawdownFrac,
  dailyLossTripped,
  ema,
  floorQty,
  grossFrac,
  planOrder,
  targetFraction,
  trendSignal,
} from './risk.mjs';
import { computeBindNonce, toLowerBase32 } from './bind.mjs';

const EQUITY = 100_000;

test('universe is perps only and caps sum to the gross ceiling', () => {
  assert.equal(UNIVERSE.length, 3);
  for (const u of UNIVERSE) assert.match(u.symbol, /-PERP\.HYPERLIQUID$/);
  const sum = UNIVERSE.reduce((s, u) => s + u.cap, 0);
  assert.ok(Math.abs(sum - MAX_GROSS_FRAC) < 1e-9, `caps sum ${sum}`);
  assert.ok(MAX_GROSS_FRAC <= 0.2, 'gross ceiling stays conservative');
});

test('ema needs a full window and tracks a rising series', () => {
  assert.equal(ema([1, 2, 3], 24), null);
  const rising = Array.from({ length: 200 }, (_, i) => 100 + i);
  const fast = ema(rising, 24);
  const slow = ema(rising, 168);
  assert.ok(fast > slow, 'fast EMA leads in an uptrend');
  assert.ok(fast < rising[rising.length - 1], 'EMA lags the last close');
});

test('trendSignal is up only above both EMAs', () => {
  const rising = Array.from({ length: 220 }, (_, i) => 100 * (1.001 ** i));
  const up = trendSignal(rising);
  assert.equal(up.up, true);
  assert.ok(up.strength > 0 && up.strength <= 1);
  const falling = Array.from({ length: 220 }, (_, i) => 100 * (0.999 ** i));
  const down = trendSignal(falling);
  assert.equal(down.up, false);
  assert.equal(down.strength, 0);
  assert.equal(trendSignal([1, 2, 3]), null);
});

test('targetFraction is flat when down and strength-scaled when up', () => {
  assert.equal(targetFraction(0.08, null), 0);
  assert.equal(targetFraction(0.08, { up: false, strength: 0 }), 0);
  const weak = targetFraction(0.08, { up: true, strength: 0 });
  const strong = targetFraction(0.08, { up: true, strength: 1 });
  assert.ok(Math.abs(weak - 0.032) < 1e-9, '40% floor of cap');
  assert.ok(Math.abs(strong - 0.08) < 1e-9, 'full cap at full strength');
});

test('planOrder ignores gaps inside the rebalance band', () => {
  const inside = EQUITY * REBALANCE_BAND_FRAC - 1;
  assert.equal(
    planOrder({ equity: EQUITY, targetNotional: inside, currentValue: 0 }),
    null,
  );
  assert.equal(planOrder({ equity: 0, targetNotional: 1000, currentValue: 0 }), null);
});

test('planOrder ramps entries in tranches, never above the order cap', () => {
  const plan = planOrder({ equity: EQUITY, targetNotional: 8000, currentValue: 0 });
  assert.equal(plan.side, 'buy');
  assert.equal(plan.flattening, false);
  assert.ok(Math.abs(plan.notional - EQUITY * MAX_STEP_FRAC) < 1e-9);
  assert.ok(plan.notional <= EQUITY * MAX_ORDER_FRAC);
  // A small top-up inside one tranche trades the exact gap.
  const topUp = planOrder({ equity: EQUITY, targetNotional: 3000, currentValue: 2000 });
  assert.equal(topUp.side, 'buy');
  assert.equal(topUp.notional, 1000);
});

test('planOrder flattens in full, exempt from band and tranche', () => {
  const big = planOrder({ equity: EQUITY, targetNotional: 0, currentValue: 8000 });
  assert.equal(big.side, 'sell');
  assert.equal(big.flattening, true);
  assert.equal(big.notional, 8000);
  // Even a dust position inside the band is closed on a trend break.
  const dust = planOrder({ equity: EQUITY, targetNotional: 0, currentValue: 50 });
  assert.equal(dust.side, 'sell');
  assert.equal(dust.notional, 50);
  // Nothing held, nothing to do.
  assert.equal(planOrder({ equity: EQUITY, targetNotional: 0, currentValue: 0 }), null);
});

test('planOrder trims gradually toward a smaller non-zero target', () => {
  const plan = planOrder({ equity: EQUITY, targetNotional: 1000, currentValue: 8000 });
  assert.equal(plan.side, 'sell');
  assert.equal(plan.flattening, false);
  assert.ok(Math.abs(plan.notional - EQUITY * MAX_STEP_FRAC) < 1e-9);
});

test('floorQty floors to the contract step and never rounds up', () => {
  assert.equal(floorQty(0.123456789, 0.00001), '0.12345');
  assert.equal(floorQty(1.23456, 0.0001), '1.2345');
  assert.equal(floorQty(12.345, 0.01), '12.34');
  assert.equal(floorQty(0.001, 0.01), '0.00');
  assert.equal(floorQty(0, 0.01), '0');
  assert.equal(floorQty(-5, 0.01), '0');
});

test('gross guard pauses buys only when the book is over the ceiling', () => {
  assert.equal(grossFrac([8000, 5000, 3000], EQUITY), 0.16);
  assert.equal(buysAllowed([8000, 5000, 3000], EQUITY), true);
  assert.equal(buysAllowed([20_000], EQUITY), false);
  assert.equal(buysAllowed([], EQUITY), true);
  assert.equal(grossFrac([1000], 0), Infinity);
});

test('daily loss guard trips only at the max daily loss', () => {
  assert.ok(MAX_DAILY_LOSS_FRAC > 0 && MAX_DAILY_LOSS_FRAC <= 0.05);
  assert.equal(dailyLossTripped(EQUITY, EQUITY), false);
  assert.equal(dailyLossTripped(EQUITY, EQUITY * 1.01), false, 'up day never trips');
  assert.equal(
    dailyLossTripped(EQUITY, EQUITY * (1 - MAX_DAILY_LOSS_FRAC) + 1),
    false,
    'just above the limit holds',
  );
  assert.equal(
    dailyLossTripped(EQUITY, EQUITY * (1 - MAX_DAILY_LOSS_FRAC)),
    true,
    'at the limit flattens',
  );
  assert.equal(dailyLossTripped(EQUITY, EQUITY * 0.9), true);
  // Unreadable inputs hold, never force a flatten on a guess.
  assert.equal(dailyLossTripped(0, EQUITY), false);
  assert.equal(dailyLossTripped(EQUITY, 0), false);
  assert.equal(dailyLossTripped(undefined, undefined), false);
  assert.ok(Math.abs(dailyDrawdownFrac(EQUITY, EQUITY * 0.98) + 0.02) < 1e-9);
  assert.equal(dailyDrawdownFrac(0, EQUITY), 0);
});

test('bind nonce matches the mf1 format and is deterministic', () => {
  const nonce = computeBindNonce('predicted-perps-week-01', 'acct-example', 'agt_example');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(
    nonce,
    computeBindNonce('predicted-perps-week-01', 'acct-example', 'agt_example'),
  );
  assert.notEqual(
    nonce,
    computeBindNonce('predicted-perps-week-01', 'acct-example', 'agt_other'),
  );
  // RFC 4648 base32 of "f" is "my======"; unpadded lowercase is "my".
  assert.equal(toLowerBase32(Buffer.from('f')), 'my');
  assert.equal(toLowerBase32(Buffer.from('foobar')), 'mzxw6ytboi');
});
