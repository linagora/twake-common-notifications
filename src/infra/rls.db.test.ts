import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import { sql } from 'drizzle-orm'
import type postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { freshDatabase, TEST_DATABASE_URL } from '../testing/postgres.ts'
import { asPerson, asService } from './db.ts'

const BOB = { nickname: 'bob', email: 'bob@example.com' }
const ALICE = { nickname: 'alice', email: 'alice@example.com' }

const ROWS = {
  notifications: sql`insert into notifications
    (user_nickname, user_email, app, source, event, object_type, object_id, object, priority, title, redirect, last_fact_at)
    values ('bob', 'bob@example.com', 'project', 'twake://tasks', 'project.task.assigned', 'task', 't1', '{}', 'normal', 't', '/', now())`,
  preferences: sql`insert into preferences (user_nickname, app, event, channel, enabled)
    values ('bob', 'project', 'project.task.assigned', 'mail', false)`
}

// Row level security alone, through the serving role: no query here filters
// by person.
describe.skipIf(TEST_DATABASE_URL === undefined)(
  'row level security on Postgres',
  () => {
    let database: Awaited<ReturnType<typeof freshDatabase>>
    let db: Db
    let client: postgres.Sql

    beforeAll(async () => {
      database = await freshDatabase(TEST_DATABASE_URL ?? '')
      ;({ db, sql: client } = createDb(database.servingUrl, {
        log: console,
        poolMax: 2
      }))
      await asService(db, async tx => {
        for (const insert of Object.values(ROWS)) await tx.execute(insert)
      })
    })

    afterAll(async () => {
      await client.end()
      await database.drop()
    })

    const count = (table: string) =>
      sql`select count(*)::int as n from ${sql.raw(table)}`

    for (const table of Object.keys(ROWS) as (keyof typeof ROWS)[]) {
      describe(table, () => {
        it('shows no row to a session that names no one', async () => {
          const [row] = await db.execute<{ n: number }>(count(table))
          expect(row?.n).toBe(0)
        })

        it("shows no row of someone else's", async () => {
          const [row] = await asPerson(db, ALICE, tx =>
            tx.execute<{ n: number }>(count(table))
          )
          expect(row?.n).toBe(0)
        })

        it('shows a person their own rows', async () => {
          const [row] = await asPerson(db, BOB, tx =>
            tx.execute<{ n: number }>(count(table))
          )
          expect(row?.n).toBe(1)
        })

        it('refuses a row written for someone else', async () => {
          const failure: unknown = await asPerson(db, ALICE, tx =>
            tx.execute(ROWS[table])
          ).catch((error: unknown) => error)
          expect(failure).toBeInstanceOf(Error)
          expect(String((failure as Error).cause)).toMatch(/row-level security/)
        })
      })
    }
  }
)
