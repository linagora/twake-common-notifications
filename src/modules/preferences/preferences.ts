import type { FastifyInstance, FastifyReply } from 'fastify'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { enqueue } from '../../events/outbox.ts'
import { asPerson, type Db, type Person, type Tx } from '../../infra/db.ts'
import { preferences } from '../../infra/schema.ts'
import type { AppEvent, Catalogue, Frequency } from '../catalogue/catalogue.ts'
import { callerFrom, type Authenticate } from '../notifications/routes.ts'

export type Channel = 'in_app' | 'mail'

interface Choice {
  enabled: boolean
  frequency?: Frequency
}

type Stored = Map<string, Choice>

const slug = z.string().regex(/^[a-z][a-z0-9-]*$/)
const frequency = z.enum(['instant', 'daily'])

const update = z.strictObject({
  app: slug,
  changes: z
    .array(
      z
        .strictObject({
          event: z.string().min(1).max(255),
          channel: z.enum(['in_app', 'mail']),
          enabled: z.boolean().optional(),
          frequency: frequency.optional()
        })
        .refine(
          change =>
            change.enabled !== undefined || change.frequency !== undefined,
          'needs enabled or frequency'
        )
    )
    .min(1)
    .max(100)
})

type Change = z.infer<typeof update>['changes'][number]

type PreferenceErrorCode =
  'cannot_turn_off' | 'unknown_event' | 'unknown_frequency'

export class PreferenceError extends Error {
  readonly code: PreferenceErrorCode

