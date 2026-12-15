# API

The contract is the OpenAPI of the service (`notifications/openapi/twake-common-notifications.yaml` in twake-adr).

## The token

The routes below are served under `/api`, the server URL of the OpenAPI, once the OIDC client is set (see the configuration). Each takes `Authorization: Bearer <token>`, the LemonLDAP access token of the app that mounts the bar.

- The service introspects the token with its own confidential client. The token must be active and hold the service's client id in `aud`: the client of each app lists it among its additional audiences.
- The person is the `sub` of the introspection, their nickname, as common settings reads it. Their email comes from userinfo, called with the token: the client of each app exports `email`.
- A refused token gets `401` with `WWW-Authenticate: Bearer`. When LemonLDAP does not answer, answers without JSON, or refuses the service's own credentials, `503` with `unavailable`, so the client keeps its token. A `503` is never kept.
- A checked token is kept for `TOKEN_CACHE_SECONDS`, never past its `exp`, the end of the access token. A revocation shows after at most that long. A refused token is kept 10 seconds.
- CORS: the pages of `CORS_ORIGINS` may call the service. A preflight needs no token. No credentials: the token goes in `Authorization`, never in a cookie.

## Notifications

Each route answers only the caller's own notifications.

- `GET /notifications`: most recent first. Filters: `app`, `read=true|false`, `priority=high`, `archived=true` (the archive view; archived lines are left out otherwise), `limit` (1 to 100, 30 by default) and `cursor` (the `next_cursor` of the previous page). `400` on an invalid filter.
- `GET /notifications/unread-count`: unread lines out of the archive.
- `POST /notifications/:id/read`: sets the read time only when empty. `204`, or `404` when the notification is not the caller's.
- `POST /notifications/:id/unread`, `POST /notifications/:id/archive`: `204` or `404`.
- `POST /notifications/:id/actions/:action`: answers a notification on the spot, with one of the links the line offers (`actions` of the line). See below.
- `GET /stream`: Server-Sent Events, read with `fetch` so the token goes in `Authorization`. It sends `unread_count` (`{ "count": n }`) at once, then on each change of one of the caller's notifications `notification.created` or `notification.updated` (the line as `GET /notifications` shows it) followed by `unread_count`. A `: heartbeat` comment every 25 s. `Cache-Control: no-store` and `X-Accel-Buffering: no`. It closes when the token expires, or when a check, every `TOKEN_CACHE_SECONDS`, refuses it; a check that gets no answer leaves it open. A person holds at most 5 streams on a replica, `429` beyond. Purged lines send nothing; a client refetches what it shows when it reconnects.

## Actions

`POST /notifications/:id/actions/:action` claims the action of the caller's own line, marks the line read, and answers `202` with the line, whose `action` is `{ id, state, code? }`. The call to the app of origin comes after, so the result arrives on the stream as `notification.updated`. `action` is absent until one is taken.

- `404` `not_found` when the line is not the caller's. `422` `unknown_action` when the line does not offer the action. `409` `action_taken` when another action of the line was already taken (one per line). The same action again is `202` with the same line, and calls the app no more.
- A person may make 10 calls a minute on a replica, then `429` `too_many_requests`. The count is in memory, per replica.
- The claim is one atomic write: two calls at once give one claim. A line unread becomes read, and the app of origin is told as for `POST /notifications/:id/read`.
- The service calls the stored link (method `POST`, `PUT`, `PATCH` or `DELETE`, and a path) against the base URL of the app's API, from `APP_APIS`, never from the fact. The path must start with a single `/`, with no `..`, backslash, space, fragment or encoded dot, slash or backslash, and the URL must stay under the base URL. A line with another link, or an app without an entry in `APP_APIS`, goes to `failed` without a call.
- The link must also match the route the manifest of the app declares for that action of that notification event, checked when the fact arrives (a link that does not match is not kept) and again just before the call, so a route the app drops stops running and goes to `failed` without a call. The method must be the declared one, and the path the declared template: a literal segment is equal, a `{param}` is exactly one non-empty segment, without `/` or `\`, and neither `.` nor `..` nor an encoded form of them. A query string is refused unless the declared path has one, and then it must be equal.
- The call carries `Authorization: Bearer <the app's service token>`, `X-User-Sub: <the nickname>` and `Idempotency-Key: <notification id>:<action id>:<claim>`, no body, a 10 s timeout, and follows no redirect. The person's token is never forwarded.
- `state`:
  - `pending`: the call is not made or not over.
  - `done`: the app answered 2xx.
  - `refused`: the app answered a 4xx other than 401, 403, 408 and 429. `code` is the `error` string of its JSON body, read from its first 4 KiB, when it matches `^[a-z][a-z_]*$` and holds 64 characters at most. It is not retried.
  - `failed`: no usable link, route or API, a 401 or 403 (the service token is wrong, logged), or a 408, a 429, a 5xx, a network error or a timeout on each of 3 attempts, spaced by 1 s then 5 s. The line offers its redirection.
- Calls run outside any transaction, by one replica per line. A line left `pending` by a crash is called again, so an app must honour the `Idempotency-Key`. The key is the same for every attempt at one claim, and new for the next claim of the line.
- A new fact on the line resets its action: a call still under way writes nothing, and the line offers its links again.

## Preferences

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
