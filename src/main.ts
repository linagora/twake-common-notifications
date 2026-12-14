import * as Sentry from '@sentry/node'
import { createServer, handleSignals } from '@linagora/twake-node-server'
import { createDb } from '@linagora/twake-node-server/postgres'
import { pino } from 'pino'
import postgres from 'postgres'
import { loadConfig } from './config.ts'
import { createRelay, pendingEvents } from './events/outbox.ts'
import { consumerAlive, consumerStats, startConsumer } from './infra/amqp.ts'
import { assertRowLevelSecurity, migrate } from './infra/db.ts'
import { registerApi } from './infra/api.ts'
import { registerMetrics } from './infra/metrics.ts'
import { introspectingAuthenticate } from './modules/auth/introspection.ts'
import { accountHandler, accountSources } from './modules/accounts/accounts.ts'
import {
  createManifestStore,
  loadManifests
} from './modules/catalogue/manifests.ts'
import { createActionRunner } from './modules/actions/runner.ts'
import { createLive } from './modules/live/live.ts'
import { settingsHandler } from './modules/people/people.ts'
import { factHandler, forgetSeenEvents } from './modules/facts/facts.ts'
import { purgeNotifications } from './modules/notifications/purge.ts'
import { readHandler } from './modules/notifications/reads.ts'

const SHUTDOWN_DEADLINE_MS = 25_000
const SWEEP_EVERY_MS = 60_000
const PURGE_EVERY_MS = 3_600_000

const config = loadConfig()
const logger = pino({ level: config.LOG_LEVEL })
const lifecycle = handleSignals({
  log: logger,
  deadlineMs: SHUTDOWN_DEADLINE_MS
})

logger.warn(
  'the AMQP user-id is not checked yet: a fact is trusted on its source alone'
)

if (config.MIGRATE_ON_START) {
  // postgres.js resolves the user as it would to connect, PGUSER included,
  // and opens no connection until a query.
  const serving = postgres(config.DATABASE_URL)
  const servingRole = serving.options.user
  await serving.end()
  await migrate(config.DATABASE_MIGRATION_URL, servingRole, logger)
}
const { sql, db } = createDb(config.DATABASE_URL, {
  log: logger,
  poolMax: config.DATABASE_POOL_MAX
})
await assertRowLevelSecurity(sql, logger)

const catalogue = createManifestStore(
  config.MANIFESTS_DIR === undefined
    ? {
        registryUrl: config.REGISTRY_URL,
        channel: config.REGISTRY_CHANNEL,
        apps: config.REGISTRY_APPS ?? []
      }
    : { dir: config.MANIFESTS_DIR },
  logger
)
const live = createLive()
const consumer = consumerStats()
const actions = createActionRunner({
  db,
  apis: config.APP_APIS,
  catalogue,
  live,
  logger
})
let accepting = false
let isAlive = () => true

const server = createServer({
  logger,
  isReady: async () =>
    accepting && consumer.isSubscribed() && (await sql`select 1`).length === 1,
  isAlive: () => isAlive()
})
if (
  config.OIDC_INTROSPECTION_URL !== undefined &&
  config.OIDC_USERINFO_URL !== undefined &&
  config.OIDC_CLIENT_ID !== undefined &&
  config.OIDC_CLIENT_SECRET !== undefined
) {
  await registerApi(server, {
    db,
    catalogue,
    live,
    authenticate: introspectingAuthenticate({
      introspectionUrl: config.OIDC_INTROSPECTION_URL,
      userinfoUrl: config.OIDC_USERINFO_URL,
      clientId: config.OIDC_CLIENT_ID,
      clientSecret: config.OIDC_CLIENT_SECRET,
      cacheTtlMs: config.TOKEN_CACHE_SECONDS * 1000,
      logger
    }),
    recheckMs: config.TOKEN_CACHE_SECONDS * 1000,
    origins: config.CORS_ORIGINS,
    onActionClaimed: actions.kick
  })
} else {
  logger.warn('no OIDC client is set: the notification routes are not served')
}
await server.listen({ host: config.HTTP_HOST, port: config.HTTP_PORT })
const metrics = createServer({ logger, isReady: () => Promise.resolve(true) })
const skippedRecipients = new Map<string, number>()
registerMetrics(metrics, {
  consumer,
  outboxPending: () => pendingEvents(db),
  manifestStates: () => catalogue.states(),
  skippedRecipients
})
await metrics.listen({ host: config.HTTP_HOST, port: config.METRICS_PORT })

// Facts are not consumed before the manifests are known: a fact of an app
// whose manifest is not loaded yet would notify nobody.
await loadManifests(catalogue, logger)
const stopManifests = catalogue.watch(config.REGISTRY_REFRESH_SECONDS * 1000)
const client = await startConsumer(config, logger, consumer, [
  {
    exchange: config.AMQP_EXCHANGE,
    routingKeys: ['#'],
    passive: true,
    handle: factHandler({
      db,
      catalogue,
      live,
      skipped: (app, count) => {
        skippedRecipients.set(app, (skippedRecipients.get(app) ?? 0) + count)
      }
    })
  },
  {
    // The service owns this exchange: it declares it.
    exchange: config.NOTIFICATIONS_EXCHANGE,
    routingKeys: ['com.twake.*.*.read.v1'],
    passive: false,
    handle: readHandler({ db, live })
  },
  ...accountSources(config, accountHandler({ db, logger })),
  ...(config.SETTINGS_EXCHANGE === undefined
    ? []
    : [
        {
          // Common settings owns it.
          exchange: config.SETTINGS_EXCHANGE,
          routingKeys: ['user.settings.updated'] as const,
          passive: true,
          handle: settingsHandler({ db })
        }
      ])
])
const sweeper = setInterval(() => {
  const before = new Date(Date.now() - config.INBOX_RETENTION_HOURS * 3_600_000)
  forgetSeenEvents(db, before).catch((error: unknown) => {
    logger.error({ err: error }, 'the sweep failed')
  })
}, SWEEP_EVERY_MS)
const purger = setInterval(() => {
  purgeNotifications(db).then(
    purged => {
      if (purged > 0) logger.info({ purged }, 'purged notifications')
    },
    (error: unknown) => {
      logger.error({ err: error }, 'the purge failed')
    }
  )
}, PURGE_EVERY_MS)
const relay = createRelay({
  db,
  logger,
  publish: (routingKey, event, messageId) =>
    // One attempt: the relay holds its lock and transaction while it
    // publishes, and its next run retries.
    client.publish(config.NOTIFICATIONS_EXCHANGE, routingKey, event, {
      messageId,
      maxAttempts: 1
    })
})
const stopRelay = relay.start(config.OUTBOX_POLL_MS)
const stopActions = actions.start(config.ACTION_POLL_MS)
await live.connect(client, config.LIVE_EXCHANGE, logger)
isAlive = consumerAlive(client, consumer)
accepting = true
logger.info(
  { queue: config.AMQP_QUEUE, exchange: config.AMQP_EXCHANGE },
  'consuming from RabbitMQ'
)

lifecycle.started(async () => {
  accepting = false
  clearInterval(sweeper)
  clearInterval(purger)
  stopManifests()
  await stopRelay()
  await stopActions()
  await client.close()
  await Promise.all([server.close(), metrics.close()])
  await sql.end()
  await Sentry.flush(2000)
})
