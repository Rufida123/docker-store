# Logs and correlation ID (requirement 6)

## What every log line looks like

Every container writes **one JSON object per line** (`docker compose logs`
shows them as they are):

```json
{"timestamp":"2026-12-07T19:50:11.402Z","level":"info","service":"api","instance":"backend2","correlation_id":"demo-3f9a1c7e2b10","message":"request","context":{"method":"POST","path":"api/v1/orders","route":"api/v1/orders","status":201,"duration_ms":182.4}}
```

| Field | Meaning |
|---|---|
| `service` | `lb`, `api`, `inventory`, `worker`, `scheduler`, `migrate` |
| `instance` | the exact container (`backend1`, `backend2`, ...) |
| `correlation_id` | the ID of the request / message being handled |

## One order, from start to end (the correlation ID)

```
browser/client --> lb (nginx) --> API instance --> inventory (gRPC)
                                        |
                                        +--> RabbitMQ --> worker --> email
```

| Hop | How the ID is carried |
|---|---|
| client -> lb | header `X-Correlation-ID` (kept when valid) or made by nginx (`$request_id`) |
| lb -> API | header `X-Correlation-ID`; `CorrelationIdMiddleware` stores it for the request and returns it in the response |
| API -> inventory | gRPC metadata `x-correlation-id` (`GrpcChannel`) |
| API -> RabbitMQ | AMQP property `correlation_id` (`EventPublisher`) |
| RabbitMQ -> worker | `Consumer` adopts it, so the e-mail, retries and dead-letter copies log under the same ID |

An ID from outside is accepted only if it matches `[A-Za-z0-9._-]{8,64}`:
it ends up in log files and headers, so no spaces, quotes or newlines.

**Trace one order:**

```
powershell -ExecutionPolicy Bypass -File docs\tools\trace-order.ps1
```

or by hand:

```
docker compose logs --no-log-prefix lb backend1 backend2 backend3 inventory worker | findstr demo-3f9a1c7e2b10
```

## Data protection in the logs

`RedactSecretsProcessor` runs on every line of the `json` channel:

1. **By name**: context fields called `password`, `token`, `secret`,
   `authorization`, `cookie`, `api_key`, `jwt`... are replaced by `[REDACTED]`.
2. **By value**: the real secrets of the deployment (`JWT_SECRET`, `APP_KEY`,
   the database / RabbitMQ / replication passwords...) are removed from any text,
   for example from an exception message.
3. **By shape**: `Bearer xxx`, JWTs, `password=xxx` and `user:pass@host` are
   masked even if the value is not a known secret.
4. **Exceptions** are logged as class, message, file:line and a trace *without
   arguments*. PHP prints function arguments in stack traces, which is how a
   RabbitMQ password reached a log during a failed start-up.

The request line never contains the query string, and request/response bodies
and the `Authorization` header are never logged.

**Proofs:**

```
docker compose exec backend1 php artisan app:log-demo
powershell -ExecutionPolicy Bypass -File docs\tools\check-no-secrets.ps1
```

## Files

| File | Role |
|---|---|
| `backend/app/Shared/Observability/*` | correlation ID, log formatter (JSON), context + redaction processors |
| `backend/app/Shared/Http/Middleware/CorrelationIdMiddleware.php`, `RequestLog.php` | ID per request, one log line per request |
| `backend/config/logging.php` | the `json` channel (selected with `LOG_CHANNEL=json`) |
| `backend/app/Shared/Messaging/{EventPublisher,Consumer}.php` | ID through RabbitMQ |
| `backend/app/Modules/Inventory/GrpcChannel.php`, `inventory-service/src/{log,service}.js` | ID through gRPC, JSON logs in the inventory service |
| `lb/nginx.conf` | ID creation, JSON access log |
