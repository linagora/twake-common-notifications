import { z } from 'zod'
import { SLUG, SOURCE } from './modules/catalogue/catalogue.ts'

// Number('') is 0, so a blank value would pass as a count of zero.
const count = (min: number) =>
  z.string().trim().min(1).pipe(z.coerce.number<string>().int().min(min))

const port = count(1).pipe(z.number().max(65535))

// Charts often render an unset value as "", which should mean unset.
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(value => (value === '' ? undefined : value), schema.optional())

const pinnedApp = z
  .string()
  .transform(pair => pair.split('='))
  .pipe(
    z
      .tuple([z.string().regex(SLUG), z.string().regex(SOURCE)])
      .transform(([slug, source]) => ({ slug, source }))
  )

const flag = z.enum(['true', 'false']).transform(value => value === 'true')

// The API of each app of origin: where an action's call goes and the service
// token that call carries, JSON by app slug. Kept here, never in a fact.
const appApis = z
  .string()
  .default('{}')
  .transform((value, ctx) => {
    try {
      return JSON.parse(value) as unknown
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be JSON' })
      return z.NEVER
    }
  })
  .pipe(
    z.record(
      z.string().regex(/^[a-z][a-z0-9-]*$/),
      z.strictObject({
        url: z.url({ protocol: /^https?$/ }).refine(value => {
          const { search, hash, username, password } = new URL(value)
          return search + hash + username + password === ''
        }, 'must hold no query, fragment or credentials'),
        token: z.string().min(1)
      })
    )
  )

