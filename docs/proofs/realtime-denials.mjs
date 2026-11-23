// Denial matrix for the real-time channel (requirement 4, permissions).
// For every row a FRESH Web-STOMP connection is opened (a refusal can close
// the connection), the action is tried, and the outcome is compared with the
// expected one. A refusal is a STOMP ERROR frame or a closed connection; a
// permitted action is a CONNECTED frame / a RECEIPT for the subscription.
//
//   no token / garbage token      -> connect refused
//   customer A, own order         -> subscribe allowed
//   customer A, B's order         -> refused
//   customer A, admin.orders      -> refused
//   customer A, "#" and "order.*" -> refused
//   customer A, publish to store.realtime / store.events -> refused
//   admin, admin.orders and any order.<id> -> allowed
//
// Run from docs/tools after `npm install`:
//   node ../proofs/realtime-denials.mjs
// Env (defaults): BASE_URL=http://localhost:3000/api/v1,
//   STOMP_URL=ws://localhost:15674/ws, ADMIN_EMAIL, ADMIN_PASSWORD (default:
//   from .env), INBOX_EMAIL (optional: customers become name+tag@domain so the
//   order emails land in one real inbox).
// Needs Node 22+ (global fetch and WebSocket) and @stomp/stompjs.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../tools/package.json', import.meta.url));
const { Client } = require('@stomp/stompjs');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dotenv = Object.fromEntries(
  (fs.existsSync(path.join(ROOT, '.env')) ? fs.readFileSync(path.join(ROOT, '.env'), 'utf8') : '')
    .split(/\r?\n/)
    .map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l.trim()))
    .filter(Boolean)
    .map((m) => [m[1], m[2]]),
);
const env = (k, d) => process.env[k] || dotenv[k] || d;

const BASE_URL = env('BASE_URL', 'http://localhost:3000/api/v1');
const STOMP_URL = env('STOMP_URL', 'ws://localhost:15674/ws');
const ADMIN_EMAIL = env('ADMIN_EMAIL');
const ADMIN_PASSWORD = env('ADMIN_PASSWORD');
const INBOX_EMAIL = env('INBOX_EMAIL');
const TIMEOUT_MS = 5000;

async function api(method, p, token, body) {
  const res = await fetch(BASE_URL + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

const userIdOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).sub;

function emailFor(tag) {
  if (INBOX_EMAIL) {
    const [name, domain] = INBOX_EMAIL.split('@');
    return `${name}+${tag}-${Date.now()}@${domain}`;
  }
  return `${tag}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`;
}

async function newCustomer(tag) {
  const email = emailFor(tag);
  const password = 'Password123!';
  const reg = await api('POST', '/auth/register', null, { email, password });
  if (reg.status !== 201) throw new Error(`register failed: ${reg.status} ${JSON.stringify(reg.json)}`);
  const login = await api('POST', '/auth/login', null, { email, password });
  return { token: login.json.token, id: userIdOf(login.json.token) };
}

// One fresh connection, one action. Resolves 'allowed', 'refused (...)' or 'timeout'.
function attempt(login, passcode, action) {
  return new Promise((resolve) => {
    let done = false;
    let connected = false;
    let timer;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.deactivate().catch(() => {});
      resolve(r);
    };
    const connectHeaders = {};
    if (login !== undefined) connectHeaders.login = login;
    if (passcode !== undefined) connectHeaders.passcode = passcode;

    const client = new Client({
      brokerURL: STOMP_URL,
      connectHeaders,
      reconnectDelay: 0,
      onConnect: () => {
        connected = true;
        if (!action) return finish('allowed');
        action(client, finish);
      },
      onStompError: (f) => finish(`refused (STOMP ERROR: ${f.headers.message || f.body || 'no message'})`),
      onWebSocketClose: () => finish(connected ? 'refused (connection closed)' : 'refused (connection closed before CONNECTED)'),
    });
    timer = setTimeout(() => finish('timeout'), TIMEOUT_MS);
    client.activate();
  });
}

const subscribeTo = (destination) => (client, finish) => {
  const receipt = `r-${Math.random().toString(36).slice(2)}`;
  client.watchForReceipt(receipt, () => finish('allowed'));
  client.subscribe(destination, () => {}, { receipt });
};

const publishTo = (destination) => (client, finish) => {
  const receipt = `r-${Math.random().toString(36).slice(2)}`;
  client.watchForReceipt(receipt, () => finish('allowed'));
  client.publish({ destination, body: '{"type":"forged"}', headers: { receipt } });
};

const results = [];
async function row(who, tries, expected, login, passcode, action) {
  const outcome = await attempt(login, passcode, action);
  const got = outcome === 'allowed' ? 'allowed' : outcome.startsWith('refused') ? 'refused' : 'timeout';
  const ok = got === expected;
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${who.padEnd(8)} ${tries.padEnd(44)} expected ${expected.padEnd(8)} got ${outcome}`);
}

async function main() {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    console.error('Set ADMIN_EMAIL and ADMIN_PASSWORD (or put them in .env).');
    process.exit(1);
  }

  const admin = (await api('POST', '/auth/login', null, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD })).json?.token;
  if (!admin) throw new Error('admin login failed');
  const adminId = userIdOf(admin);

  const product = (await api('POST', '/products', admin, { name: `Realtime Denials ${Date.now()}`, price: '10.00', stock: 100 })).json;
  const A = await newCustomer('rt-a');
  const B = await newCustomer('rt-b');
  const orderOf = async (c) => {
    const r = await api('POST', '/orders', c.token, { items: [{ product_id: product.id, quantity: 1 }] });
    if (r.status !== 201) throw new Error(`order failed: ${r.status} ${JSON.stringify(r.json)}`);
    return r.json.id;
  };
  const orderA = await orderOf(A);
  const orderB = await orderOf(B);
  console.log(`Setup: customer A order ${orderA}, customer B order ${orderB}\n`);

  const key = (k) => `/exchange/store.realtime/${k}`;

  await row('nobody', 'connect without a token', 'refused', undefined, undefined);
  await row('garbage', 'connect with a garbage token', 'refused', A.id, 'not.a.jwt');
  await row('A', 'connect with own token', 'allowed', A.id, A.token);
  await row('A', "subscribe order.<A's order>", 'allowed', A.id, A.token, subscribeTo(key(`order.${orderA}`)));
  await row('A', "subscribe order.<B's order>", 'refused', A.id, A.token, subscribeTo(key(`order.${orderB}`)));
  await row('A', 'subscribe admin.orders', 'refused', A.id, A.token, subscribeTo(key('admin.orders')));
  await row('A', 'subscribe #', 'refused', A.id, A.token, subscribeTo(key('#')));
  await row('A', 'subscribe order.*', 'refused', A.id, A.token, subscribeTo(key('order.*')));
  await row('A', 'publish to store.realtime / admin.orders', 'refused', A.id, A.token, publishTo(key('admin.orders')));
  await row('A', 'publish to store.events / order.created', 'refused', A.id, A.token, publishTo('/exchange/store.events/order.created'));
  await row('admin', 'subscribe admin.orders', 'allowed', adminId, admin, subscribeTo(key('admin.orders')));
  await row('admin', "subscribe order.<A's order>", 'allowed', adminId, admin, subscribeTo(key(`order.${orderA}`)));

  const failed = results.filter((r) => !r).length;
  console.log(failed === 0
    ? `\nPASS: all ${results.length} rows behaved as expected.`
    : `\nFAIL: ${failed} of ${results.length} rows did not behave as expected.`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
