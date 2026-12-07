# Monitoring & observability (requirement 6)

## Pieces

| What | Where | Port |
|---|---|---|
| API metrics (per instance) | `backend1/2/3`, path `/metrics`, **private port 3001 only** | - |
| RabbitMQ metrics | `rabbitmq_prometheus` plugin | 15692 (internal) |
| Prometheus (collects, evaluates alerts) | `monitoring/prometheus/` | http://localhost:9090 |
| Alertmanager (groups/shows alerts) | `monitoring/alertmanager/` | http://localhost:9093 |
| Grafana (dashboard, provisioned) | `monitoring/grafana/` | http://localhost:3002 |

Metrics: `http_requests_total{method,route,status}` and
`http_request_duration_seconds` (histogram). Errors = status 5xx.

## Alerts (`monitoring/prometheus/alerts.yml`)

| Alert | Fires when |
|---|---|
| `QueueBacklog` | more than 100 messages wait in `mail.order_events` for 30 s |
| `HighErrorRate` | more than 5% of an instance's requests answer 5xx for 30 s |
| `InstanceDown` | a backend instance (or RabbitMQ) cannot be scraped for 15 s |
| `DeadLetterQueueNotEmpty`, `SlowRequests` | extras |

## Start

```
# .env: GRAFANA_ADMIN_PASSWORD=...
docker compose up -d --build
```

Prometheus -> Status -> Targets: backend1/2/3 and rabbitmq must be UP.

## Proofs

1. **Dashboard under load:** open Grafana (dashboard "Docker Store - overview"),
   then `docker compose --profile perf run --rm k6`. Screenshot: requests per
   second per instance, p95, error rate moving.
2. **Alert when a service stops:** `docker compose stop backend2`. After about
   20 s `InstanceDown` is *firing* in Prometheus (/alerts) and Alertmanager.
   `docker compose start backend2` resolves it.
3. **Queue alert:** `docker compose stop worker`, create ~120 orders, wait 30 s:
   `QueueBacklog` fires. `docker compose start worker` drains it.
4. **Error alert:** make the API fail (e.g. `docker compose stop db`), send
   requests through the load balancer: `HighErrorRate` fires.
