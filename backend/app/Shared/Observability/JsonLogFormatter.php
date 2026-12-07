<?php

namespace App\Shared\Observability;

use DateTimeZone;
use Monolog\Formatter\FormatterInterface;
use Monolog\LogRecord;

/**
 * One JSON object per line (what log collectors such as Loki, ELK or
 * `docker compose logs | jq` expect). The fields that identify the line come
 * first: timestamp, level, service, instance, correlation_id, message.
 */
final class JsonLogFormatter implements FormatterInterface
{
    public function format(LogRecord $record): string
    {
        $extra = $record->extra;

        $line = [
            'timestamp' => $record->datetime->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z'),
            'level' => strtolower($record->level->getName()),
            'service' => $extra['service'] ?? null,
            'instance' => $extra['instance'] ?? null,
            'correlation_id' => $extra['correlation_id'] ?? null,
            'message' => $record->message,
        ];
        unset($extra['service'], $extra['instance'], $extra['correlation_id']);

        if ($record->context !== []) {
            $line['context'] = $record->context;
        }
        if ($extra !== []) {
            $line['extra'] = $extra;
        }

        $json = json_encode(
            $line,
            JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR,
        );

        return ($json === false ? '{"level":"error","message":"log line could not be encoded"}' : $json)."\n";
    }

    public function formatBatch(array $records): string
    {
        $out = '';
        foreach ($records as $record) {
            $out .= $this->format($record);
        }

        return $out;
    }
}
