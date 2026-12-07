<?php

namespace App\Shared\Metrics;

/**
 * Where the numbers live. PHP forgets everything between requests, and each
 * instance runs many PHP threads, so the counters cannot be PHP variables:
 * they are kept in Redis (shared, atomic increments).
 */
interface MetricsStore
{
    /**
     * Adds to several numbers at once (one round trip).
     *
     * @param  list<array{0: string, 1: string, 2: int|float}>  $increments  [hash, field, amount]
     */
    public function add(array $increments): void;

    /** @return array<string, string> every field of one hash. */
    public function read(string $hash): array;
}
