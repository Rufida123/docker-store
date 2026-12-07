<?php

namespace App\Shared\Metrics;

use Illuminate\Support\Facades\Redis;

/**
 * Redis hashes on the fail-fast "catalog" connection (short timeouts, no
 * retries): a Redis outage costs milliseconds and never breaks a request
 * (Metrics catches the exception).
 */
class RedisMetricsStore implements MetricsStore
{
    public function add(array $increments): void
    {
        Redis::connection('catalog')->pipeline(function ($pipe) use ($increments): void {
            foreach ($increments as [$hash, $field, $by]) {
                is_int($by)
                    ? $pipe->hincrby($hash, $field, $by)
                    : $pipe->hincrbyfloat($hash, $field, $by);
            }
        });
    }

    public function read(string $hash): array
    {
        return Redis::connection('catalog')->hgetall($hash) ?: [];
    }
}
