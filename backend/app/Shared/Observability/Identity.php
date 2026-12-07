<?php

namespace App\Shared\Observability;

/**
 * Who is writing the log line / the metric: the kind of process ("api",
 * "worker", "scheduler", "migrate") and the exact container ("backend2").
 * Read from the environment on purpose, so it also works before Laravel has
 * finished booting.
 */
final class Identity
{
    public static function service(): string
    {
        $value = getenv('SERVICE_NAME');

        return ($value !== false && $value !== '') ? $value : 'api';
    }

    public static function instance(): string
    {
        $value = getenv('INSTANCE_NAME');
        if ($value !== false && $value !== '') {
            return $value;
        }

        return (string) (gethostname() ?: 'unknown');
    }
}
