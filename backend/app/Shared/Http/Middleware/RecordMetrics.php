<?php

namespace App\Shared\Http\Middleware;

use App\Shared\Metrics\Metrics;
use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * Counts every request and measures how long it took (docs/monitoring.md).
 *
 * The numbers are written in terminate(), i.e. after the response is sent, so
 * the client never waits for Redis. The start time travels on the request
 * (middleware instances are not guaranteed to be the same in handle() and
 * terminate()).
 */
class RecordMetrics
{
    public function __construct(private Metrics $metrics)
    {
    }

    public function handle(Request $request, Closure $next): Response
    {
        $request->attributes->set('_metrics_start', hrtime(true));

        return $next($request);
    }

    public function terminate(Request $request, Response $response): void
    {
        $start = $request->attributes->get('_metrics_start');
        if ($start === null || $request->path() === 'metrics') {
            return;
        }

        $this->metrics->recordRequest(
            $request->method(),
            $request->route()?->uri() ?? 'unmatched',
            $response->getStatusCode(),
            (hrtime(true) - $start) / 1e9,
        );
    }
}
