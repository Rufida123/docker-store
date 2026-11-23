// No-loss proof for the mail worker (requirement 4): stop the worker, create
// orders, check that RabbitMQ keeps the messages, start the worker, check that
// every message is consumed and nothing reached the dead-letter queue.
//
// Run from the repository root (needs the stack up and the docker CLI):
//   node docs/proofs/worker-no-loss.js [orders]        (default 3 orders)
//
// Steps: stop `worker` -> create N orders -> wait for mail.order_events to hold
// N more ready messages -> start `worker` -> wait for 0 ready and 0
// unacknowledged -> print the store.dlq depth. Then YOU check the inbox for N
// emails. The worker is started again at the end, even when a step failed.
//
// Env (defaults): BASE_URL=http://localhost:3000/api/v1, ADMIN_EMAIL,
//   ADMIN_PASSWORD, RABBITMQ_MGMT_URL=http://localhost:15672, RABBITMQ_USER,
//   RABBITMQ_PASSWORD (the credentials default from .env),
//   INBOX_EMAIL (optional: the customer becomes name+tag@domain so the emails
//   land in one real inbox), WAIT_SECONDS=90.
// Plain Node (18+), no dependencies.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const dotenv = Object.fromEntries(
  (fs.existsSync(path.join(ROOT, '.env')) ? fs.readFileSync(path.join(ROOT, '.env'), 'utf8') : '')
    .split(/\r?\n/)
    .map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l.trim()))
    .filter(Boolean)
    .map((m) => [m[1], m[2]])
);
const env = (k, d) => process.env[k] || dotenv[k] || d;

const BASE_URL = env('BASE_URL', 'http://localhost:3000/api/v1');
const ADMIN_EMAIL = env('ADMIN_EMAIL');
const ADMIN_PASSWORD = env('ADMIN_PASSWORD');
const MGMT = env('RABBITMQ_MGMT_URL', 'http://localhost:15672');
const MGMT_AUTH = 'Basic ' + Buffer.from(`${env('RABBITMQ_USER', '')}:${env('RABBITMQ_PASSWORD', '')}`).toString('base64');
const INBOX_EMAIL = env('INBOX_EMAIL');
const WAIT_MS = Number(env('WAIT_SECONDS', 90)) * 1000;
const N = Number(process.argv[2] || 3);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const checks = [];
function check(name, ok, detail) {
  checks.push(ok);
  console.log(`   ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const compose = (...args) => execFileSync('docker', ['compose', ...args], { cwd: ROOT, stdio: 'pipe' }).toString();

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

async function queue(name) {
  const res = await fetch(`${MGMT}/api/queues/%2F/${name}`, { headers: { Authorization: MGMT_AUTH } });
  if (!res.ok) throw new Error(`management API ${name}: HTTP ${res.status}`);
  return res.json();
}

// Queue statistics are refreshed by RabbitMQ every few seconds, so poll.
async function waitFor(name, predicate, label) {
  const deadline = Date.now() + WAIT_MS;
  let q;
  while (Date.now() < deadline) {
    q = await queue(name);
    if (predicate(q)) return q;
    await sleep(1000);
  }
  throw new Error(`timeout: ${label} (last: ready=${q?.messages_ready}, unacked=${q?.messages_unacknowledged})`);
}

async function main() {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    console.error('Set ADMIN_EMAIL and ADMIN_PASSWORD (or put them in .env).');
    process.exit(1);
  }

  const admin = (await api('POST', '/auth/login', null, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD })).json?.token;
  if (!admin) throw new Error('admin login failed');
  const product = (await api('POST', '/products', admin, { name: `No Loss ${Date.now()}`, price: '10.00', stock: 100 })).json;

  let email = `noloss.${Date.now()}@example.com`;
  if (INBOX_EMAIL) { const [n, d] = INBOX_EMAIL.split('@'); email = `${n}+noloss-${Date.now()}@${d}`; }
  await api('POST', '/auth/register', null, { email, password: 'Password123!' });
  const customer = (await api('POST', '/auth/login', null, { email, password: 'Password123!' })).json.token;

  const dlqBefore = (await queue('store.dlq')).messages;

  try {
    console.log('1. Stopping the worker...');
    compose('stop', 'worker');
    // Let RabbitMQ refresh its statistics so the starting depth is trustworthy.
    await sleep(6000);
    const baseline = (await queue('mail.order_events')).messages_ready;
    console.log(`   mail.order_events holds ${baseline} message(s) before the orders.`);

    console.log(`2. Creating ${N} orders (customer ${email})...`);
    for (let i = 0; i < N; i++) {
      const r = await api('POST', '/orders', customer, { items: [{ product_id: product.id, quantity: 1 }] });
      if (r.status !== 201) throw new Error(`order ${i + 1} failed: ${r.status} ${JSON.stringify(r.json)}`);
    }

    console.log('3. Waiting for the messages to sit in the queue...');
    try {
      const waiting = await waitFor('mail.order_events', (q) => q.messages_ready === baseline + N, `messages_ready == ${baseline + N}`);
      check('messages wait in mail.order_events while the worker is down', true, `messages_ready = ${waiting.messages_ready}`);
    } catch (e) {
      check('messages wait in mail.order_events while the worker is down', false, e.message);
    }

    console.log('4. Starting the worker...');
    compose('start', 'worker');

    console.log('5. Waiting for the queue to drain...');
    try {
      await waitFor('mail.order_events', (q) => q.messages_ready === 0 && q.messages_unacknowledged === 0, 'queue drained');
      check('worker consumes everything after it starts', true, 'messages_ready = 0, messages_unacknowledged = 0');
    } catch (e) {
      check('worker consumes everything after it starts', false, e.message);
    }

    await sleep(6000); // statistics refresh
    const dlq = (await queue('store.dlq')).messages;
    check('nothing new reached the dead-letter queue', dlq === dlqBefore,
      `store.dlq depth = ${dlq}${dlqBefore ? ` (was ${dlqBefore} before this run)` : ''}`);

    console.log(`\nNow check the inbox of ${INBOX_EMAIL || 'the customer address above'}: ${N} "We received your order" emails must be there, none duplicated.`);
  } finally {
    // Leave the system as found: the worker runs.
    try { compose('start', 'worker'); } catch (e) { console.error('Could not start the worker again:', e.message); }
  }

  const failed = checks.filter((c) => !c).length;
  console.log(failed === 0 ? '\nPASS: queue-side checks passed (the inbox check is manual).' : `\nFAIL: ${failed} check(s) failed.`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
