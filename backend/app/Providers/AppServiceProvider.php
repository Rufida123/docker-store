<?php

namespace App\Providers;

use App\Shared\Database\ReadRouter;
use App\Shared\Messaging\EventPublisher;
use App\Shared\Messaging\RabbitConnection;
use Closure;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\ServiceProvider;
use RuntimeException;

class AppServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        // One routing decision per request (docs/performance.md, 6.6).
        $this->app->singleton(ReadRouter::class);

        // Prometheus metrics of this instance (docs/monitoring.md).
        $this->app->singleton(\App\Shared\Metrics\Metrics::class, fn () => new \App\Shared\Metrics\Metrics(
            config('store.metrics.enabled')
                ? new \App\Shared\Metrics\RedisMetricsStore
                : new \App\Shared\Metrics\ArrayMetricsStore,
            (string) config('store.metrics.instance'),
        ));

        $this->app->singleton(RabbitConnection::class,
            fn () => new RabbitConnection(config('rabbitmq.connection')));
        $this->app->singleton(EventPublisher::class,
            fn ($app) => new EventPublisher($app->make(RabbitConnection::class)));
    }

    public function boot(): void
    {
        // Requests must never be served with a missing or placeholder JWT
        // secret: anyone who knows it can sign an admin token. Console runs
        // (migrations, seeding) are allowed; `php artisan app:check-env` is the
        // startup gate there.
        $secret = (string) config('store.jwt.secret');

        if (! $this->app->runningInConsole()
            && (strlen($secret) < 32 || str_starts_with($secret, 'generate_with'))) {
            throw new RuntimeException('JWT_SECRET is missing or too weak. Generate one with: openssl rand -hex 64');
        }

        // Push notifications react to order events published after commit.
        \App\Modules\Notifications\NotificationsModule::subscribePushListeners();

        \App\Shared\Messaging\OrderEventsBridge::subscribe();

        // Read replica: when a read host is configured, the router decides
        // where this request's reads go (replica or primary).
        if (config('database.connections.pgsql.read')) {
            $connection = DB::connection('pgsql');
            $replicaFactory = $connection->getRawReadPdo();
            if ($replicaFactory instanceof Closure) {
                $this->app->make(ReadRouter::class)->attach($connection, $replicaFactory);
            }
        }

        // Requests per instance, latency and errors for Prometheus. First in
        // the stack, so the time covers every other middleware too.
        if (config('store.metrics.enabled')) {
            $this->app->make(\Illuminate\Contracts\Http\Kernel::class)
                ->prependMiddleware(\App\Shared\Http\Middleware\RecordMetrics::class);
        }

        // Performance tests only: X-Query-Count / X-Query-Time-Ms headers.
        // When PERF_QUERY_LOG is off the middleware is not in the stack at all.
        if (config('store.perf.query_log')) {
            $this->app->make(\Illuminate\Contracts\Http\Kernel::class)
                ->prependMiddleware(\App\Shared\Http\Middleware\QueryCounter::class);
        }

        // Correlation ID + one JSON log line per request (docs/logging.md).
        // Prepended last = first in the stack: the ID exists before anything
        // else runs, so every later log line carries it.
        $kernel = $this->app->make(\Illuminate\Contracts\Http\Kernel::class);
        $kernel->prependMiddleware(\App\Shared\Http\Middleware\RequestLog::class);
        $kernel->prependMiddleware(\App\Shared\Http\Middleware\CorrelationIdMiddleware::class);
    }
}