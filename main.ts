// Sandbox entrypoint for the make.fun bind-by-receipt handoff.
// Node 22 standard library only; no network calls, no external packages.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const NONCE_PREFIX = 'mf1:';

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reject(reason: string): never {
  console.error(`PREDICTED.json rejected: ${reason}`);
  process.exit(1);
}

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(botDir, 'PREDICTED.json');
const target = join(outDir, 'PREDICTED.json');

let contents: string;
try {
  contents = readFileSync(source, 'utf8');
} catch (error) {
  reject(`cannot load ${source}: ${describe(error)}`);
}

let parsed: unknown;
try {
  parsed = JSON.parse(contents);
} catch (error) {
  reject(`cannot parse ${source}: ${describe(error)}`);
}

if (!isObject(parsed)) reject('root value is not a JSON object');

const handle = parsed.handle;
const order = parsed.order;
const receipt = parsed.receipt;

if (!isNonBlank(handle)) reject('handle is absent');
if (!isObject(order)) reject('order is absent');
if (!isObject(receipt)) reject('receipt is absent');

const nonce = order.client_order_id;
if (!isNonBlank(nonce) || !nonce.startsWith(NONCE_PREFIX) || nonce === NONCE_PREFIX) {
  reject('order.client_order_id is not an mf1: nonce');
}
if (receipt.client_order_id !== nonce) reject('order and receipt nonces do not match');
if (!isNonBlank(receipt.signature)) reject('receipt.signature is absent');
if (!isNonBlank(receipt.body_hash)) reject('receipt.body_hash is absent');

try {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, 'utf8');
} catch (error) {
  reject(`cannot write ${target}: ${describe(error)}`);
}

console.log(`delivered bind receipt for ${handle} (${nonce}) to ${target}`);