const configSchema = z
  .object({
    AMQP_URL: z.url({ protocol: /^amqps?$/ }),
    AMQP_EXCHANGE: z.string().min(1).default('activity'),
    // The exchange of the read state and the preferences, which the service
    // declares and publishes on.
    NOTIFICATIONS_EXCHANGE: z.string().min(1).default('notifications'),
    AMQP_QUEUE: z.string().min(1).default('twake-common-notifications'),
    // The service's own exchange for live updates between its replicas.
    LIVE_EXCHANGE: z.string().min(1).default('twake-common-notifications.live'),
    AMQP_DEAD_LETTER_EXCHANGE: optional(z.string().min(1)),
    AMQP_PREFETCH: count(1).default(20),
    // Failures retry in the process, so a redelivery means a crash or a
    // consumer_timeout.
    AMQP_DELIVERY_LIMIT: count(1).default(20),
    // Where ldap-rest announces deleted and disabled accounts, usually auth
    // (B2C) and b2b; unset, the service follows none.
    AUTH_EXCHANGE: optional(z.string().min(1)),
    B2B_EXCHANGE: optional(z.string().min(1)),
    // Where common settings publishes user.settings.updated, usually settings;
    // unset, the panel shows no name or avatar.
    SETTINGS_EXCHANGE: optional(z.string().min(1)),

    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    // The owner of the tables, which migrates. Unset, DATABASE_URL migrates,
    // and then owns the tables, which lifts their row level security.
    DATABASE_MIGRATION_URL: optional(z.url({ protocol: /^postgres(ql)?$/ })),
    MIGRATE_ON_START: flag.default(true),
    DATABASE_POOL_MAX: count(2).default(10),

    // Where the manifests come from (ADR 077): the apps registry, for the
    // slug=source pairs in REGISTRY_APPS, or the *.webapp files of
    // MANIFESTS_DIR. The pair pins the source an app may declare.
    REGISTRY_URL: z
      .url({ protocol: /^https?$/ })
      .default('https://apps-registry.cozycloud.cc'),
    REGISTRY_CHANNEL: z.enum(['stable', 'beta', 'dev']).default('stable'),
    REGISTRY_APPS: optional(
      z
        .string()
        .transform(list => list.split(',').map(pair => pair.trim()))
        .pipe(z.array(pinnedApp).min(1).max(50))
        .refine(
          apps =>
            new Set(apps.map(app => app.slug)).size === apps.length &&
            new Set(apps.map(app => app.source)).size === apps.length,
          'a slug and a source must each appear once'
        )
    ),
    REGISTRY_REFRESH_SECONDS: count(1).default(300),
    MANIFESTS_DIR: optional(z.string().min(1)),
    OUTBOX_POLL_MS: count(100).default(500),
    // How long a handled fact stays in the inbox, against redeliveries.
    INBOX_RETENTION_HOURS: count(1).default(24),

    // The service's own confidential client at LemonLDAP, which introspects
    // the bar's tokens (ADR 077). Unset, the HTTP routes are not served.
    OIDC_INTROSPECTION_URL: optional(z.url({ protocol: /^https?$/ })),
    OIDC_USERINFO_URL: optional(z.url({ protocol: /^https?$/ })),
    OIDC_CLIENT_ID: optional(z.string().min(1)),
    OIDC_CLIENT_SECRET: optional(z.string().min(1)),
    // How long a checked token is kept: a revocation shows after at most this.
    TOKEN_CACHE_SECONDS: count(0).pipe(z.number().max(60)).default(60),
    APP_APIS: appApis,
    // How often due action calls are looked for, which also paces a retry.
    ACTION_POLL_MS: count(100).default(1000),
    // The origins of the apps' pages, comma separated; `*` stands for one
    // label of a host, as in https://*.twake.app.
    CORS_ORIGINS: z
      .string()
      .default('')
      .transform(value =>
        value
          .split(',')
          .map(origin => origin.trim())
          .filter(origin => origin !== '')
      )
      .pipe(z.array(z.string().regex(/^https?:\/\/[^/\s]+$/))),

    HTTP_HOST: z.string().min(1).default('0.0.0.0'),
    HTTP_PORT: port.default(8080),
    METRICS_PORT: port.default(9464),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
      .default('info')
  })
  .superRefine((env, ctx) => {
    if (
      (env.REGISTRY_APPS === undefined) ===
      (env.MANIFESTS_DIR === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['REGISTRY_APPS'],
        message: 'set exactly one of REGISTRY_APPS or MANIFESTS_DIR'
      })
    }
    const client = [
      'OIDC_INTROSPECTION_URL',
      'OIDC_USERINFO_URL',
      'OIDC_CLIENT_ID',
      'OIDC_CLIENT_SECRET'
    ] as const
    if (client.some(key => env[key] !== undefined)) {
      for (const key of client.filter(key => env[key] === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'is required with the other OIDC settings'
        })
      }
    }
    if (env.NOTIFICATIONS_EXCHANGE === env.AMQP_EXCHANGE) {
      ctx.addIssue({
        code: 'custom',
        path: ['NOTIFICATIONS_EXCHANGE'],
        message: 'must differ from AMQP_EXCHANGE'
      })
    }
    const seen = new Set([
      env.AMQP_EXCHANGE,
      env.NOTIFICATIONS_EXCHANGE,
      env.LIVE_EXCHANGE,
      env.AMQP_DEAD_LETTER_EXCHANGE ?? `${env.AMQP_QUEUE}.dlx`
    ])
    for (const key of [
      'AUTH_EXCHANGE',
      'B2B_EXCHANGE',
      'SETTINGS_EXCHANGE'
    ] as const) {
      const exchange = env[key]
      if (exchange === undefined) continue
      if (seen.has(exchange)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'must differ from the other exchanges'
        })
      }
      seen.add(exchange)
    }
  })
  .transform(env => ({
    ...env,
    AMQP_DEAD_LETTER_EXCHANGE:
      env.AMQP_DEAD_LETTER_EXCHANGE ?? `${env.AMQP_QUEUE}.dlx`,
    DATABASE_MIGRATION_URL: env.DATABASE_MIGRATION_URL ?? env.DATABASE_URL
  }))

export type Config = z.infer<typeof configSchema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env)
  if (!result.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`)
  }
  return result.data
}
