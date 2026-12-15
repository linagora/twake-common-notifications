# Configuration

Every setting comes from the environment and is checked at startup. An invalid environment stops the process with the list of every invalid key.

- `AMQP_URL`: the broker, `amqp://` or `amqps://`. Required.
- `AMQP_EXCHANGE`: the exchange of the facts, `activity` by default. The service checks it exists and never declares it.
- `NOTIFICATIONS_EXCHANGE`: the exchange the service publishes on, `notifications` by default. It must differ from `AMQP_EXCHANGE`.
- `AMQP_QUEUE`: the service's quorum queue, `twake-common-notifications` by default.
- `LIVE_EXCHANGE`: the service's own exchange for live updates between its replicas, `twake-common-notifications.live` by default. Each replica binds an exclusive queue to it.
- `AMQP_DEAD_LETTER_EXCHANGE`: `<queue>.dlx` by default.
- `AMQP_PREFETCH`: messages each replica handles at once, 20 by default.
- `AMQP_DELIVERY_LIMIT`: redeliveries before a message is dead lettered, 20 by default.
- `DATABASE_URL`: the role that serves. It must own no table and have neither `SUPERUSER` nor `BYPASSRLS`. Required.
- `DATABASE_MIGRATION_URL`: the role that owns the tables and migrates. `DATABASE_URL` when unset.
- `MIGRATE_ON_START`: `true` by default. Migrations run under an advisory lock, so replicas can start together.
- `DATABASE_POOL_MAX`: 10 by default.
- `REGISTRY_APPS`: the apps whose manifests the service reads, as comma separated `slug=source` pairs, such as `project=twake://tasks,space=twake://space,chatng=twake://chat`. The source is pinned: a section that declares another source is refused, so an app never takes the facts of another, even when that one has no manifest. A slug and a source each appear once. Required unless `MANIFESTS_DIR` is set, and then it must not be.
- `REGISTRY_URL`: the apps registry, `https://apps-registry.cozycloud.cc` by default. The service reads `GET <REGISTRY_URL>/registry/<slug>/<REGISTRY_CHANNEL>/latest`, with a 10 s timeout, no redirect and at most 1 MiB, and takes `manifest.twake_notifications`.
- `REGISTRY_CHANNEL`: `stable` by default, or `beta` or `dev`.
- `REGISTRY_REFRESH_SECONDS`: how often the manifests are read again, 300 by default. A registry that fails, a manifest that does not validate and a section whose source is not the pinned one keep the last valid manifest of that app. A 404, or a manifest without the section, means the app no longer declares notifications: its last valid manifest is dropped and the service logs a warning with the slug and the state `absent`. The state of each app is on `/metrics`.
- `MANIFESTS_DIR`: the `*.webapp` files of a folder, read in place of the registry, for tests and the devbox. Each file keeps the source it declares, and the first file in name order that claims a source keeps it, the others being logged as errors. Required unless `REGISTRY_APPS` is set, and then it must not be.
- The service consumes no fact before every app of `REGISTRY_APPS` has been read once, and retries every 5 s until then. It keeps the manifests in memory only.
- `OUTBOX_POLL_MS`: how often the relay publishes, 500 by default.
- `APP_APIS`: the API of each app of origin, where the calls of actions go, as JSON by app slug: `{"project":{"url":"https://project.example.com/api","token":"<service token>"}}`. The url is http(s), without query, fragment or credentials. The paths come from the facts but must match a route the app declares in its manifest, so the url is only the base they are joined to. The token is the service token that app accepts with `X-User-Sub`. `{}` by default: the actions of an app without an entry fail. The token is never logged.
- `ACTION_POLL_MS`: how often due action calls are looked for, 1000 by default. It also paces a retry.
- `AUTH_EXCHANGE`, `B2B_EXCHANGE`: where ldap-rest announces deleted and disabled accounts, usually `auth` and `b2b`. The service checks they exist. Unset, it follows none. Each must differ from the other exchanges.
- `SETTINGS_EXCHANGE`: where common settings publishes `user.settings.updated`, usually `settings`. The service checks it exists. Unset, the panel shows no name or avatar.
- `INBOX_RETENTION_HOURS`: how long a handled fact is remembered against redeliveries, 24 by default.
- `OIDC_INTROSPECTION_URL`, `OIDC_USERINFO_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`: the service's own confidential client at LemonLDAP, usually `https://auth.<domain>/oauth2/introspect` and `/oauth2/userinfo`. All four or none: unset, the routes under `/api` are not served.
  - The client must not set `oidcRPMetaDataOptionsUserIDAttr`: the `sub` of the introspection must stay the person's nickname, as common settings reads it.
  - The `exp` of the introspection is the end of the access token (LemonLDAP 2.23.4, `Issuer/OpenIDConnect.pm` line 2342 and `Lib/OpenIDConnect.pm` line 1583).
- `TOKEN_CACHE_SECONDS`: how long a checked token is kept, 60 by default and 60 at most. A revoked token keeps working for at most this long, and an open stream checks its token again at that pace. A refused token is remembered for 10 seconds, or this value when it is shorter.
- `CORS_ORIGINS`: the origins of the apps' pages, comma separated, such as `https://space.example.com,https://*.example.com`. `*` stands for one label of a host. None by default.
- `HTTP_HOST`, `HTTP_PORT` (8080), `METRICS_PORT` (9464).
- `LOG_LEVEL`: `info` by default.
- `SENTRY_DSN`, `SENTRY_ENVIRONMENT`: Sentry is off when `SENTRY_DSN` is unset.