  constructor(code: PreferenceErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

const keyOf = (event: string, channel: Channel) => `${event} ${channel}`

async function storedOf(tx: Tx, person: Person, app: string): Promise<Stored> {
  const rows = await tx
    .select()
    .from(preferences)
    .where(
      and(
        eq(preferences.userNickname, person.nickname),
        eq(preferences.app, app)
      )
    )
  return new Map(
    rows.map(row => [
      keyOf(row.event, row.channel as Channel),
      {
        enabled: row.enabled,
        ...(row.frequency !== null && {
          frequency: row.frequency as Frequency
        })
      }
    ])
  )
}

// What a person gets on a channel: their choice, else the manifest's default.
// An event that cannot be turned off is always on.
function choiceOf(
  event: AppEvent,
  channel: Channel,
  stored: Stored
): Choice | undefined {
  const defaults = event.channels[channel]
  if (defaults === undefined) return undefined
  const own = stored.get(keyOf(event.key, channel))
  const enabled = event.canTurnOff ? (own?.enabled ?? defaults.default) : true
  const mail = channel === 'mail' ? event.channels.mail : undefined
  const chosen = own?.frequency ?? mail?.defaultFrequency
  return { enabled, ...(chosen !== undefined && { frequency: chosen }) }
}

function view(app: string, events: AppEvent[], stored: Stored) {
  return {
    app,
    events: events.map(event => {
      const inApp = choiceOf(event, 'in_app', stored)
      const mail = choiceOf(event, 'mail', stored)
      return {
        key: event.key,
        label: event.label,
        ...(event.description !== undefined && {
          description: event.description
        }),
        can_turn_off: event.canTurnOff,
        priority: event.priority,
        channels: {
          in_app: {
            enabled: inApp?.enabled ?? false,
            default: event.channels.in_app.default
          },
          ...(mail !== undefined &&
            event.channels.mail !== undefined && {
              mail: {
                enabled: mail.enabled,
                default: event.channels.mail.default,
                ...(event.channels.mail.frequencies !== undefined && {
                  frequencies: event.channels.mail.frequencies,
                  ...(mail.frequency !== undefined && {
                    frequency: mail.frequency
                  })
                })
              }
            })
        }
      }
    })
  }
}

// The whole set of an app, defaults included, as apps that send mail keep it.
function published(events: AppEvent[], stored: Stored) {
  return events.flatMap(event =>
    (['in_app', 'mail'] as const).flatMap(channel => {
      const choice = choiceOf(event, channel, stored)
      if (choice === undefined) return []
      const offersFrequency =
        channel === 'mail' && event.channels.mail?.frequencies !== undefined
      return [
        {
          event: event.key,
          channel,
          enabled: choice.enabled,
          ...(offersFrequency &&
            choice.frequency !== undefined && { frequency: choice.frequency })
        }
      ]
    })
  )
}

function check(events: AppEvent[], change: Change): void {
  const event = events.find(candidate => candidate.key === change.event)
  const defaults = event?.channels[change.channel]
  if (event === undefined || defaults === undefined) {
    throw new PreferenceError(
      'unknown_event',
      `the app has no ${change.channel} channel for ${change.event}`
    )
  }
  if (change.enabled === false && !event.canTurnOff) {
    throw new PreferenceError(
      'cannot_turn_off',
      `${change.event} cannot be turned off`
    )
  }
  if (
    change.frequency !== undefined &&
    !(
      change.channel === 'mail' &&
      event.channels.mail?.frequencies?.includes(change.frequency)
    )
  ) {
    throw new PreferenceError(
      'unknown_frequency',
      `${change.event} offers no ${change.frequency} ${change.channel}`
    )
  }
}

/** A person's preferences for an app, or nothing for an unknown app. */
export async function preferencesOf(
  db: Db,
  catalogue: Catalogue,
  person: Person,
  app: string
) {
  const events = catalogue.eventsOf(app)
  if (events === undefined) return undefined
  const stored = await asPerson(db, person, tx => storedOf(tx, person, app))
  return view(app, events, stored)
}

/**
 * Applies every change or none, keeps only what differs from the manifest,
 * and tells the apps the whole set. Throws a PreferenceError on a change the
 * manifest does not allow.
 */
export async function changePreferences(
  db: Db,
  catalogue: Catalogue,
  person: Person,
  app: string,
  changes: Change[]
) {
  const events = catalogue.eventsOf(app)
  if (events === undefined) return undefined
  for (const change of changes) check(events, change)
  return asPerson(db, person, async tx => {
    // Two requests of one person apply one after the other.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`preferences ${person.nickname}`}))`
    )
    const stored = await storedOf(tx, person, app)
    for (const change of changes) {
      const event = events.find(candidate => candidate.key === change.event)
      if (event === undefined) continue
      const key = keyOf(change.event, change.channel)
      const current = choiceOf(event, change.channel, stored)
      const defaults = choiceOf(event, change.channel, new Map())
      // A frequency equal to the default is not kept, so the person follows
      // the manifest if its default changes.
      const chosen = change.frequency ?? stored.get(key)?.frequency
      const own = chosen === defaults?.frequency ? undefined : chosen
      const next: Choice = {
        enabled: change.enabled ?? current?.enabled ?? false,
        ...(own !== undefined && { frequency: own })
      }
      const isDefault =
        next.enabled === defaults?.enabled && next.frequency === undefined
      if (isDefault) stored.delete(key)
      else stored.set(key, next)
      const row = {
        userNickname: person.nickname,
        app,
        event: change.event,
        channel: change.channel
      }
      if (isDefault) {
        await tx
          .delete(preferences)
          .where(
            and(
              eq(preferences.userNickname, row.userNickname),
              eq(preferences.app, app),
              eq(preferences.event, row.event),
              eq(preferences.channel, row.channel)
            )
          )
      } else {
        const values = {
          ...row,
          enabled: next.enabled,
          frequency: next.frequency ?? null
        }
        await tx
          .insert(preferences)
          .values(values)
          .onConflictDoUpdate({
            target: [
              preferences.userNickname,
              preferences.app,
              preferences.event,
              preferences.channel
            ],
            set: {
              enabled: values.enabled,
              frequency: values.frequency,
              updatedAt: sql`now()`
            }
          })
      }
    }
    const now = new Date().toISOString()
    await enqueue(tx, {
      specversion: '1.0',
      id: crypto.randomUUID(),
      source: 'twake://notifications',
      type: 'com.twake.notifications.preferences.updated.v1',
      time: now,
      data: {
        user: { nickname: person.nickname, email: person.email },
        app,
        preferences: published(events, stored)
      }
    })
    return view(app, events, stored)
  })
}

function invalid(reply: FastifyReply, error: z.ZodError) {
  return reply
    .code(400)
    .send({ error: 'invalid_request', message: z.prettifyError(error) })
}

export function registerPreferenceRoutes(
  app: FastifyInstance,
  deps: { db: Db; catalogue: Catalogue; authenticate: Authenticate }
): void {
  const callerOf = callerFrom(deps.authenticate)

  app.get('/preferences', async (request, reply) => {
    const caller = await callerOf(request, reply)
    if (caller === null) return reply
    const query = z.strictObject({ app: slug }).safeParse(request.query)
    if (!query.success) return invalid(reply, query.error)
    const found = await preferencesOf(
      deps.db,
      deps.catalogue,
      caller,
      query.data.app
    )
    if (found === undefined) return reply.code(404).send({ error: 'not_found' })
    return reply.send(found)
  })

  app.put('/preferences', async (request, reply) => {
    const caller = await callerOf(request, reply)
    if (caller === null) return reply
    const body = update.safeParse(request.body)
    if (!body.success) return invalid(reply, body.error)
    try {
      const changed = await changePreferences(
        deps.db,
        deps.catalogue,
        caller,
        body.data.app,
        body.data.changes
      )
      if (changed === undefined) {
        return await reply.code(404).send({ error: 'not_found' })
      }
      return await reply.send(changed)
    } catch (error) {
      if (error instanceof PreferenceError) {
        return reply
          .code(422)
          .send({ error: error.code, message: error.message })
      }
      throw error
    }
  })
}
