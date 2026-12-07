<?php

namespace Tests\Unit;

use App\Shared\Metrics\ArrayMetricsStore;
use App\Shared\Metrics\Metrics;
use App\Shared\Metrics\MetricsStore;
use PHPUnit\Framework\TestCase;

/** The Prometheus text produced for /metrics (docs/monitoring.md). */
class MetricsTest extends TestCase
{
    public function test_counts_requests_per_route_and_status(): void
    {
        $m = new Metrics(new ArrayMetricsStore, 'backend1');
        $m->recordRequest('GET', 'api/v1/products', 200, 0.02);
        $m->recordRequest('GET', 'api/v1/products', 200, 0.02);
        $m->recordRequest('POST', 'api/v1/orders', 500, 0.3);

        $text = $m->render();
        $this->assertStringContainsString('http_requests_total{method="GET",route="api/v1/products",status="200"} 2', $text);
        $this->assertStringContainsString('http_requests_total{method="POST",route="api/v1/orders",status="500"} 1', $text);
    }

    public function test_histogram_buckets_are_cumulative(): void
    {
        $m = new Metrics(new ArrayMetricsStore, 'backend1');
        $m->recordRequest('GET', 'x', 200, 0.02); // le 0.025
        $m->recordRequest('GET', 'x', 200, 0.3);  // le 0.5
        $m->recordRequest('GET', 'x', 200, 20);   // +Inf only

        $text = $m->render();
        $this->assertStringContainsString('_bucket{method="GET",route="x",le="0.01"} 0', $text);
        $this->assertStringContainsString('_bucket{method="GET",route="x",le="0.025"} 1', $text);
        $this->assertStringContainsString('_bucket{method="GET",route="x",le="0.5"} 2', $text);
        $this->assertStringContainsString('_bucket{method="GET",route="x",le="10"} 2', $text);
        $this->assertStringContainsString('_bucket{method="GET",route="x",le="+Inf"} 3', $text);
        $this->assertStringContainsString('_count{method="GET",route="x"} 3', $text);
        $this->assertStringContainsString('_sum{method="GET",route="x"} 20.320000', $text);
    }

    public function test_instances_do_not_see_each_others_numbers(): void
    {
        $store = new ArrayMetricsStore;
        (new Metrics($store, 'backend1'))->recordRequest('GET', 'a', 200, 0.1);

        $this->assertStringNotContainsString('route="a"', (new Metrics($store, 'backend2'))->render());
    }

    public function test_a_broken_store_never_throws(): void
    {
        $broken = new class implements MetricsStore {
            public function add(array $increments): void { throw new \RuntimeException('redis down'); }
            public function read(string $hash): array { throw new \RuntimeException('redis down'); }
        };
        $m = new Metrics($broken, 'backend1');

        $this->assertFalse($m->recordRequest('GET', 'a', 200, 0.1));
        $this->assertStringContainsString('# TYPE http_requests_total counter', $m->render());
    }
}
