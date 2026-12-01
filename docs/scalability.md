# Requirement 5: scalability and load distribution

## 1. Architecture

```
browser -> frontend (nginx, static + /api proxy) -> lb (nginx, least_conn)
                                                      |-- backend1 \
                                                      |-- backend2  > same image, same .env, same uploads volume
                                                      '-- backend3 /
backend1..3 and worker1..3 -> db (primary) / db_replica / redis / rabbitmq / inventory
```

| Piece | Count | Why |
|---|---|---|
| API (`backend1..3`, FrankenPHP) | 3 | requirement; no host ports, only `lb` is public |
| Load balancer (`lb`, nginx) | 1 | single entry point, passive health checks, retries |
| Workers (`worker`, `rabbitmq:work-mail`) | 3 (`deploy.replicas`) | competing consumers on `mail.order_events` |
| Scheduler | 1 on purpose | a second one would run every job twice |
| `migrate` | one-shot | migrations, seeder and RabbitMQ topology run once |

### Distribution strategy: `least_conn`
Requests are very unequal: a checkout (inventory gRPC call, transaction, outbox)
costs far more than a cached catalog read. Round-robin counts requests and can
stack slow ones on one instance; `least_conn` counts requests in flight, so a
busy instance receives less. Instances are identical and stateless, so no
stickiness (`ip_hash`) is needed, and sticky sessions would unbalance the load.

### Workers
Three workers consume the same queue. RabbitMQ gives each message to exactly one
of them (`basic_qos(0, 1)`: one unacknowledged message per worker, so a slow
worker does not hoard messages). The ack comes after the handler finishes, so a
killed worker's message is redelivered; the "sent mail" memory lives in Redis,
shared by all workers, so a redelivery does not send a second email. Failed
messages retry through the retry queue and end in `store.dlq` after 3 attempts.

### Continuity when an instance stops
- `lb`: `max_fails=2 fail_timeout=10s` takes a dead instance out of rotation;
  `proxy_next_upstream error timeout http_502 http_503 http_504` retries the
  request on another instance (connect timeout 1 s).
- POST/PATCH are never retried once sent (nginx default), so an order cannot be
  created twice by a retry.
- Workers: a stopped worker's unacknowledged message returns to the queue and
  the other two keep consuming.

## 2. Hidden problems of going from one instance to many

State was already designed to be shared (Redis for the catalog cache, replica
routing LSNs, realtime roles and the sent-mail memory; the database cache store
for the login limiter; JWT instead of sessions). What still broke:

| # | Problem | Why it only appears with several instances | Fix |
|---|---|---|---|
| 1 | Uploaded product images are files in `/app/uploads` | the instance that received the upload has the file; the others answer 404 | one shared volume mounted on all instances (`uploads_laravel`); in production an object store (S3/MinIO) |
| 2 | Migrations and seeder ran in the entrypoint of every container | 3 containers start together: they race on the `migrations` table and on the admin insert (check-then-insert); the loser crashes and restarts | one-shot `migrate` service; everyone else waits for `service_completed_successfully` |
| 3 | `APP_KEY` was generated randomly per container when empty | each instance gets a different key: anything encrypted or signed by one is unreadable by the others | `APP_KEY` is mandatory and identical everywhere (compose and entrypoint refuse an empty one) |
| 4 | PHP threads vs PostgreSQL connections | 32 threads per instance x 3 = 96 possible connections against Postgres' default 100, plus workers and scheduler | `num_threads` 16 per instance (48 total), configurable with `PHP_THREADS` |
| 5 | Fixed names (`container_name`, published port) | prevent more than one container per service | removed; only `lb` publishes a port |

Checked and found correct (nothing to fix, but worth stating in the report):
- Read-your-writes (`ReadRouter`, `RecordWrites`): the user's write LSN is in
  Redis, so it works whichever instance serves the next request.
- Catalog cache, version counter, locks: Redis. ETag: hash of the body, the same
  on every instance (the `X-Served-By` header is not part of the body).
- Login rate limiter: counter in the shared cache store.
- Realtime (Web-STOMP): roles in Redis; RabbitMQ calls `http://backend:3001`,
  the network alias that resolves to the three instances.

## 3. Proofs (run these, keep the output / screenshots)

Start: `docker compose up -d --build`, then `docker compose ps` (3 backends
healthy, `lb`, 3 `worker`s, `migrate` exited 0).

**A. Distribution under load (500 requests)**
`docker compose --profile perf run --rm -e MODE=burst k6 run /scripts/lb-proof.js`
Expect `served_backend1/2/3` all > 0 and roughly balanced, `status is 200` 100 %.
`docker compose logs lb` shows `served_by=backendN` per request.

**B. An instance stops during the load**
Terminal 1: `docker compose --profile perf run --rm -e MODE=failover k6 run /scripts/lb-proof.js`
Terminal 2, after ~15 s: `docker stop laravel_backend_2`
Expect near-zero failed checks and `served_backend2` frozen at its pre-stop
value. Restart it with `docker start laravel_backend_2` (if the load balancer
keeps a stale address after the restart: `docker compose restart lb`).

**C. Workers share the queue**
1. RabbitMQ UI (http://localhost:15672) > Queues > `mail.order_events`: 3 consumers.
2. Set `MAIL_MAILER=log`, create ~12 orders, then `docker compose logs worker`:
   the three `worker-N` containers each handled part of them, none twice.
3. `node docs/proofs/worker-no-loss.js` (stops all workers, creates orders,
   restarts them: no message lost, `store.dlq` empty).
4. Kill one worker while messages are flowing (`docker kill <worker container>`):
   the others finish the queue.

**D. Problem 1, before and after (uploads)**
Before: `docker compose -f docker-compose.yml -f docker-compose.before-uploads.yml up -d`,
log in as admin, `POST /api/v1/products` with an image (Postman collection in `docs/`),
then request the returned `/uploads/products/<file>` ten times through the load balancer:
```
for ($i=1; $i -le 10; $i++) { curl.exe -s -o NUL -D - http://localhost:3000/uploads/products/<file> | findstr /i "HTTP/ X-Served-By" }
```
Expect 200 only when `X-Served-By` is the instance that stored it, 404 otherwise.
After: `docker compose up -d` (shared volume): always 200.

**E. Problem 2, before and after (migrations race)**
Before: with the original `docker-entrypoint.sh` and three copies of the backend,
`docker compose down -v` then `up`: the logs show a unique-violation / "already
exists" error from the instances that lose the race, and a restart.
After: `docker compose logs migrate` shows one clean run; instances start only after it.

**F. Problem 3 (APP_KEY)**
Before (old entrypoint, empty `APP_KEY`): on two containers run
`php artisan tinker --execute="echo encrypt('x');"` in one and `decrypt('<output>')` in the other: it fails.
After: succeeds (same key).

**G. Problem 4 (connections)**
Before (`PHP_THREADS=32`, 3 instances, load of 500 concurrent): look for
`sorry, too many clients already` in `docker compose logs db backend1`.
After (default 16): `SELECT count(*) FROM pg_stat_activity;` stays below the limit.

**H. Shared state works across instances (login limiter)**
Send 6 wrong logins to `/api/v1/auth/login` through the load balancer: the
`X-Served-By` header changes between instances, `RateLimit-Remaining` decreases
continuously and the 6th gets 429, because the counter is shared.
