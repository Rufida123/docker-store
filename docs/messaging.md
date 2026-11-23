# Asynchronous queues and real-time (RabbitMQ)

What can happen in the background does; what matters reaches the screen at once.
When an order is created or changes status, the app publishes an event to
**RabbitMQ** and answers the user without waiting. A separate **mail worker**
sends the confirmation email, and browsers watching an order (customer) or the
dashboard (admin) get the change pushed over **Web-STOMP**, after Laravel has
checked who they are and what they may listen to.

## Architecture

```
                         HTTP (ids + status only, never personal data)
 Browser (customer) <------------------------------------------+
 Browser (admin)    <--------------------------------------+   |
        |  ws://host:15674/ws  (STOMP: login = user id,     |   |
        |   passcode = access token)                         |   |
        v                                                    |   |
  +---------------------------------------------------------------------+
  |                          RabbitMQ 3.13                              |
  |                                                                     |
  |  store.realtime (topic)  --> temp queue per browser subscription    |
  |      keys: order.<orderId>, admin.orders                            |
  |                                                                     |
  |  store.events (topic) --> mail.order_events --(worker rejects)-->   |
  |      keys: order.created,      ^                mail.order_events   |
  |            order.status_changed|                     .retry (TTL)   |
  |                                +------(TTL expires)-----+           |
  |                                                                     |
  |                  after the last attempt --> store.dlq               |
  +---------------------------------------------------------------------+
        ^   ^                       |  | ask on connect / subscribe
        |   | AMQP (internal)       |  v
        |   |              Laravel, private port 3001
        |   |              POST /api/v1/internal/rabbitmq/auth/{user,vhost,resource,topic}
        |   |
        |   +-- worker  (same image, `php artisan rabbitmq:work-mail`) --> SMTP --> customer's inbox
        |
  Laravel API (port 3000)
     OrdersService --Events::publish('order.created' / 'order.status_changed')
     OrderEventsBridge (subscriber, runs AFTER the HTTP response) --> RabbitMQ
```

The orders module does not know RabbitMQ exists: `App\Shared\Messaging\OrderEventsBridge`
subscribes to the existing in-process events and forwards them. It runs after the
response has been sent, so the customer never waits for the broker, and a broker
failure never fails an order (it is logged).

## Exchanges, queues and routing keys

| Name | Kind | Who writes | Who reads | Purpose |
|---|---|---|---|---|
| `store.events` | topic exchange | Laravel | `mail.order_events` | internal domain events for workers; invisible to browsers |
| `store.realtime` | topic exchange | Laravel | browsers (through Web-STOMP) | the only exchange a browser can read |
| `mail.order_events` | queue | `store.events` (`order.created`, `order.status_changed`) | mail worker | the work queue |
| `mail.order_events.retry` | queue, TTL | RabbitMQ (dead-lettering from the work queue) | RabbitMQ (dead-letters back to the work queue after the TTL) | waiting room between attempts |
| `store.dlq` | queue | the worker, after the last attempt | a human | messages that failed for good, with `x-error`, `x-original-queue`, `x-failed-at` headers |

| Routing key (on `store.realtime`) | Who may subscribe | Message |
|---|---|---|
| `order.<orderId>` | the customer who owns the order; any admin | envelope `data`: `{type: "order.status_changed", orderId, status}` |
| `admin.orders` | admins only | envelope `data`: `{type: "order.created", orderId}` and `{type: "order.status_changed", orderId, status}` |

Every message is wrapped in an envelope `{id, type, occurred_at, data}`; `data` carries ids and the new status only; the browser fetches details
over REST (where the normal permission checks apply). The retry delay
(`RABBITMQ_RETRY_DELAY_MS`, 15 s by default) and the number of attempts
(`RABBITMQ_MAX_ATTEMPTS`, 3 by default) are set in `backend/config/rabbitmq.php`.
Everything is declared by `App\Shared\Messaging\Topology`, idempotently, on every start.

## Delivery guarantees

- **At-least-once.** The worker acknowledges a message only after the email was
  sent. If the worker dies first, RabbitMQ delivers the message again. The queues
  and the messages are durable (the broker has a volume).
- **Retry.** If the handler throws, the worker rejects the message without
  requeue; RabbitMQ moves it to `mail.order_events.retry`, and when the TTL
  expires it returns to `mail.order_events`. The number of attempts is counted
  from RabbitMQ's own `x-death` header, so it survives worker restarts.
- **DLQ.** After the last attempt, or for a message that can never succeed (not
  JSON), the worker publishes a copy to `store.dlq` (with the error) and waits
  for the broker's confirmation; only then does it acknowledge the original.
- **Idempotent handler.** Because delivery can repeat, `sendOrderEmail` remembers
  the id of every message it has sent (cache key `mail:sent:<id>`, 24 h) and skips
  a repeat, so the customer gets one email.
- **One message at a time** per worker (`prefetch = 1`), so a crash puts back at
  most one message.

## Permission model

Browsers connect with login = their user id and passcode = their access token.
RabbitMQ asks Laravel (HTTP auth backend, private port 3001, never published)
four questions, answered `allow` or `deny`
(`RealtimeAuthController`):

