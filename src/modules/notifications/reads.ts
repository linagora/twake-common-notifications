import { and, eq, isNull, lte, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { RejectedEventError } from '../../events/errors.ts'
import { asService, personOf, type Db } from '../../infra/db.ts'
import { notifications, seenEvents } from '../../infra/schema.ts'
import { parseFact } from '../facts/facts.ts'
import type { Live } from '../live/live.ts'

const OWN_SOURCE = 'twake://notifications'

const key = z.string().min(1).max(255)

// com.twake.<app>.<object>.read.v1 (ADR 077): the person saw an object, or
// their own notification of it, in the app.
const readData = z
  .looseObject({
    user: z.looseObject({
      nickname: key,
      email: z.email().max(255)
    }),
    read_at: z.iso.datetime({ offset: true }),
    origin_ref: key.optional(),
    object: z.looseObject({ type: key, id: key }).optional()
  })
  .refine(
    data => data.origin_ref !== undefined || data.object !== undefined,
    'needs origin_ref or object'
  )

export type ReadOutcome = 'read' | 'nothing_to_read' | 'duplicate' | 'own'

export function readHandler(deps: { db: Db; live?: Live }) {
  return async (body: unknown): Promise<ReadOutcome> => {
    // The binding on com.twake.*.*.read.v1 also brings back the service's own
    // notification.read.
    if (
      typeof body === 'object' &&
      body !== null &&
      (body as { source?: unknown }).source === OWN_SOURCE
    ) {
      return 'own'
    }
    const event = parseFact(body)
    const parsed = readData.safeParse(event.data)
    if (!parsed.success) {
      throw new RejectedEventError(
        `malformed read: ${z.prettifyError(parsed.error)}`
      )
    }
    const { user, origin_ref: originRef, object } = parsed.data
    const readAt = new Date(parsed.data.read_at)
    return asService(deps.db, async tx => {
      const seen = await tx
        .insert(seenEvents)
        .values({ source: event.source, id: event.id })
        .onConflictDoNothing()
        .returning({ id: seenEvents.id })
      if (seen.length === 0) return 'duplicate'
      const person = personOf(user.nickname, user.email)
      // Read only moves forward, and an app read is never published again:
      // the app already knows. A read older than the line's last fact leaves
      // it unread, and so does the read of a fact other than its last one
      // (provisional, ADR 077).
      const updated = await tx
        .update(notifications)
        .set({ readAt })
        .where(
          and(
            eq(notifications.userNickname, person.nickname),
            eq(notifications.source, event.source),
            isNull(notifications.readAt),
            lte(notifications.lastFactAt, readAt),
            or(
              originRef === undefined
                ? undefined
                : sql`${originRef} = ${notifications.originRefs}[cardinality(${notifications.originRefs})]`,
              object === undefined
                ? undefined
                : and(
                    eq(notifications.objectType, object.type),
                    eq(notifications.objectId, object.id)
                  )
            )
          )
        )
        .returning({ id: notifications.id })
      for (const row of updated) {
        deps.live?.tell(tx, { ...person, id: row.id, kind: 'updated' })
      }
      return updated.length > 0 ? 'read' : 'nothing_to_read'
    })
  }
}
