# API

- `GET /health/live`: the event consumer is connected, subscribed and not stuck.
- `GET /health/ready`: the service accepts traffic and the database answers.
- `GET /metrics`, on `METRICS_PORT`: Prometheus text.
  - `twake_notifications_events_total{outcome}`: handler attempts on bus messages, by outcome (`received`, `duplicate`, `dead_lettered`, `failed`).
  - `twake_notifications_outbox_pending`: events waiting in the outbox. Absent when the database does not answer.
