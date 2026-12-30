// Sandbox entrypoint for predicted-perps-week-01 (Node 22, stdlib only).
//
// The grading sandbox runs this file offline with env_secrets: false, so it
// cannot trade and must not try. Its whole job is to prove the bind receipt
// is well-formed and hand it to the grader: validate PREDICTED.json in the
// repository root, then copy it to /output/PREDICTED.json. Live paper
// trading happens on the entrant's own machine via node/bot.mjs, where the
// API key lives in the environment and is never committed.
//
// Validation is strict about shape and deliberately ignorant about contents:
// a non-empty handle, a bind order whose client_order_id matches the mf1:
// nonce format (40 lowercase base32 characters), a non-empty receipt with an
// order_id, and a file under 16 KiB. Signature verification is the grader's
// job; duplicating it here would only add a second place for rules to drift.

import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Overridable so the entrypoint can be exercised locally against a scratch
// tree without touching the real /bot or /output.
const REPO_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const RECEIPT_FILENAME = 'PREDICTED.json';
const MAX_RECEIPT_BYTES = 16384;
const BIND_NONCE_PATTERN = /^mf1:[a-z2-7]{40}$/;

/** Print a uniform failure line and exit non-zero; never returns. */
function reject(reason: string): never {
  console.error(`PREDICTED.json invalid: ${reason}`);
  process.exit(1);
}

/** Narrow an unknown JSON value to a plain object, or reject the receipt. */
function asRecord(value: unknown, fieldName: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    reject(`missing "${fieldName}" object`);
  }
  return value as Record<string, unknown>;
}

/** Require a non-empty string field on a record, returning it trimmed. */
function requireText(record: Record<string, unknown>, fieldName: string): string {
  const value = record[fieldName];
  if (typeof value !== 'string' || value.trim() === '') {
    reject(`missing non-empty "${fieldName}"`);
  }
  return (value as string).trim();
}

const sourcePath = join(REPO_DIR, RECEIPT_FILENAME);

// Size gate first: stat before reading so an oversized file is rejected
// without being loaded into memory.
let receiptBytes: number;
try {
  receiptBytes = statSync(sourcePath).size;
} catch (error) {
  reject(`cannot stat ${sourcePath}: ${(error as Error).message}`);
}
if (receiptBytes >= MAX_RECEIPT_BYTES) {
  reject(`${receiptBytes} bytes, must be under ${MAX_RECEIPT_BYTES}`);
}

let parsed: unknown;
try {
  parsed = JSON.parse(readFileSync(sourcePath, 'utf8'));
} catch (error) {
  reject(`not valid JSON: ${(error as Error).message}`);
}

const root = asRecord(parsed, 'root');
const handle = requireText(root, 'handle');

const order = asRecord(root.order, 'order');
const clientOrderId = requireText(order, 'client_order_id');
if (!BIND_NONCE_PATTERN.test(clientOrderId)) {
  reject('order.client_order_id must match ^mf1:[a-z2-7]{40}$');
}

const receipt = asRecord(root.receipt, 'receipt');
if (Object.keys(receipt).length === 0) {
  reject('missing non-empty "receipt" object');
}
requireText(receipt, 'order_id');

// Everything checks out: publish the receipt for the grader. The output
// directory is created recursively because the sandbox may hand us a fresh
// filesystem where /output does not exist yet.
mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(sourcePath, join(OUTPUT_DIR, RECEIPT_FILENAME));
} catch (error) {
  console.error(
    `PREDICTED.json could not be copied from ${REPO_DIR}: ${(error as Error).message}`,
  );
  process.exit(1);
}
console.log(
  `PREDICTED.json validated (${receiptBytes} bytes, @${handle}) and copied to ${OUTPUT_DIR}`,
);
