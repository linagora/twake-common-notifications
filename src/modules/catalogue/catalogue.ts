import { z } from 'zod'

export interface Logger {
  warn(object: object, message: string): void
  error(object: object, message: string): void
}

export const SLUG = /^[a-z][a-z0-9-]*$/
export const SOURCE = /^twake:\/\/[a-z][a-z0-9-]*$/

// The twake_notifications section of an app's manifest (ADR 077), as far as
// the service reads it. What it does not read is dropped, which keeps the
// snapshot small, and every size is bounded because a manifest comes from
// outside.
const text = (max: number) => z.string().min(1).max(max)
const channel = z.object({ default: z.boolean() })
const frequency = z.enum(['instant', 'daily'])
const mailChannel = channel.extend({
  frequencies: z.array(frequency).min(2).optional(),
  default_frequency: frequency.optional()
})

// An action path is plain segments and whole {param} segments (the schema and
// validator of ADR 077 say the same). A literal that is a dot segment or hides
// a slash would let the path leave the route the app declared.
const LITERAL = /^[^{}/?#]+$/
const PARAM = /^\{[a-z][a-z0-9_]*\}$/
const ESCAPING = /^\.{1,2}$|%2[ef]/i
const actionPath = (path: string) =>
  path
    .slice(1)
    .split('/')
    .every(
      segment =>
        PARAM.test(segment) ||
        (LITERAL.test(segment) && !ESCAPING.test(segment))
    )

const sectionSchema = z
  .object({
    source: z.string().max(100).regex(SOURCE),
    types: z
      .array(
        z.object({
          type: text(200),
          reasons: z.array(text(100)).max(50)
        })
      )
      .max(200),
    events: z
      .array(
        z.object({
          key: text(200),
          facts: z
            .array(
              z.object({
                type: text(200),
                reason: text(100),
                title: text(200).optional()
              })
            )
            .min(1)
            .max(50),
          channels: z.object({ in_app: channel, mail: mailChannel.optional() }),
          can_turn_off: z.boolean(),
          priority: z.enum(['normal', 'high']),
          label: text(200),
          description: text(1000).optional(),
          title: text(200),
          redirect: text(500).startsWith('/'),
          actions: z
            .array(
              z.object({
                id: text(100),
                label: text(200),
                method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
                path: text(500)
                  .startsWith('/')
                  .refine(
                    actionPath,
                    'a path is literal segments and whole {param} segments, with no query'
                  )
              })
            )
            .max(2)
            .optional()
        })
      )
      .max(200)
  })
  .superRefine((section, ctx) => {
    const prefix = `com.twake.${section.source.slice('twake://'.length)}.`
    const led = new Map<string, string>()
    const underSource = (type: string) => {
      if (!type.startsWith(prefix)) {
        ctx.addIssue({
          code: 'custom',
          message: `${type} does not start with ${prefix}`
        })
      }
    }
    for (const { type } of section.types) underSource(type)
    for (const event of section.events) {
      for (const fact of event.facts) {
        underSource(fact.type)
        const lead = `${fact.type} ${fact.reason}`
        const known = led.get(lead)
        if (known !== undefined) {
          ctx.addIssue({
            code: 'custom',
            message: `${event.key}: ${lead} already leads to ${known}`
          })
        }
        led.set(lead, event.key)
      }
    }
  })

export type Section = z.infer<typeof sectionSchema>

export function parseSection(
  value: unknown,
  slug: string
): { section: Section } | { error: string } {
  const parsed = sectionSchema.safeParse(value)
  if (!parsed.success) return { error: z.prettifyError(parsed.error) }
  const stray = parsed.data.events.find(
    ({ key }) => !key.startsWith(`${slug}.`)
  )
  return stray === undefined
    ? { section: parsed.data }
    : { error: `${stray.key}: the key does not start with ${slug}.` }
}

export interface NotificationEvent {
  app: string
  key: string
  title: string
  redirect: string
  priority: 'normal' | 'high'
  inAppDefault: boolean
  canTurnOff: boolean
  /** The routes the event offers, as its manifest declares them. */
  actions: { id: string; label: string; method: string; path: string }[]
}

export type Frequency = z.infer<typeof frequency>

/** A notification event as the settings of its app show it. */
export interface AppEvent {
  key: string
  label: string
  description?: string
  canTurnOff: boolean
  priority: 'normal' | 'high'
  channels: {
    in_app: { default: boolean }
    mail?: {
      default: boolean
      frequencies?: Frequency[]
      defaultFrequency?: Frequency
    }
  }
}

function appEventOf(event: Section['events'][number]): AppEvent {
  const mail = event.channels.mail
  return {
    key: event.key,
    label: event.label,
    ...(event.description !== undefined && {
      description: event.description
    }),
    canTurnOff: event.can_turn_off,
    priority: event.priority,
    channels: {
      in_app: { default: event.channels.in_app.default },
      ...(mail !== undefined && {
        mail: {
          default: mail.default,
          ...(mail.frequencies !== undefined && {
            frequencies: mail.frequencies
          }),
          ...(mail.default_frequency !== undefined && {
            defaultFrequency: mail.default_frequency
          })
        }
      })
    }
  }
}

export interface Catalogue {
  eventOf(type: string, reason: string): NotificationEvent | undefined
  /** The events of an app, in the order of its manifest; nothing for an unknown app. */
  eventsOf(app: string): AppEvent[] | undefined
  /** The method and path template an app's event declares for an action. */
  actionOf(
    app: string,
    event: string,
    action: string
  ): { method: string; path: string } | undefined
  /** Whether a manifest declares the source, even with nothing to notify. */
  declares(source: string): boolean
}

/**
 * The notification events of the manifests, in the order given. A source that
 * an earlier manifest already claims makes the later manifest count for
 * nothing: its types sit under that source.
 */
export function buildCatalogue(
  manifests: { slug: string; section: Section }[],
  logger: Logger
): Catalogue {
  const owners = new Map<string, string>()
  const byFact = new Map<string, NotificationEvent>()
  const byApp = new Map<string, AppEvent[]>()
  const byAction = new Map<string, { method: string; path: string }>()
  for (const { slug, section } of manifests) {
    const owner = owners.get(section.source)
    if (owner !== undefined) {
      logger.error(
        { slug, source: section.source, owner },
        `${slug}: ${section.source} is already claimed by ${owner}`
      )
      continue
    }
    owners.set(section.source, slug)
    byApp.set(slug, section.events.map(appEventOf))
    for (const event of section.events) {
      for (const { id, method, path } of event.actions ?? []) {
        byAction.set(`${slug} ${event.key} ${id}`, { method, path })
      }
    }
    for (const event of section.events) {
      for (const fact of event.facts) {
        byFact.set(`${fact.type} ${fact.reason}`, {
          app: slug,
          key: event.key,
          title: fact.title ?? event.title,
          redirect: event.redirect,
          priority: event.priority,
          inAppDefault: event.channels.in_app.default,
          canTurnOff: event.can_turn_off,
          actions: event.actions ?? []
        })
      }
    }
  }
  return {
    eventOf: (type, reason) => byFact.get(`${type} ${reason}`),
    eventsOf: app => byApp.get(app),
    actionOf: (app, event, action) => byAction.get(`${app} ${event} ${action}`),
    declares: source => owners.has(source)
  }
}

function resolve(data: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (value, key) =>
        typeof value === 'object' && value !== null
          ? (value as Record<string, unknown>)[key]
          : undefined,
      data
    )
}

/** The manifest's route filled with the fact's data, or nothing when it lacks a value. */
export function fillRoute(route: string, data: unknown): string | undefined {
  const values = new Map(
    [...route.matchAll(/\{([^}]+)\}/g)].map(([, path = '']) => [
      path,
      resolve(data, path)
    ])
  )
  for (const value of values.values()) {
    if (typeof value !== 'string' || value === '') return undefined
  }
  return route.replace(/\{([^}]+)\}/g, (_match, path: string) =>
    encodeURIComponent(values.get(path) as string)
  )
}
