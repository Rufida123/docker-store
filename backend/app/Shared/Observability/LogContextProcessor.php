<?php

namespace App\Shared\Observability;

use Monolog\LogRecord;
use Monolog\Processor\ProcessorInterface;

/**
 * Stamps every log line with who wrote it (service + instance) and the
 * correlation ID of the request or message being handled.
 */
final class LogContextProcessor implements ProcessorInterface
{
    public function __invoke(LogRecord $record): LogRecord
    {
        $extra = $record->extra;
        $extra['service'] = Identity::service();
        $extra['instance'] = Identity::instance();
        $extra['correlation_id'] = CorrelationId::get();

        return $record->with(extra: $extra);
    }
}
