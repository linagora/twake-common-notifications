import type { Db } from '@linagora/twake-node-server/postgres'
import { sql } from 'drizzle-orm'
import { asService } from '../../infra/db.ts'
import { notifications } from '../../infra/schema.ts'

const ARCHIVED_DAYS = 30
const KEPT_DAYS = 90
const BATCH = 1000
// Any constant shared by every replica: one purges at a time.
export const PURGE_LOCK = 0x6e6f7470

const daysAgo = (days: number) => sql`now() - make_interval(days => ${days})`

// The lines of one rule, a batch at a time.
function purgeBatch(db: Db, rule: ReturnType<typeof sql>) {
  return asService(db, async tx => {
    const [lock] = await tx.execute<{ locked: boolean }>(
      sql`select pg_try_advisory_xact_lock(${PURGE_LOCK}) as locked`
    )
    if (lock?.locked !== true) return 0
    const purged = await tx.execute<{ id: string }>(sql`
      delete from ${notifications} where ${notifications.id} in (
        select ${notifications.id} from ${notifications} where ${rule} limit ${BATCH}
      ) returning ${notifications.id}`)
    return purged.length
  })
}

/**
 * Deletes the lines archived 30 days ago, and the others no fact reached for
 * 90 days, of every person. Their age is the time the service got their last
 * fact, whatever time the fact says.
 */
export async function purgeNotifications(db: Db): Promise<number> {
  let total = 0
  for (const rule of [
    sql`${notifications.archivedAt} < ${daysAgo(ARCHIVED_DAYS)}`,
    sql`${notifications.archivedAt} is null and ${notifications.updatedAt} < ${daysAgo(KEPT_DAYS)}`
  ]) {
    let purged: number
    do {
      purged = await purgeBatch(db, rule)
      total += purged
    } while (purged === BATCH)
  }
  return total
}
