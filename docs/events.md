# Events

## Consumed

- On `activity`, bound to `#`: every fact. The queue is a quorum queue with a delivery limit and its own dead letter exchange. Every replica consumes it.
- A fact is handled once: its `(source, id)` is written in the transaction of its effects, and a redelivery is acked as a duplicate.
- A person is named as common settings names them (ADR 077): `nickname` and `email` on a recipient, `twakeactornickname` and `twakeactor` for the actor. The nickname is the key; both are kept lowercased.
- Each recipient with both whose `reason` leads to a notification event of the manifest of its app (the `twake_notifications` section) gets a notification when the event is on in the app for them: their own choice, else the manifest's default. An event that cannot be turned off always notifies. A recipient without them is skipped and counted. The actor is never notified of their own fact.
- A fact whose `source` no manifest declares notifies nobody and is counted as `unknown_app`: `activity` also carries the facts of apps that declare no notification, so the message is acked, never dead lettered.
- A notification groups the facts of one recipient, app, notification event and object: a new fact updates the line (count, last actor, preview, `origin_ref`) and makes it unread again, out of the archive. On a read line, the count and the `origin_ref` start again from that fact. A fact older than the last one applied changes nothing. A line keeps its last 20 `origin_ref`, each once.
- Of the action links a fact carries (`data.actions`), a notification keeps only those whose `id`, `method` and `path` match an action the manifest declares for the notification event: same method, and a path that fits the declared template (see the API, Actions). The others are dropped, and the fact is still handled.
- A fact on a line resets the action taken on it (see the API): the line offers its links again.
- A fact's time counts no later than its arrival, so a clock ahead cannot hold a line at the top.
- A preview with a NUL character, or an action longer than 2048 characters, dead letters the fact.
- A route the fact lacks a value for becomes `/`, the app itself.
- A notification belongs to its person, whatever organization published the fact: rows are kept apart by person, not by organization. The fact's `twakeorg` is kept on the line.
- A fact whose `source` is not `twake://<app>`, where `<app>` is the app its `type` names, is dead lettered, and so is a body that is not a CloudEvent.
- A failure is retried only when it may pass later: a lost connection, or a transient database error such as a serialization failure. Any other failure would come back on each retry, so its message is dead lettered.
- The AMQP `user-id` is not checked yet: `@linagora/rabbitmq-client` does not pass it on.
- On `notifications`, which the service declares, bound to `com.twake.*.*.read.v1`: the apps' read events, `com.twake.<app>.<object>.read.v1` with `data.user` (`{ nickname, email }`), `data.read_at`, and `data.origin_ref` or `data.object`. They mark read the person's unread notifications of the same source whose last fact is not after `read_at`, and whose last `origin_ref` is that one, or that are of that object; nothing is published back. The read of an older `origin_ref` of a line leaves it unread (provisional, ADR 077). The service's own `notification.read`, which the binding also brings, is dropped by its source. A read that names neither is dead lettered.
- A Matrix read receipt covers a room up to an event; the service only marks the notification of that exact event or `origin_ref`.
- On `SETTINGS_EXCHANGE`: `user.settings.updated` of common settings. The service keeps, by `nickname`, the display name (or the first and last names) and the avatar, and shows them on the actor of a notification. An older `version` changes nothing; a message it cannot read is dropped.
- On `AUTH_EXCHANGE`: `user.deleted`. On `B2B_EXCHANGE`: `domain.user.deleted`, `domain.organization.deleted`, `b2b.member.disabled`, `b2b.member.enabled` (ADR 059).
  - A deleted person, by the uid ldap-rest gives as `userId`, their nickname, loses their notifications and preferences, and the service forgets their name and avatar. A deletion without it changes nothing.
  - A deleted organization takes away the notifications of its facts.
  - A disabled member, by the uid ldap-rest gives as `username` (inferred from ldap-rest's rules, not checked on a real message), gets no notification until enabled again; an older enabling handled late leaves a newer disabling in place. Their existing notifications are kept.

## Published

- On `notifications`, through a transactional outbox: the relay publishes the rows in id order, one replica at a time, with the type as routing key and the CloudEvent id as message id. A failed publish stops the run; the next run starts again from that row.
- `com.twake.notifications.notification.read.v1`, when a person reads a notification and it was unread: `data.user` (`{ nickname, email }`), `data.app`, `data.object` (type and id), `data.read_at`, and `data.origin_ref`. A line that groups several facts gives one event per `origin_ref`, 20 at most; a line without one gives one event without it. Unread and archive are never published.
- `com.twake.notifications.preferences.updated.v1`, when a person changes their preferences for an app: `data.user` (`{ nickname, email }`), `data.app`, and `data.preferences`, the whole set of the app with the defaults: one item per event and channel, with `enabled`, and `frequency` on a mail channel that offers a choice. An app that sends mails keeps a copy.

## Live

- After each commit that makes a notification or changes its state, the service publishes `{ nickname, email, id, kind }` on `LIVE_EXCHANGE`, routing key `notification.changed`, once and without outbox. Each replica reads it on an exclusive queue of its own, capped at 1000 messages, and tells the streams of that person.
- An action tells it when claimed, and again when the call to the app ends in `done`, `refused` or `failed`.
