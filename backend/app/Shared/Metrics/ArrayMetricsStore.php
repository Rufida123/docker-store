<?php

namespace App\Shared\Metrics;

/** In-memory store for tests (no Redis needed). */
class ArrayMetricsStore implements MetricsStore
{
    /** @var array<string, array<string, int|float>> */
    private array $data = [];

    public function add(array $increments): void
    {
        foreach ($increments as [$hash, $field, $by]) {
            $this->data[$hash][$field] = ($this->data[$hash][$field] ?? 0) + $by;
        }
    }

    public function read(string $hash): array
    {
        return array_map('strval', $this->data[$hash] ?? []);
    }
}
