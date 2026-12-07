<?php

namespace App\Shared\Observability;

use Illuminate\Support\Str;

/**
 * The correlation ID of the work being done right now (one HTTP request, or
 * one RabbitMQ message in a worker). Every log line carries it, and it is
 * handed on to the inventory service (gRPC header) and to RabbitMQ (message
 * property), so one ID follows an order from the first request to the email.
 */
final class CorrelationId
{
    public const HEADER = 'X-Correlation-ID';

    private static ?string $current = null;

    public static function get(): ?string
    {
        return self::$current;
    }

    public static function set(?string $id): void
    {
        self::$current = $id;
    }

    public static function clear(): void
    {
        self::$current = null;
    }

    /**
     * An ID from outside is only trusted when it looks harmless: it ends up in
     * log files and response headers, so no spaces, quotes or newlines.
     */
    public static function isValid(mixed $id): bool
    {
        return is_string($id) && preg_match('/^[A-Za-z0-9._-]{8,64}$/', $id) === 1;
    }

    public static function generate(): string
    {
        return (string) Str::uuid();
    }

    public static function fromIncoming(mixed $candidate): string
    {
        return self::isValid($candidate) ? $candidate : self::generate();
    }
}
