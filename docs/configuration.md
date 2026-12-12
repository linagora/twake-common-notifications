# Configuration

Every setting comes from the environment and is checked at startup. An invalid environment stops the process with the list of every invalid key.

- `AMQP_URL`: the broker, `amqp://` or `amqps://`. Required.
- `AMQP_EXCHANGE`: the exchange of the facts, `activity` by default. The service checks it exists and never declares it.
- `NOTIFICATIONS_EXCHANGE`: the exchange the service publishes on, `notifications` by default. It must differ from `AMQP_EXCHANGE`.
- `AMQP_QUEUE`: the service's quorum queue, `twake-common-notifications` by default.
- `AMQP_DEAD_LETTER_EXCHANGE`: `<queue>.dlx` by default.
- `AMQP_PREFETCH`: messages each replica handles at once, 20 by default.
- `AMQP_DELIVERY_LIMIT`: redeliveries before a message is dead lettered, 20 by default.
- `DATABASE_URL`: the role that serves. It must own no table and have neither `SUPERUSER` nor `BYPASSRLS`. Required.
- `DATABASE_MIGRATION_URL`: the role that owns the tables and migrates. `DATABASE_URL` when unset.
- `MIGRATE_ON_START`: `true` by default. Migrations run under an advisory lock, so replicas can start together.
- `DATABASE_POOL_MAX`: 10 by default.
- `OUTBOX_POLL_MS`: how often the relay publishes, 500 by default.
- `INBOX_RETENTION_HOURS`: how long a handled fact is remembered against redeliveries, 24 by default.
- `HTTP_HOST`, `HTTP_PORT` (8080), `METRICS_PORT` (9464).
- `LOG_LEVEL`: `info` by default.
- `SENTRY_DSN`, `SENTRY_ENVIRONMENT`: Sentry is off when `SENTRY_DSN` is unset.
