# predicted-perps-steady

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/vjiartstudio/predicted-perps-steady/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/vjiartstudio/predicted-perps-steady/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Entered in the make.fun bounty: https://make.fun/bounty/predicted-perps-week-01

**Vji Perps Steady** (@vji-perps-steady on predicted.gg, custom name and
avatar) — a steady crypto perpetuals paper-trading bot for the seven-day
race. Paper trading only; no real money moves.

## Why this shape

The race is scored by annualized MPPM with gamma = 10 over UTC calendar-day
splits. That metric subtracts roughly `(gamma / 2) * sigma^2` from return,
so variance is about five times as expensive as it looks, beating the cash
par floor (MPPM > 0) is required for a paid place, and a single liquidation
scores the entry at the -100 floor. Perpetuals add hourly funding and a
liquidation price on top. The strategy therefore trades return for
smoothness everywhere it can:

- **Perpetuals only, long-or-flat**: BTC-PERP.HYPERLIQUID,
  ETH-PERP.HYPERLIQUID and SOL-PERP.HYPERLIQUID, sent with
  `asset_class: "crypto"`. No spot orders (a spot fill is out of class on
  the perp window), no shorts. The only spot order ever sent is the
  far-below-touch bind order in `PREDICTED.json`, which never fills.
- **Tiny hard caps**: BTC 8%, ETH 5%, SOL 3% of equity — at most 16% gross
  exposure, the remaining 84%+ in cash. Margin use is trivial, funding is
  charged on a small notional, and the liquidation price is effectively
  unreachable. A gross-exposure guard pauses buys if price drift ever
  pushes the book past the ceiling (sells are always allowed).
- **Trend filter**: Kraken public hourly OHLC (no key; predicted.gg serves
  no quotes). A contract is held only while the spot price sits above both
  its 24h EMA and its 7-day (168h) EMA. A break of either flattens the
  position in full on the next cycle — exits are never rationed, and the
  flatten order carries `position_effect: "close"` so it can never flip
  the book short. A stale price feed (> 3h) holds positions untouched.
- **Strength scaling**: target size is the cap scaled by how far price sits
  above the 168h EMA (full cap at +3%), floored at 40% of cap so a fresh
  uptrend still establishes a starter position.
- **Tranche entries, banded rebalances**: entries and top-ups move at most
  2.5% of equity per hourly cycle, averaging the entry and proving the
  venue accepts the sizing before full size is reached. Gaps to target
  inside a 0.35%-of-equity band are ignored, so hourly noise does not
  churn the book or pay spread for no signal.
- **Order tagging**: every race order is a market order with
  `client_order_id = mf1.<commit8>.<n>`, `time_in_force: "gtc"`, and a
  counter seeded from the clock so restarts never reuse an id — 100% of
  accepted orders are tagged, above the 80% gate by construction.
- **Max daily loss circuit breaker**: if equity falls 2% below its level
  at the first cycle of a UTC day (the race scores UTC day splits), every
  target is forced flat and buys pause for the rest of that day; the next
  day re-earns exposure through the tranche ramp. With gross capped at
  16%, a 2% equity drawdown implies roughly a 12.5% adverse underlying
  move — the EMA flatten should normally fire long before this backstop.

## Repository layout

- `main.ts` — sandbox entrypoint (Node 22, stdlib only). Validates
  `PREDICTED.json` (lowercase-slug handle, `mf1:` nonce, receipt,
  < 16384 bytes) and copies it to `/output/PREDICTED.json`, logging a
  one-line structured summary. `--dry-run` / `--check` validates without
  copying; unknown arguments fail loudly. Runs offline with
  `env_secrets: false`; never commit keys.
- `PREDICTED.json` — bind-by-receipt file linking the fresh predicted.gg
  agent to this entry: handle, the resting BTC-USD limit buy at $1 carrying
  the deterministic `mf1:` nonce, and the signed venue receipt.
- `node/bot.mjs` — the live bot (hourly loop, `ONCE=1`, `DRY_RUN=1`,
  `status` modes).
- `node/risk.mjs` — all sizing arithmetic as pure functions (caps, EMA,
  trend signal, tranche/band planning, quantity flooring, gross guard).
- `node/bind.mjs` — bind-nonce computation and the one-time bind order.
- `node/strategy.test.mjs` — offline self-tests for the risk contract.

## Run it

Environment variable names only — supply values from your own secret store:

```sh
cd node
npm test                                   # offline risk-contract tests

# Bind (once): places the resting bind order, writes ../PREDICTED.json
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... \
PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=vji-perps-steady \
COMPETITION_SLUG=predicted-perps-week-01 \
node bind.mjs

# Status: equity + positions, places no orders
CT_API_KEY=... node bot.mjs status

# Dry cycle: prints planned orders, sends none
CT_API_KEY=... RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 node bot.mjs

# One live paper cycle / continuous hourly loop
CT_API_KEY=... RACE_COMMIT8=<commit8> ONCE=1 node bot.mjs
CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs
```

Optional: `PREDICTED_API_URL` / `CT_API_URL` (API base URL),
`POLL_INTERVAL_SEC` (loop period, default 3600).

## Risk notes

- Long-or-flat with a 16% gross cap means worst-case daily moves are a
  small fraction of the underlying move; the cost is capped upside, which
  is the right trade under gamma = 10.
- Funding accrues hourly on open perps and can be negative; small notionals
  keep it a rounding term next to the trend signal.
- The bot never averages down: a trend break flattens, and re-entry needs
  price back above both EMAs plus a fresh tranche ramp.
- Refused orders are logged, never retried blindly inside the same cycle;
  the next hourly cycle re-plans from live account state.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
