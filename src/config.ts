import { z } from 'zod'

// Number('') is 0, so a blank value would pass as a count of zero.
const count = (min: number) =>
  z.string().trim().min(1).pipe(z.coerce.number<string>().int().min(min))

const port = count(1).pipe(z.number().max(65535))

// Charts often render an unset value as "", which should mean unset.
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(value => (value === '' ? undefined : value), schema.optional())

const flag = z.enum(['true', 'false']).transform(value => value === 'true')

const configSchema = z
  .object({
    AMQP_URL: z.url({ protocol: /^amqps?$/ }),
    AMQP_EXCHANGE: z.string().min(1).default('activity'),
    // The exchange of the read state and the preferences, which the service
    // declares and publishes on.
    NOTIFICATIONS_EXCHANGE: z.string().min(1).default('notifications'),
    AMQP_QUEUE: z.string().min(1).default('twake-common-notifications'),
    AMQP_DEAD_LETTER_EXCHANGE: optional(z.string().min(1)),
    AMQP_PREFETCH: count(1).default(20),
    // Failures retry in the process, so a redelivery means a crash or a
    // consumer_timeout.
    AMQP_DELIVERY_LIMIT: count(1).default(20),

    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    // The owner of the tables, which migrates. Unset, DATABASE_URL migrates,
    // and then owns the tables, which lifts their row level security.
    DATABASE_MIGRATION_URL: optional(z.url({ protocol: /^postgres(ql)?$/ })),
    MIGRATE_ON_START: flag.default(true),
    DATABASE_POOL_MAX: count(2).default(10),

    OUTBOX_POLL_MS: count(100).default(500),
    // How long a handled fact stays in the inbox, against redeliveries.
    INBOX_RETENTION_HOURS: count(1).default(24),

    HTTP_HOST: z.string().min(1).default('0.0.0.0'),
    HTTP_PORT: port.default(8080),
    METRICS_PORT: port.default(9464),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
      .default('info')
  })
  .superRefine((env, ctx) => {
    if (env.NOTIFICATIONS_EXCHANGE === env.AMQP_EXCHANGE) {
      ctx.addIssue({
        code: 'custom',
        path: ['NOTIFICATIONS_EXCHANGE'],
        message: 'must differ from AMQP_EXCHANGE'
      })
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
