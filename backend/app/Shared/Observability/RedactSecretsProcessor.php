<?php

namespace App\Shared\Observability;

use Monolog\LogRecord;
use Monolog\Processor\ProcessorInterface;
use Throwable;

/**
 * Data protection for the logs: passwords, tokens and keys never reach a log
 * line, whatever the code logged. Three layers:
 *
 *  1. KEYS: any context field whose name looks sensitive (password, token,
 *     secret, authorization...) has its value replaced.
 *  2. VALUES: the real secrets of this deployment (read from the environment:
 *     JWT_SECRET, database and RabbitMQ passwords...) are removed from every
 *     string, wherever they appear (for example inside an exception message).
 *  3. SHAPES: "Bearer xxx", JWT-looking strings, "password=xxx" and
 *     "user:pass@host" are masked even when the value is not a known secret.
 *
 * Exceptions are logged as class, message, file, line and a trace WITHOUT
 * arguments (PHP stack traces print function arguments, and that is how a
 * connection password ends up in a log).
 */
final class RedactSecretsProcessor implements ProcessorInterface
{
    private const MASK = '[REDACTED]';

    private const SENSITIVE_KEYS = [
        'password', 'passwd', 'secret', 'token', 'authorization', 'cookie',
        'api_key', 'apikey', 'private_key', 'credit_card', 'card_number', 'cvv', 'jwt',
    ];

    private const SECRET_ENV_NAMES = [
        'JWT_SECRET', 'APP_KEY', 'DB_PASSWORD', 'POSTGRES_PASSWORD', 'REPLICATION_PASSWORD',
        'INVENTORY_DB_PASSWORD', 'RABBITMQ_PASSWORD', 'MAIL_PASSWORD', 'ADMIN_PASSWORD',
        'REDIS_PASSWORD', 'GRAFANA_ADMIN_PASSWORD',
    ];

    /** @var list<string>|null */
    private ?array $secrets = null;

    public function __invoke(LogRecord $record): LogRecord
    {
        return $record->with(
            message: $this->scrubString($record->message),
            context: $this->scrub($record->context),
            extra: $this->scrub($record->extra),
        );
    }

    private function scrub(mixed $value, ?string $key = null, int $depth = 0): mixed
    {
        if ($key !== null && $this->isSensitiveKey($key)) {
            return self::MASK;
        }
        if ($depth > 6) {
            return '[max depth]';
        }
        if ($value instanceof Throwable) {
            return $this->describeThrowable($value);
        }
        if (is_object($value)) {
            return '[object '.get_class($value).']';
        }
        if (is_array($value)) {
            $clean = [];
            foreach ($value as $k => $v) {
                $clean[$k] = $this->scrub($v, is_string($k) ? $k : null, $depth + 1);
            }

            return $clean;
        }
        if (is_string($value)) {
            return $this->scrubString($value);
        }

        return $value;
    }

    private function isSensitiveKey(string $key): bool
    {
        $key = strtolower($key);
        foreach (self::SENSITIVE_KEYS as $needle) {
            if (str_contains($key, $needle)) {
                return true;
            }
        }

        return false;
    }

    private function scrubString(string $text): string
    {
        foreach ($this->secrets() as $secret) {
            $text = str_replace($secret, self::MASK, $text);
        }

        $patterns = [
            // Authorization: Bearer xxx
            '/\bBearer\s+[A-Za-z0-9._~+\/=-]+/i' => 'Bearer '.self::MASK,
            // a JWT (header.payload.signature)
            '/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/' => self::MASK,
            // password=xxx, "token": "xxx", secret: xxx
            '/((?:password|passwd|secret|token|api[_-]?key)["\']?\s*[=:]\s*["\']?)[^\s"\',&;}]+/i' => '$1'.self::MASK,
            // scheme://user:password@host
            '#(://[^:/\s@]+:)[^@/\s]+@#' => '$1'.self::MASK.'@',
        ];
        foreach ($patterns as $pattern => $replacement) {
            $text = preg_replace($pattern, $replacement, $text) ?? $text;
        }

        return $text;
    }

    /** @return array<string, mixed> */
    private function describeThrowable(Throwable $e): array
    {
        $trace = [];
        foreach (array_slice($e->getTrace(), 0, 8) as $frame) {
            $where = isset($frame['file']) ? basename((string) $frame['file']).':'.($frame['line'] ?? '?') : '[internal]';
            $trace[] = (isset($frame['class']) ? $frame['class'].'::' : '').($frame['function'] ?? '').' ('.$where.')';
        }

        return [
            'class' => get_class($e),
            'message' => $this->scrubString($e->getMessage()),
            'file' => basename($e->getFile()).':'.$e->getLine(),
            'trace' => $trace,
        ];
    }

    /** @return list<string> */
    private function secrets(): array
    {
        if ($this->secrets !== null) {
            return $this->secrets;
        }

        $found = [];
        foreach (self::SECRET_ENV_NAMES as $name) {
            $value = getenv($name);
            if ($value === false) {
                $value = $_SERVER[$name] ?? $_ENV[$name] ?? '';
            }
            // Very short values would mask ordinary words everywhere.
            if (is_string($value) && strlen($value) >= 8) {
                $found[$value] = true;
            }
        }

        $list = array_map('strval', array_keys($found));
        usort($list, fn (string $a, string $b) => strlen($b) <=> strlen($a));

        return $this->secrets = $list;
    }
}
