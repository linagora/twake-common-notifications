# API

- `GET /health/live`: the event consumer is connected, subscribed and not stuck.
- `GET /health/ready`: the service accepts traffic and the database answers.
- `GET /metrics`, on `METRICS_PORT`: Prometheus text.
  - `twake_notifications_events_total{outcome}`: handler attempts on bus messages, by outcome (`notified`, `no_notification_event`, `unknown_app`, `duplicate`, `dead_lettered`, `failed`).
  - `twake_notifications_manifest_state{app,state}`: for each app of `REGISTRY_APPS` (or each `*.webapp` file of `MANIFESTS_DIR`), 1 on the state its manifest was last read in and 0 on the three others. `loaded`: a valid section. `absent`: the app declares no notification (a 404, or no section). `invalid`: the manifest does not validate, or its source is not the pinned one. `registry_error`: the registry did not answer. An app in `invalid` or `registry_error` keeps its last valid manifest.
  - `twake_notifications_recipients_skipped_total{app}`: recipients of facts left out for want of a valid nickname and email, by publishing app, counted once per fact.
  - `twake_notifications_outbox_pending`: events waiting in the outbox. Absent when the database does not answer.
