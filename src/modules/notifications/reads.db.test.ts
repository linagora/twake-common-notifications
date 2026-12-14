import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import type postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { RejectedEventError } from '../../events/errors.ts'
import { testCatalogue } from '../../testing/catalogue.ts'
import { ASSIGNEE, person, taskAssigned } from '../../testing/fixtures.ts'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import { factHandler } from '../facts/facts.ts'
import { createLive } from '../live/live.ts'
import { readHandler } from './reads.ts'

const STRANGER = { nickname: 'eve', email: 'eve@example.com' }

describe.skipIf(TEST_DATABASE_URL === undefined)(
  'reads from apps on Postgres',
  () => {
    let database: Awaited<ReturnType<typeof freshDatabase>>
    let db: Db
    let client: postgres.Sql
    let owner: postgres.Sql
    const catalogue = testCatalogue()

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

    beforeEach(async () => {
      await owner`delete from notifications`
      await owner`delete from outbox`
      await factHandler({ db, catalogue })({
        ...taskAssigned,
        id: crypto.randomUUID()
      })
    })

    const handle = (body: unknown) => readHandler({ db })(body)

    const read = (data: Record<string, unknown>, overrides = {}) => ({
      specversion: '1.0',
      id: crypto.randomUUID(),
      source: 'twake://tasks',
      type: 'com.twake.tasks.notification.read.v1',
      time: '2026-12-10T09:10:00Z',
      twakeorg: 'acme123',
      data: { user: ASSIGNEE, read_at: '2026-12-10T09:10:00Z', ...data },
      ...overrides
    })

    const readAt = async () =>
      (
        await owner<{ read_at: Date | null }[]>`
          select read_at from notifications`
      )[0]?.read_at ?? null

    it('marks read the notification of an origin_ref, and publishes nothing', async () => {
      expect(
        await handle(read({ origin_ref: taskAssigned.data.origin_ref }))
      ).toBe('read')
      expect(await readAt()).not.toBeNull()
      expect((await owner`select count(*)::int as n from outbox`)[0]?.n).toBe(0)
    })

    it('marks read the notifications of an object', async () => {
      expect(
        await handle(
          read({ object: { type: 'task', id: taskAssigned.data.object.id } })
        )
      ).toBe('read')
      expect(await readAt()).not.toBeNull()
    })

    it('keeps the first read time', async () => {
      await owner`update notifications set read_at = '2026-12-10T08:00:00Z'`
      expect(
        await handle(read({ origin_ref: taskAssigned.data.origin_ref }))
      ).toBe('nothing_to_read')
      expect(new Date((await readAt()) ?? 0)).toEqual(
        new Date('2026-12-10T08:00:00Z')
      )
    })

    it('leaves unread a line whose last fact came after the read', async () => {
      expect(
        await handle(
          read({
            origin_ref: taskAssigned.data.origin_ref,
            read_at: '2026-12-10T08:59:00Z'
          })
        )
      ).toBe('nothing_to_read')
      expect(await readAt()).toBeNull()
    })

    it('leaves unread a line whose last fact is not the one read', async () => {
      await factHandler({ db, catalogue })({
        ...taskAssigned,
        id: crypto.randomUUID(),
        time: '2026-12-10T09:05:00Z',
        data: { ...taskAssigned.data, origin_ref: 'second' }
      })
      expect(
        await handle(read({ origin_ref: taskAssigned.data.origin_ref }))
      ).toBe('nothing_to_read')
      expect(await handle(read({ origin_ref: 'second' }))).toBe('read')
    })

    it("leaves someone else's and another app's notifications alone", async () => {
      expect(
        await handle(
          read({ origin_ref: taskAssigned.data.origin_ref, user: STRANGER })
        )
      ).toBe('nothing_to_read')
      expect(
        await handle(
          read(
            { origin_ref: taskAssigned.data.origin_ref },
            {
              source: 'twake://chat',
              type: 'com.twake.chat.room.read.v1'
            }
          )
        )
      ).toBe('nothing_to_read')
      expect(await readAt()).toBeNull()
    })

    it('ignores its own read events', async () => {
      expect(
        await handle(
          read(
            { origin_ref: taskAssigned.data.origin_ref },
            {
              source: 'twake://notifications',
              type: 'com.twake.notifications.notification.read.v1'
            }
          )
        )
      ).toBe('own')
      expect(await readAt()).toBeNull()
    })

    it('tells the live streams of a line an app read', async () => {
      const live = createLive()
      const kinds: string[] = []
      live.listen(person(ASSIGNEE), message => kinds.push(message.kind))
      await readHandler({ db, live })(
        read({ origin_ref: taskAssigned.data.origin_ref })
      )
      expect(kinds).toEqual(['updated'])
    })

    it('handles a read once', async () => {
      const event = read({ origin_ref: taskAssigned.data.origin_ref })
      expect(await handle(event)).toBe('read')
      expect(await handle(event)).toBe('duplicate')
    })

    it('dead letters a read that names no notification', async () => {
      await expect(handle(read({}))).rejects.toThrow(RejectedEventError)
    })
  }
)
