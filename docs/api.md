# API

The contract is the OpenAPI of the service (`notifications/openapi/twake-common-notifications.yaml` in twake-adr).

## Notifications

These routes are written and tested, and not served yet: they wait for the check of the bar's token (LemonLDAP introspection and audience). Each takes `Authorization: Bearer <token>` and answers `401` without a valid one. The person is the token's `sub`, their nickname, as common settings reads it, and only sees and changes their own notifications.

- `GET /notifications`: most recent first. Filters: `app`, `read=true|false`, `priority=high`, `archived=true` (the archive view; archived lines are left out otherwise), `limit` (1 to 100, 30 by default) and `cursor` (the `next_cursor` of the previous page). `400` on an invalid filter.
- `GET /notifications/unread-count`: unread lines out of the archive.
- `POST /notifications/:id/read`: sets the read time only when empty. `204`, or `404` when the notification is not the caller's.
- `POST /notifications/:id/unread`, `POST /notifications/:id/archive`: `204` or `404`.
- `GET /stream`: Server-Sent Events, read with `fetch` so the token goes in `Authorization`. It sends `unread_count` (`{ "count": n }`) at once, then on each change of one of the caller's notifications `notification.created` or `notification.updated` (the line as `GET /notifications` shows it) followed by `unread_count`. A `: heartbeat` comment every 25 s. `Cache-Control: no-store` and `X-Accel-Buffering: no`. It closes when the token expires. A person holds at most 5 streams on a replica, `429` beyond. Purged lines send nothing; a client refetches what it shows when it reconnects.

## Preferences

Written and tested, not served yet either, with the same token.

- `GET /preferences?app=<slug>`: the notification events of the app, in the order of its manifest, each with its label, `can_turn_off`, priority and channels. A channel gives `enabled` (the person's choice, else the manifest's default) and `default`; the mail channel of an event that offers a choice of frequency also gives `frequencies` and `frequency`. `404` for an app no manifest declares, `400` without a valid `app`.
- `PUT /preferences` with `{ app, changes: [{ event, channel, enabled?, frequency? }] }`: applies every change or none, and answers the preferences of the app after it. `422` with `cannot_turn_off` (turning off an event that cannot be), `unknown_event` (an event or channel the app does not have) or `unknown_frequency` (a frequency the event does not offer). `400` on an invalid body: an unknown field, no change or more than 100, an event longer than 255 characters, or a change with neither `enabled` nor `frequency`. `404` for an unknown app.
- Only a choice that differs from the manifest's default is stored; a change back to the default removes it. An event that cannot be turned off is always on.

## The purge

Lines archived for 30 days, and the others no fact reached for 90 days, are deleted every hour, in batches, by one replica at a time. The age of a line is the time the service got its last fact, whatever time the fact says. Archived again, a line keeps its first archive time.

## Operations

- `GET /health/live`: the event consumer is connected, subscribed and not stuck.
- `GET /health/ready`: the service accepts traffic and the database answers.
- `GET /metrics`, on `METRICS_PORT`: Prometheus text.
  - `twake_notifications_events_total{outcome}`: handler attempts on bus messages, by outcome (`notified`, `no_notification_event`, `unknown_app`, `recipients_disabled`, `turned_off`, `duplicate`, `dead_lettered`, `failed`).
  - `twake_notifications_manifest_state{app,state}`: for each app of `REGISTRY_APPS` (or each `*.webapp` file of `MANIFESTS_DIR`), 1 on the state its manifest was last read in and 0 on the three others. `loaded`: a valid section. `absent`: the app declares no notification (a 404, or no section). `invalid`: the manifest does not validate, or its source is not the pinned one. `registry_error`: the registry did not answer. An app in `invalid` or `registry_error` keeps its last valid manifest.
  - `twake_notifications_recipients_skipped_total{app}`: recipients of facts left out for want of a valid nickname and email, by publishing app, counted once per fact.
  - `twake_notifications_outbox_pending`: events waiting in the outbox. Absent when the database does not answer.
