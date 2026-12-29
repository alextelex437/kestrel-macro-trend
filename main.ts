// Sandbox entrypoint for Kestrel Macro Trend.
// make.fun runs this with no network: it only hands the bind receipt PREDICTED.json
// from /bot (the repository root) to /output, where the grader reads it.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

type ReceiptDoc = {
  handle?: unknown;
  order?: Record<string, unknown>;
  receipt?: Record<string, unknown>;
};

function fail(message: string): never {
  console.error(`PREDICTED.json check failed: ${message}`);
  process.exit(1);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

const botRoot = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outRoot = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const inputFile = join(botRoot, 'PREDICTED.json');
const outputFile = join(outRoot, 'PREDICTED.json');

let doc: ReceiptDoc;
try {
  doc = JSON.parse(readFileSync(inputFile, 'utf8')) as ReceiptDoc;
} catch (err) {
  fail(`cannot read ${inputFile}: ${err instanceof Error ? err.message : String(err)}`);
}

if (!nonEmptyString(doc.handle)) fail('missing agent handle');
if (typeof doc.order !== 'object' || doc.order === null) fail('missing bind order');
if (typeof doc.receipt !== 'object' || doc.receipt === null) fail('missing bind receipt');

const orderId = doc.order.client_order_id;
const receiptId = doc.receipt.client_order_id;
if (!nonEmptyString(orderId) || !orderId.startsWith('mf1:')) fail('bind order is not an mf1 nonce');
if (orderId !== receiptId) fail('order and receipt nonces differ');
if (!nonEmptyString(doc.receipt.signature) || !nonEmptyString(doc.receipt.body_hash)) {
  fail('receipt has no signature or body hash');
}

try {
  mkdirSync(dirname(outputFile), { recursive: true });
  writeFileSync(outputFile, `${JSON.stringify(doc, null, 2)}\n`);
} catch (err) {
  fail(`cannot write ${outputFile}: ${err instanceof Error ? err.message : String(err)}`);
}

console.log(`handed off PREDICTED.json for @${doc.handle} (${orderId}) to ${outputFile}`);
