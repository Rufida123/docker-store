<?php

namespace App\Shared\Http\Middleware;

use App\Shared\Observability\CorrelationId;
use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * First middleware of the stack. Takes the X-Correlation-ID the load balancer
 * (or the client) sent, or makes a new one, remembers it for the whole request
 * (every log line, the call to the inventory service, the messages published
 * to RabbitMQ) and returns it in the response so the client can quote it.
 */
class CorrelationIdMiddleware
{
    public function handle(Request $request, Closure $next): Response
    {
        $id = CorrelationId::fromIncoming($request->headers->get(CorrelationId::HEADER));
        CorrelationId::set($id);
        $request->attributes->set('correlation_id', $id);

        $response = $next($request);
        $response->headers->set(CorrelationId::HEADER, $id);

        return $response;
    }
}
