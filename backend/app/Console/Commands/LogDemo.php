<?php

namespace App\Console\Commands;

use App\Shared\Observability\CorrelationId;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\Log;

/**
 * Proof for the "no secrets in the logs" rule (docs/logging.md): writes log
 * lines that CONTAIN secrets, on purpose, so you can see what ends up on screen.
 *
 *   docker compose exec backend1 php artisan app:log-demo
 */
class LogDemo extends Command
{
    protected $signature = 'app:log-demo';

    protected $description = 'Write sample log lines that contain secrets, to show they are removed';

    public function handle(): int
    {
        CorrelationId::set('demo-redaction-0001');

        $jwtSecret = (string) env('JWT_SECRET', '');

        // 1) a sensitive FIELD NAME in the context
        Log::info('login attempt', [
            'email' => 'student@example.test',
            'password' => 'my-real-password',
            'token' => 'abc.def.ghi',
        ]);

        // 2) a password inside a connection string / "password=" in the text
        Log::warning('cannot reach amqp://store:Pa55w0rd-Secret@rabbitmq:5672 (password=Pa55w0rd-Secret)');

        // 3) the REAL JWT secret of this deployment inside a message
        Log::error('token signature check failed, secret was '.$jwtSecret);

        // 4) an exception whose message carries a Bearer token
        try {
            throw new \RuntimeException('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl rejected');
        } catch (\Throwable $e) {
            Log::error('unexpected error', ['exception' => $e]);
        }

        CorrelationId::clear();
        $this->info('Done. The 4 JSON lines above must show [REDACTED] instead of the secrets.');

        return self::SUCCESS;
    }
}
