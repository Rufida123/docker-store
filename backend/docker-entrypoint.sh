#!/bin/sh
set -e

# Every instance MUST share the same APP_KEY. A random key per container
# (the old behaviour) means data encrypted/signed by one instance cannot be
# read by another one.
if [ -z "$APP_KEY" ]; then
    echo "APP_KEY is empty. Set the SAME APP_KEY in .env for all instances." >&2
    exit 1
fi

echo "Waiting for the database..."
until php -r '
    $host = getenv("DB_HOST") ?: "db";
    $port = getenv("DB_PORT") ?: "5432";
    $name = getenv("DB_DATABASE") ?: "";
    new PDO("pgsql:host={$host};port={$port};dbname={$name}", getenv("DB_USERNAME"), getenv("DB_PASSWORD"));
' >/dev/null 2>&1; do
    echo "Database is not ready yet, retrying in 2s..."
    sleep 2
done

# Migrations, seeders and the RabbitMQ topology run ONCE, in the one-shot
# "migrate" service (RUN_MIGRATIONS=1). The API instances must not run them:
# three instances starting together would race on the same migrations table
# and the seeder would try to insert the same admin three times.
if [ "$RUN_MIGRATIONS" = "1" ]; then
    DB_READ_HOST= php artisan migrate --force
    DB_READ_HOST= php artisan db:seed --force
    php artisan rabbitmq:setup
    if [ "$MIGRATE_ONLY" = "1" ]; then
        echo "Migrations finished."
        exit 0
    fi
fi

# Refuses to serve with a missing, short or placeholder JWT secret, and
# announces the push notification status.
php artisan app:check-env

echo "API ${INSTANCE_NAME:-} listening on port 3000"
exec frankenphp run --config /app/Caddyfile
