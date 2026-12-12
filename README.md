# twake-common-notifications

The notifications service of Twake ([ADR 077](https://github.com/linagora/twake-adr/pull/11)). It reads the facts apps publish on the `activity` exchange and makes the notifications of their recipients, which the bell of the Twake bar shows.

## Develop

```sh
docker compose up -d
npm ci
cp .env.example .env
npm run dev
```

The routes are in [docs/api.md](docs/api.md), the events in [docs/events.md](docs/events.md) and the settings in [docs/configuration.md](docs/configuration.md).

`npm run check` runs lint, format check, type check, tests and build. The database tests need a disposable Postgres in `TEST_DATABASE_URL` (a superuser URL).
