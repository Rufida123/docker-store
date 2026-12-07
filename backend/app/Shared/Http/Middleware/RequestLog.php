<?php

namespace App\Shared\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Log;
use Symfony\Component\HttpFoundation\Response;

/**
 * One JSON log line per request: method, route, status and duration, stamped
 * with the correlation ID (docs/logging.md). Written in terminate(), after the
 * response was sent, so the client never waits for it.
 */
class RequestLog
{
    public function handle(Request $request, Closure $next): Response
    {
        $request->attributes->set('_log_start', hrtime(true));

        return $next($request);
    }

    public function terminate(Request $request, Response $response): void
    {
        $start = $request->attributes->get('_log_start');

        // Prometheus polls /metrics every few seconds: not worth a line each.
        if ($start === null || $request->path() === 'metrics') {
            return;
        }

        $status = $response->getStatusCode();

        Log::log($status >= 500 ? 'error' : 'info', 'request', [
            'method' => $request->method(),
            'path' => $request->path(),   // never the query string: it may carry tokens
            'route' => $request->route()?->uri() ?? 'unmatched',
            'status' => $status,
            'duration_ms' => round((hrtime(true) - $start) / 1e6, 1),
        ]);
    }
}
