<?php

namespace App\Shared\Metrics;

use Throwable;

/**
 * Prometheus metrics of ONE API instance (requirement 6, docs/monitoring.md).
 *
 *   http_requests_total{method,route,status}            counter
 *   http_request_duration_seconds{method,route}         histogram
 *
 * "Errors" are not a separate metric: they are http_requests_total with a 5xx
 * status, so the error rate is a query (see the dashboard and the alerts).
 *
 * Labels are LOW-CARDINALITY on purpose: the route is the route pattern
 * ("api/v1/orders/{id}"), never the real URL with its ids.
 *
 * Each instance writes under its own key (INSTANCE_NAME), so the /metrics of
 * backend2 only shows backend2's numbers and Prometheus can compare instances.
 * A histogram bucket is stored non-cumulative (one increment per request) and
 * made cumulative when /metrics is rendered.
 */
class Metrics
{
    public const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0];

    public function __construct(
        private MetricsStore $store,
        private string $instance,
    ) {
    }

    private function key(string $name): string
    {
        return 'metrics:'.$this->instance.':'.$name;
    }

    /** Never throws: metrics must not be able to break a request. */
    public function recordRequest(string $method, string $route, int $status, float $seconds): bool
    {
        $method = self::clean($method);
        $route = self::clean($route);
        $bucket = '+Inf';
        foreach (self::BUCKETS as $le) {
            if ($seconds <= $le) {
                $bucket = (string) $le;
                break;
            }
        }

        try {
            $this->store->add([
                [$this->key('requests'), "{$method}|{$route}|{$status}", 1],
                [$this->key('duration'), "b|{$method}|{$route}|{$bucket}", 1],
                [$this->key('duration'), "s|{$method}|{$route}", $seconds],
                [$this->key('duration'), "c|{$method}|{$route}", 1],
            ]);

            return true;
        } catch (Throwable) {
            return false;
        }
    }

    /** The Prometheus text exposition format (version 0.0.4). */
    public function render(): string
    {
        $out = "# HELP http_requests_total HTTP requests handled by this API instance.\n";
        $out .= "# TYPE http_requests_total counter\n";
        try {
            $requests = $this->store->read($this->key('requests'));
            $duration = $this->store->read($this->key('duration'));
        } catch (Throwable) {
            $requests = $duration = [];
        }

        ksort($requests);
        foreach ($requests as $field => $count) {
            [$method, $route, $status] = explode('|', $field, 3);
            $out .= sprintf("http_requests_total{method=\"%s\",route=\"%s\",status=\"%s\"} %d\n",
                self::esc($method), self::esc($route), self::esc($status), $count);
        }

        $out .= "# HELP http_request_duration_seconds Time spent handling a request.\n";
        $out .= "# TYPE http_request_duration_seconds histogram\n";

        $series = []; // "method|route" => ['b' => [le => n], 's' => float, 'c' => int]
        foreach ($duration as $field => $value) {
            $parts = explode('|', $field);
            $kind = array_shift($parts);
            if ($kind === 'b') {
                $le = array_pop($parts);
                $series[implode('|', $parts)]['b'][$le] = (int) $value;
            } else {
                $series[implode('|', $parts)][$kind] = (float) $value;
            }
        }

        ksort($series);
        foreach ($series as $id => $s) {
            [$method, $route] = explode('|', $id, 2);
            $labels = sprintf('method="%s",route="%s"', self::esc($method), self::esc($route));
            $cumulative = 0;
            foreach ([...array_map('strval', self::BUCKETS), '+Inf'] as $le) {
                $cumulative += $s['b'][$le] ?? 0;
                $out .= sprintf("http_request_duration_seconds_bucket{%s,le=\"%s\"} %d\n", $labels, $le, $cumulative);
            }
            $out .= sprintf("http_request_duration_seconds_sum{%s} %.6F\n", $labels, $s['s'] ?? 0);
            $out .= sprintf("http_request_duration_seconds_count{%s} %d\n", $labels, $s['c'] ?? 0);
        }

        return $out;
    }

    private static function clean(string $value): string
    {
        return str_replace('|', '', $value);
    }

    private static function esc(string $value): string
    {
        return str_replace(['\\', '"', "\n"], ['\\\\', '\\"', '\\n'], $value);
    }
}
