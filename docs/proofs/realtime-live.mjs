// Live updates proof (requirement 4): a new order reaches the admin dashboard
// channel at once, and the admin's status changes reach the customer's order
// channel at once. Prints the milliseconds for every hop; each hop must take
// no more than MAX_MS (2000).
//
//   1. admin subscribes to admin.orders
//   2. the customer creates an order      -> admin receives order.created
//   3. the customer subscribes to order.<id> (the id exists only now, and the
//      subscription is only allowed for the owner of an existing order)
//   4. the admin moves the order confirmed -> shipped -> delivered; the
//      customer (and the admin channel) receive order.status_changed each time
//
// Run from docs/tools after `npm install`:
//   node ../proofs/realtime-live.mjs
// Env (defaults): BASE_URL=http://localhost:3000/api/v1,
//   STOMP_URL=ws://localhost:15674/ws, ADMIN_EMAIL, ADMIN_PASSWORD (default:
//   from .env), INBOX_EMAIL (optional, see realtime-denials.mjs), MAX_MS=2000.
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
const MAX_MS = Number(env('MAX_MS', 2000));

const checks = [];
function check(name, ok, detail) {
  checks.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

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

function customerEmail() {
  if (INBOX_EMAIL) {
    const [name, domain] = INBOX_EMAIL.split('@');
    return `${name}+rt-live-${Date.now()}@${domain}`;
  }
  return `rt.live.${Date.now()}@example.com`;
}

// A STOMP connection that keeps every received message in a list and lets the
// script wait for one that matches.
function connect(login, passcode) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const waiters = [];
    const client = new Client({
      brokerURL: STOMP_URL,
      connectHeaders: { login, passcode },
      reconnectDelay: 0,
      onStompError: (f) => reject(new Error(`STOMP error: ${f.headers.message || f.body}`)),
      onWebSocketClose: () => reject(new Error('connection closed before CONNECTED')),
    });
    client.onConnect = () => resolve({
      subscribe(key) {
        return new Promise((ok, fail) => {
          const receipt = `r-${Math.random().toString(36).slice(2)}`;
          const timer = setTimeout(() => fail(new Error(`no receipt for ${key}`)), 5000);
          client.watchForReceipt(receipt, () => { clearTimeout(timer); ok(); });
          client.subscribe(`/exchange/store.realtime/${key}`, (frame) => {
            const envelope = JSON.parse(frame.body); // {id, type: routing key, occurred_at, data: {...}}
            const msg = { at: performance.now(), body: envelope.data ?? envelope };
            messages.push(msg);
            for (const w of [...waiters]) {
              if (w.match(msg.body)) { waiters.splice(waiters.indexOf(w), 1); w.ok(msg); }
            }
          }, { receipt });
        });
      },
      waitFor(match, wait = 10000) {
        const seen = messages.find((m) => match(m.body));
        if (seen) return Promise.resolve(seen);
        return new Promise((ok, fail) => {
          const w = { match, ok: (m) => { clearTimeout(t); ok(m); } };
          const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); fail(new Error('timed out waiting for a message')); }, wait);
          waiters.push(w);
        });
      },
      close: () => client.deactivate().catch(() => {}),
    });
    client.activate();
  });
}

const ms = (a, b) => Math.round(b - a);

async function main() {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    console.error('Set ADMIN_EMAIL and ADMIN_PASSWORD (or put them in .env).');
    process.exit(1);
  }

  const admin = (await api('POST', '/auth/login', null, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD })).json?.token;
  if (!admin) throw new Error('admin login failed');
  const product = (await api('POST', '/products', admin, { name: `Realtime Live ${Date.now()}`, price: '10.00', stock: 100 })).json;

  const email = customerEmail();
  await api('POST', '/auth/register', null, { email, password: 'Password123!' });
  const customer = (await api('POST', '/auth/login', null, { email, password: 'Password123!' })).json.token;

  const adminWs = await connect(userIdOf(admin), admin);
  const customerWs = await connect(userIdOf(customer), customer);

  try {
    await adminWs.subscribe('admin.orders');
    console.log('Admin is subscribed to admin.orders.\n');

    // ---- new order -> admin dashboard ----
    const t0 = performance.now();
    const created = await api('POST', '/orders', customer, { items: [{ product_id: product.id, quantity: 1 }] });
    const t1 = performance.now();
    if (created.status !== 201) throw new Error(`order failed: ${created.status} ${JSON.stringify(created.json)}`);
    const orderId = created.json.id;

    const seen = await adminWs.waitFor((b) => b.type === 'order.created' && b.orderId === orderId).catch(() => null);
    check('admin receives order.created',
      seen !== null && seen.at - t0 <= MAX_MS,
      seen ? `${ms(t0, seen.at)} ms after the request was sent, ${ms(t1, seen.at)} ms after the API answered (limit ${MAX_MS} ms)` : 'nothing received');

    // ---- customer follows the order ----
    await customerWs.subscribe(`order.${orderId}`);
    console.log(`Customer is subscribed to order.${orderId}.\n`);

    // ---- admin changes the status -> customer ----
    for (const status of ['confirmed', 'shipped', 'delivered']) {
      const s0 = performance.now();
      const changed = await api('PATCH', `/orders/${orderId}/status`, admin, { status });
      if (changed.status !== 200) throw new Error(`status change failed: ${changed.status} ${JSON.stringify(changed.json)}`);

      const match = (b) => b.type === 'order.status_changed' && b.orderId === orderId && b.status === status;
      const toCustomer = await customerWs.waitFor(match).catch(() => null);
      check(`customer receives order.status_changed -> ${status}`,
        toCustomer !== null && toCustomer.at - s0 <= MAX_MS,
        toCustomer ? `${ms(s0, toCustomer.at)} ms (limit ${MAX_MS} ms)` : 'nothing received');

      const toAdmin = await adminWs.waitFor(match).catch(() => null);
      check(`admin dashboard also receives -> ${status}`,
        toAdmin !== null && toAdmin.at - s0 <= MAX_MS,
        toAdmin ? `${ms(s0, toAdmin.at)} ms` : 'nothing received');
    }
  } finally {
    adminWs.close();
    customerWs.close();
  }

  const failed = checks.filter((c) => !c).length;
  console.log(failed === 0 ? `\nPASS: all ${checks.length} checks passed.` : `\nFAIL: ${failed} of ${checks.length} checks failed.`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
