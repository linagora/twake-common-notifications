import type { Db, Tx } from '@linagora/twake-node-server/postgres'
import { asc, count, inArray, sql } from 'drizzle-orm'
import { outbox } from '../infra/schema.ts'

const BATCH = 100
// Any constant shared by every replica: only the holder relays, so events
// leave in order.
const RELAY_LOCK = 0x6e6f7466

export interface OutgoingEvent extends Record<string, unknown> {
  specversion: '1.0'
  id: string
  source: string
  type: string
  time: string
  data: Record<string, unknown>
}

export async function enqueue(tx: Tx, event: OutgoingEvent): Promise<void> {
  await tx.insert(outbox).values({ event })
}

export async function pendingEvents(db: Db): Promise<number> {
  const [row] = await db.select({ pending: count() }).from(outbox)
  return row?.pending ?? 0
}

export type Publish = (
  routingKey: string,
  event: OutgoingEvent,
  messageId: string
) => Promise<void>

export function createRelay(deps: {
  db: Db
  logger: {
    warn(object: object, message: string): void
    error(object: object, message: string): void
  }
  publish: Publish
}) {
  // A failure stops the batch so later events wait for it: what was already
  // published is deleted, and the rest is retried on the next run.
  const relayOnce = () =>
    deps.db.transaction(async tx => {
      const [lock] = await tx.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock(${RELAY_LOCK}) as locked`
      )
      if (lock?.locked !== true) return 0
      const pending = await tx
        .select()
        .from(outbox)
        .orderBy(asc(outbox.id))
        .limit(BATCH)
      const sent: number[] = []
      for (const row of pending) {
        const event = row.event as OutgoingEvent
        try {
          await deps.publish(event.type, event, event.id)
        } catch (error) {
          deps.logger.warn({ err: error, outbox: row.id }, 'relay failed')
          break
        }
        sent.push(row.id)
      }
      if (sent.length > 0) {
        await tx.delete(outbox).where(inArray(outbox.id, sent))
      }
      return sent.length
    })

  return {
    relayOnce,
    start(intervalMs: number) {
      let running = Promise.resolve()
      const timer = setInterval(() => {
        running = running
          .then(async () => {
            while ((await relayOnce()) === BATCH);
          })
          .catch((error: unknown) => {
            deps.logger.error({ err: error }, 'relay run failed')
          })
      }, intervalMs)
      return async () => {
        clearInterval(timer)
        await running
      }
    }
  }
}
