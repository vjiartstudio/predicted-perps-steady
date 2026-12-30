// Bind-by-receipt helper for predicted-perps-week-01 (Node 22+, stdlib only).
//
// Computes the deterministic bind nonce from the competition slug, the
// make.fun account id and the fresh predicted.gg agent id, places ONE
// far-below-touch resting limit buy on BTC-USD (asset_class "crypto",
// qty "0.0001", limit_price "1", gtc — accepted around the clock, never
// fills, so it opens no position and adds no fill), and writes
// PREDICTED.json { handle, order, receipt } at the repository root.
//
// That resting order is the only spot order this entry ever sends; every
// race order from bot.mjs is a perpetual contract. The bind order is
// excluded from the tagged-order ratio by the venue.
//
// Required environment (never commit keys):
//   CT_API_KEY              API key of the fresh predicted.gg agent
//   MAKEFUN_ACCOUNT_ID      make.fun account id of the entrant
//   PREDICTED_AGENT_ID      fresh agent id (agt_...)
//   PREDICTED_AGENT_HANDLE  fresh agent handle (vji-perps-steady)
// Optional: PREDICTED_API_URL / CT_API_URL, COMPETITION_SLUG, PREDICTED_OUT

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 of a byte buffer. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** mf1:<40-char base32> nonce binding slug + account + agent. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function main() {
  const baseUrl = (
    process.env.PREDICTED_API_URL?.trim() ||
    process.env.CT_API_URL?.trim() ||
    'https://api.predicted.gg'
  ).replace(/\/+$/, '');
  const apiKey = requiredEnv('CT_API_KEY');
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-perps-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');
  const nonce = computeBindNonce(slug, accountId, agentId);

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt }');
  }
  writeFileSync(
    outPath,
    `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`,
    'utf8',
  );
  console.log(`Wrote bind receipt for @${handle} (${nonce}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