| Call | Question | Rule |
|---|---|---|
| `POST /internal/rabbitmq/auth/user` | may this login connect? | the token must be a valid HS256 token, its `sub` must equal the login, its role must be `customer` or `admin`. The role is remembered until the token expires. The account gets no management tags. |
| `POST .../vhost` | may this user use this virtual host? | only a user whose role was stored by the previous call, and only the configured vhost |
| `POST .../resource` | may this user touch this queue/exchange? | queues: only the temporary `stomp-subscription-*` ones; exchanges: only `store.realtime`, only for **read**. So a browser cannot publish anywhere and cannot see `store.events`. |
| `POST .../topic` | may this user listen on this routing key? | `admin.orders`: admins only. `order.<uuid>`: admins, or the customer who owns that order (checked through `OrdersModule::isOwnedBy`). Anything else, including `#` and `order.*`, is denied. |

The application's own account (used by Laravel and the worker over AMQP) is
checked by RabbitMQ itself; every other login goes to Laravel.

## Known limits

- **A broker outage loses real-time and email events.** If RabbitMQ is down at the
  instant an order is created, the publish fails (logged) and the event is not
  sent; the order itself is fine. Closing this gap needs an outbox table
  (written in the same transaction as the order, flushed to RabbitMQ later). It is
  an optional extension and is **not** implemented.
- **Permissions are checked at subscribe time, not continuously.** A subscription
  that was allowed stays open until the connection closes, even if the token
  expires meanwhile. After expiry no new subscription is allowed.
- **Each subscribe costs about 8 calls to Laravel** (the connect plus the
  vhost/resource/topic checks RabbitMQ makes for the temporary queue, the
  exchange and the binding). The auth port is internal and the checks are small,
  but a page that opens many subscriptions multiplies this.
- Real-time messages are not stored: a browser that was offline sees the current
  state by reading the order over REST when it reconnects.

## Proofs

Setup for all proofs: the stack is running (`docker compose up -d`), a working SMTP
account is configured (`MAIL_*` in `.env`), and `ADMIN_EMAIL` / `ADMIN_PASSWORD`
are set (they default to the values in `.env`). Install the helper once:
`cd docs/tools && npm install`. Set `INBOX_EMAIL=you@example.com` to make the
scripts register customers as `you+tag@example.com`, so the emails land in your
inbox. Replace each `TODO evidence` with your own screenshot or pasted output.

### 1. Stop the worker, start it, no email lost

`docs/proofs/worker-no-loss.js` stops the `worker` service, creates 3 orders,
checks that `mail.order_events` holds the 3 messages, starts the worker, checks
the queue drains to 0 ready / 0 unacknowledged and that `store.dlq` did not grow.
The worker is started again at the end, even on failure.

```bash
node docs/proofs/worker-no-loss.js 3
```

Then check the inbox for 3 "We received your order" emails.

TODO evidence: script output, management UI (`http://localhost:15672`, Queues tab) with the 3 ready messages, screenshot of the inbox.

Kill variant (the worker dies in the middle of work):

```bash
docker compose kill worker      # SIGKILL, no clean shutdown
docker compose start worker
```

TODO evidence: queue state after the kill, and the inbox showing one email per order.

### 2. Retry and DLQ

Make the handler fail permanently, for example by pointing `MAIL_HOST` at an
unreachable host and recreating the worker (`docker compose up -d worker`), then
create an order.

1. Watch `mail.order_events.retry` in the management UI: the message waits there
   for the retry delay and comes back, up to `RABBITMQ_MAX_ATTEMPTS` times.
2. After the last attempt the message is in `store.dlq`. Open it with *Get
   messages*: the `x-error`, `x-original-queue` and `x-failed-at` headers are set.
3. Restore `MAIL_HOST` and recreate the worker.

```bash
docker compose logs worker
```

TODO evidence: worker log lines for each attempt, screenshot of `store.dlq` with the message and its headers.

### 3. Live updates

`docs/proofs/realtime-live.mjs`: the admin subscribes to `admin.orders`; a customer
creates an order and the script prints the milliseconds until the admin receives
`order.created`; the customer subscribes to that order (its id exists only after
creation); the admin moves the order through confirmed, shipped and delivered and
the script prints the milliseconds until the customer receives each
`order.status_changed`. Each hop must be at most 2000 ms.

```bash
cd docs/tools
node ../proofs/realtime-live.mjs
```

For the visual proof, open the admin dashboard and an order tracking page in two
browser windows, create an order, and approve it.

TODO evidence: script output with the timings, screen recording or screenshots of both windows.

### 4. Denial matrix

`docs/proofs/realtime-denials.mjs` opens a fresh STOMP connection per row and
checks the outcome:

| Who | Tries | Expected |
|---|---|---|
| no token | connect | refused |
| garbage token | connect | refused |
| A | subscribe `order.<A's order>` | allowed |
| A | subscribe `order.<B's order>` | refused |
| A | subscribe `admin.orders` | refused |
| A | subscribe `#` and `order.*` | refused |
| A | publish to `/exchange/store.realtime/admin.orders` | refused |
| A | publish to `/exchange/store.events/order.created` | refused |
| admin | subscribe `admin.orders` and any `order.<id>` | allowed |

```bash
cd docs/tools
node ../proofs/realtime-denials.mjs
```

TODO evidence: script output.

### 5. Broker down

Shows the limit described above: the order still succeeds while RabbitMQ is down.

```bash
docker compose stop rabbitmq
# create an order through the API or the UI: it answers 201 as usual
docker compose logs backend      # shows "RabbitMQ publish failed: ..."
docker compose start rabbitmq
```

After the broker is back, no email and no live update exists for the order created
during the outage (see Known limits).

TODO evidence: the 201 response, the backend log line, and the confirmation that no email arrived for that order.
