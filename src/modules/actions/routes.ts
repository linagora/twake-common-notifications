import type { FastifyInstance } from 'fastify'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { enqueue } from '../../events/outbox.ts'
import { asPerson, type Db } from '../../infra/db.ts'
import { notifications } from '../../infra/schema.ts'
import type { Live } from '../live/live.ts'
import {
  actorsOf,
  callerFrom,
  mine,
  readEvents,
  serialize,
  type Authenticate,
  type StoredAction
} from '../notifications/routes.ts'
import { namesOf } from '../people/people.ts'

const params = z.object({ id: z.uuid(), action: z.string() })

export function registerActionRoute(
  app: FastifyInstance,
  deps: {
    db: Db
    authenticate: Authenticate
    live?: Live
    // Told after a claim commits, so the call to the app starts at once.
    onClaimed?: () => void
  }
): void {
  const callerOf = callerFrom(deps.authenticate)

  app.post('/notifications/:id/actions/:action', async (request, reply) => {
    const caller = await callerOf(request, reply)
    if (caller === null) return reply
    const parsed = params.safeParse(request.params)
    if (!parsed.success) return reply.code(404).send({ error: 'not_found' })
    const { id, action } = parsed.data
    const now = new Date()
    const outcome = await asPerson(deps.db, caller, async tx => {
      // The lock makes a second call at once wait for the first one's claim.
      const [row] = await tx
        .select()
        .from(notifications)
        .where(and(eq(notifications.id, id), mine(caller)))
        .for('update')
      if (row === undefined) return { error: 'not_found' as const }
      const offered = (row.actions as StoredAction[]).some(
        link => link.id === action
      )
      if (!offered) return { error: 'unknown_action' as const }
      if (row.actionId === action) return { row, claimed: false }
      if (row.actionId !== null) return { error: 'action_taken' as const }
      const [claimed] = await tx
        .update(notifications)
        .set({
          actionId: action,
          actionState: 'pending',
          actionCode: null,
          actionClaim: sql`gen_random_uuid()`,
          actionAttempts: 0,
          actionNextAt: sql`now()`,
          readAt: sql`coalesce(${notifications.readAt}, ${now.toISOString()}::timestamptz)`
        })
        .where(and(eq(notifications.id, id), isNull(notifications.actionId)))
        .returning()
      if (claimed === undefined) return { error: 'action_taken' as const }
      deps.live?.tell(tx, { ...caller, id, kind: 'updated' })
      if (row.readAt === null) {
        for (const event of readEvents(claimed, now)) await enqueue(tx, event)
      }
      return { row: claimed, claimed: true }
    })
    if ('error' in outcome) {
      const status = { not_found: 404, unknown_action: 422, action_taken: 409 }
      return reply.code(status[outcome.error]).send({ error: outcome.error })
    }
    if (outcome.claimed) deps.onClaimed?.()
    const names = await namesOf(deps.db, actorsOf([outcome.row]))
    return reply.code(202).send(serialize(outcome.row, names))
  })
}
