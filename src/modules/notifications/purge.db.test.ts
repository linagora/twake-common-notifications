import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import type postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ASSIGNEE } from '../../testing/fixtures.ts'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import { PURGE_LOCK, purgeNotifications } from './purge.ts'

describe.skipIf(TEST_DATABASE_URL === undefined)(
  'the purge on Postgres',
  () => {
    let database: Awaited<ReturnType<typeof freshDatabase>>
    let db: Db
    let client: postgres.Sql
    let owner: postgres.Sql

    beforeAll(async () => {
      database = await freshDatabase(TEST_DATABASE_URL ?? '')
      ;({ db, sql: client } = createDb(database.servingUrl, {
        log: console,
        poolMax: 2
      }))
      ;({ sql: owner } = createDb(database.ownerUrl, {
        log: console,
        poolMax: 1
      }))
    })

    afterAll(async () => {
      await client.end()
      await owner.end()
      await database.drop()
    })

    const insert = (
      objectId: string,
      org: string | null,
      receivedDaysAgo: number,
      archivedDaysAgo: number | null,
      factAt = '2026-01-01T00:00:00Z'
    ) =>
      owner`insert into notifications
      (org_id, user_nickname, user_email, app, source, event, object_type, object_id, object, priority, title, redirect, last_fact_at, updated_at, archived_at)
      values (${org}, ${ASSIGNEE.nickname}, ${ASSIGNEE.email}, 'project', 'twake://tasks', 'project.task.assigned', 'task', ${objectId}, '{}', 'normal', 't', '/',
        ${factAt}, now() - make_interval(days => ${receivedDaysAgo}),
        ${archivedDaysAgo === null ? null : owner`now() - make_interval(days => ${archivedDaysAgo})`})`

    it('deletes archived lines after 30 days and the others after 90, in every organization', async () => {
      await insert('kept', 'acme123', 10, null)
      await insert('old', 'acme123', 91, null)
      await insert('archived-recently', 'other456', 100, 29)
      await insert('archived-long-ago', 'other456', 40, 31)
      await insert('b2c-old', null, 91, null)
      await insert('dated-long-ago', null, 1, null, '2000-01-01T00:00:00Z')
      expect(await purgeNotifications(db)).toBe(3)
      const left = await owner<
        { object_id: string }[]
      >`select object_id from notifications order by object_id`
      expect(left.map(row => row.object_id)).toEqual([
        'archived-recently',
        'dated-long-ago',
        'kept'
      ])
    })

    it('leaves the purge to the replica that holds it', async () => {
      await insert('old-again', 'acme123', 91, null)
      const holder = await owner.reserve()
      try {
        await holder`select pg_advisory_lock(${PURGE_LOCK})`
        expect(await purgeNotifications(db)).toBe(0)
      } finally {
        await holder`select pg_advisory_unlock(${PURGE_LOCK})`
        holder.release()
      }
      expect(await purgeNotifications(db)).toBe(1)
    })
  }
)
