// One JSON object per line on stdout (docs/logging.md), same shape as the API's
// logs: timestamp, level, service, instance, correlation_id, message, then the
// extra fields. Secrets are removed before anything is printed.
const SERVICE = 'inventory';
const INSTANCE = process.env.HOSTNAME || 'inventory';

const SECRET_NAMES = ['DATABASE_URL', 'INVENTORY_DB_PASSWORD', 'POSTGRES_PASSWORD'];
const SENSITIVE_KEY = /pass(word|wd)|secret|token|authorization|cookie|api[_-]?key/i;

function knownSecrets() {
  return SECRET_NAMES.map((name) => process.env[name]).filter((v) => v && v.length >= 8);
}

function redact(text) {
  let out = String(text);
  for (const secret of knownSecrets()) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out
    .replace(/(:\/\/[^:/\s@]+:)[^@/\s]+@/g, '$1[REDACTED]@') // scheme://user:pass@host
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/((?:password|passwd|secret|token|api[_-]?key)["']?\s*[=:]\s*["']?)[^\s"',&;}]+/gi, '$1[REDACTED]');
}

function clean(fields) {
  const result = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SENSITIVE_KEY.test(key)) {
      result[key] = '[REDACTED]';
    } else if (typeof value === 'string') {
      result[key] = redact(value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function log(level, message, fields = {}) {
  const { correlation_id: correlationId = null, ...rest } = fields;
  const line = {
    timestamp: new Date().toISOString(),
    level,
    service: SERVICE,
    instance: INSTANCE,
    correlation_id: correlationId,
    message: redact(message),
    ...clean(rest),
  };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

module.exports = { log, redact };
