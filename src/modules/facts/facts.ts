import { afterCommit, type Db } from '@linagora/twake-node-server/postgres'
import { and, eq, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { RejectedEventError } from '../../events/errors.ts'
import { asService, personOf, type Person } from '../../infra/db.ts'
import {
  disabledMembers,
  notifications,
  preferences,
  seenEvents
} from '../../infra/schema.ts'
import { pathMatches } from '../actions/links.ts'
import {
  fillRoute,
  type Catalogue,
  type NotificationEvent
} from '../catalogue/catalogue.ts'
import type { Live } from '../live/live.ts'

// Postgres refuses a NUL character in text.
const key = z
  .string()
  .min(1)
  .max(255)
  .refine(value => !value.includes('\u0000'), 'contains a NUL character')

// The envelope of a fact (ADR 067). The validator of the manifest section
// checks the data of each type in its publisher's CI; the service reads only
// what it uses.
const fact = z.looseObject({
  specversion: z.literal('1.0'),
  id: key,
  source: key,
  type: z.string().regex(/^com\.twake\.[a-z][a-z0-9-]*\.[a-z0-9_.]+$/),
  time: z.iso.datetime({ offset: true }).optional(),
  twakeorg: key.optional(),
  // The actor's email and nickname (ADR 077). Anything else than valid
  // values only loses the actor, never the fact.
  twakeactor: z.unknown().optional(),
  twakeactornickname: z.unknown().optional(),
  data: z.looseObject({})
})

export type Fact = z.infer<typeof fact>

const APP_OF_TYPE = /^com\.twake\.([a-z][a-z0-9-]*)\./

// An app may only publish its own facts: the type names the app, and the
// source must be that app's. The AMQP user-id, which the broker checks against
// the user that published, is not read: @linagora/rabbitmq-client does not
// pass it on.
export function parseFact(body: unknown): Fact {
  const parsed = fact.safeParse(body)
  if (!parsed.success) {
    throw new RejectedEventError(
      `malformed fact: ${z.prettifyError(parsed.error)}`
    )
  }
  const app = APP_OF_TYPE.exec(parsed.data.type)?.[1]
  if (parsed.data.source !== `twake://${app ?? ''}`) {
    throw new RejectedEventError(
      `the source of ${parsed.data.type} is not twake://${app ?? ''}`
    )
  }
  return parsed.data
}

export type FactOutcome =
  | 'notified'
  | 'no_notification_event'
  | 'unknown_app'
  | 'recipients_disabled'
  | 'turned_off'
  | 'duplicate'

const email = z.email().max(255)

const recipient = z.looseObject({
  nickname: key,
  email,
  reason: key
})

/** The actor of a fact, when it names them fully, to show them. */
export function actorOf(event: Fact): Person | null {
  const actorNickname = key.safeParse(event.twakeactornickname)
  const actorEmail = email.safeParse(event.twakeactor)
  return actorNickname.success && actorEmail.success
    ? personOf(actorNickname.data, actorEmail.data)
    : null
}

// The nickname alone says who acted, whatever the email.
function actorNicknameOf(event: Fact): string | undefined {
  const actorNickname = key.safeParse(event.twakeactornickname)
  return actorNickname.success ? actorNickname.data.toLowerCase() : undefined
}

export const MAX_ORIGIN_REFS = 20
const MAX_ACTION_LENGTH = 2048

// What the notification shows of the fact. The object is required once a
// recipient leads to a notification event.
const notified = z.looseObject({
  object: z.looseObject({ type: key, id: key }),
  preview: z
    .string()
    .max(280)
    .refine(value => !value.includes('\u0000'), 'contains a NUL character')
    .optional(),
  origin_ref: key.optional(),
  actions: z
    .array(
      z
        .looseObject({
          id: key,
          method: z.unknown().optional(),
          path: z.unknown().optional()
        })
        .refine(
          action => JSON.stringify(action).length <= MAX_ACTION_LENGTH,
          `an action is longer than ${String(MAX_ACTION_LENGTH)} characters`
        )
    )
    .max(2)
    .optional()
})

// A recipient without a valid nickname and email, or the actor, is skipped:
// the actor is never notified of their own fact.
function recipientsOf(event: Fact, catalogue: Catalogue) {
  const found = new Map<string, { person: Person; target: NotificationEvent }>()
  let skipped = 0
  const actor = actorNicknameOf(event)
  const listed: unknown = event.data.recipients
  for (const candidate of Array.isArray(listed) ? listed : []) {
    const parsed = recipient.safeParse(candidate)
    if (!parsed.success) {
      skipped++
      continue
    }
    const person = personOf(parsed.data.nickname, parsed.data.email)
    if (person.nickname === actor) continue
    const target = catalogue.eventOf(event.type, parsed.data.reason)
    if (target === undefined) continue
    found.set(`${person.nickname} ${target.key}`, { person, target })
  }
  return { targets: [...found.values()], skipped }
}

export function factHandler(deps: {
  db: Db
  catalogue: Catalogue
  // Told, once per fact, how many of its recipients had no valid nickname and
  // email, with the app that published it.
  skipped?: (app: string, count: number) => void
  live?: Live
}) {
  return async (body: unknown): Promise<FactOutcome> => {
    const event = parseFact(body)
    // `activity` also carries the facts of apps that declare no notification.
    if (!deps.catalogue.declares(event.source)) return 'unknown_app'
    const { targets, skipped } = recipientsOf(event, deps.catalogue)
    const data = targets.length > 0 ? notified.safeParse(event.data) : undefined
    if (data?.success === false) {
      throw new RejectedEventError(
        `malformed fact: ${z.prettifyError(data.error)}`
      )
    }
    return asService(deps.db, async tx => {
      const seen = await tx
        .insert(seenEvents)
        .values({ source: event.source, id: event.id })
        .onConflictDoNothing()
        .returning({ id: seenEvents.id })
      if (seen.length === 0) return 'duplicate'
      if (skipped > 0) {
        const app = APP_OF_TYPE.exec(event.type)?.[1] ?? ''
        afterCommit(tx, () => deps.skipped?.(app, skipped))
      }
      if (data === undefined) return 'no_notification_event'
      const { object, preview, origin_ref: originRef } = data.data
      const factAt = new Date(event.time ?? Date.now())
      const actor = actorOf(event)
      // A disabled member gets no notification until enabled again.
      const disabled = new Set(
        (
          await tx
            .select({ nickname: disabledMembers.userNickname })
            .from(disabledMembers)
            .where(
              or(
                ...targets.map(({ person }) =>
                  eq(disabledMembers.userNickname, person.nickname)
                )
              )
            )
        ).map(row => row.nickname)
      )
      const enabled = targets.filter(
        ({ person }) => !disabled.has(person.nickname)
      )
      if (enabled.length === 0) return 'recipients_disabled'
      // In the app, a person's choice wins over the manifest's default, and
      // an event that cannot be turned off is always on.
      const chosen = new Map(
        (
          await tx
            .select({
              nickname: preferences.userNickname,
              event: preferences.event,
              enabled: preferences.enabled
            })
            .from(preferences)
            .where(
              and(
                eq(preferences.channel, 'in_app'),
                or(
                  ...enabled.map(({ person, target }) =>
                    and(
                      eq(preferences.userNickname, person.nickname),
                      eq(preferences.app, target.app),
                      eq(preferences.event, target.key)
                    )
                  )
                )
              )
            )
        ).map(row => [`${row.nickname} ${row.event}`, row.enabled])
      )
      const wanted = enabled.filter(
        ({ person, target }) =>
          !target.canTurnOff ||
          (chosen.get(`${person.nickname} ${target.key}`) ??
            target.inAppDefault)
      )
      if (wanted.length === 0) return 'turned_off'
      for (const { person, target } of wanted) {
        const declared = new Map(
          target.actions.map(action => [action.id, action])
        )
        const row = {
          orgId: event.twakeorg ?? null,
          userNickname: person.nickname,
          userEmail: person.email,
          app: target.app,
          source: event.source,
          event: target.key,
          objectType: object.type,
          objectId: object.id,
          object,
          priority: target.priority,
          title: target.title,
          // Without a value of the route, a click opens the app itself.
          redirect: fillRoute(target.redirect, event.data) ?? '/',
          actorNickname: actor?.nickname ?? null,
          actorEmail: actor?.email ?? null,
          preview: preview ?? null,
          originRefs: originRef === undefined ? [] : [originRef],
          // Only the links its notification event declares, by method and
          // path template, with their labels.
          actions: (data.data.actions ?? []).flatMap(action => {
            const route = declared.get(action.id)
            return route !== undefined &&
              route.method === action.method &&
              typeof action.path === 'string' &&
              pathMatches(route.path, action.path)
              ? [{ ...action, label: route.label }]
              : []
          }),
          // A clock ahead, or a wrong time, would hold the line at the top and
          // stop the next facts from changing it.
          lastFactAt: sql`least(${factAt.toISOString()}::timestamptz, now())`
        }
        // The line's references, without the new one, then the new one last,
        // so a ref keeps its latest place and the list stays short.
        const refs = sql`case when ${notifications.readAt} is null then array_remove(${notifications.originRefs}, ${originRef ?? null}::text) else '{}'::text[] end || excluded.origin_refs`
        const written = await tx
          .insert(notifications)
          .values(row)
          .onConflictDoUpdate({
            target: [
              notifications.userNickname,
              notifications.app,
              notifications.event,
              notifications.objectType,
              notifications.objectId
            ],
            set: {
              object: row.object,
              title: row.title,
              redirect: row.redirect,
              userEmail: row.userEmail,
              actorNickname: row.actorNickname,
              actorEmail: row.actorEmail,
              preview: row.preview,
              actions: row.actions,
              // The new fact offers its links again: a call still under way
              // no longer matches the line, and writes nothing.
              actionId: null,
              actionState: null,
              actionCode: null,
              actionClaim: null,
              actionAttempts: null,
              actionNextAt: null,
              // A fact on a read line starts the group again.
              count: sql`case when ${notifications.readAt} is null then ${notifications.count} + 1 else 1 end`,
              originRefs: sql`(${refs})[greatest(cardinality(${refs}) - ${sql.raw(String(MAX_ORIGIN_REFS))} + 1, 1):]`,
              lastFactAt: sql`excluded.last_fact_at`,
              readAt: null,
              archivedAt: null,
              updatedAt: sql`now()`
            },
            // An older fact than the last one applied changes nothing.
            setWhere: sql`${notifications.lastFactAt} <= excluded.last_fact_at`
          })
          // xmax is 0 on a row this statement inserted.
          .returning({
            id: notifications.id,
            created: sql<boolean>`xmax = 0`
          })
        for (const { id, created } of written) {
          deps.live?.tell(tx, {
            ...person,
            id,
            kind: created ? 'created' : 'updated'
          })
        }
      }
      return 'notified'
    })
  }
}

export async function forgetSeenEvents(db: Db, before: Date): Promise<number> {
  const forgotten = await db
    .delete(seenEvents)
    .where(lt(seenEvents.seenAt, before))
    .returning({ id: seenEvents.id })
  return forgotten.length
}
