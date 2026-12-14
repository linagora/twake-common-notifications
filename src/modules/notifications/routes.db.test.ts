import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import Fastify, { type FastifyInstance } from 'fastify'
import type postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { testCatalogue } from '../../testing/catalogue.ts'
import {
  ACTOR,
  ASSIGNEE,
  person,
  taskAssigned
} from '../../testing/fixtures.ts'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import { factHandler } from '../facts/facts.ts'
import { createLive } from '../live/live.ts'
import { settingsHandler } from '../people/people.ts'
import { registerNotificationRoutes, type Caller } from './routes.ts'

const callers: Record<string, Caller> = {
  bob: person(ASSIGNEE),
  stranger: { nickname: 'eve', email: 'eve@example.com' },
  // Someone else who holds the same email.
  namesake: { nickname: 'bob2', email: ASSIGNEE.email }
}

describe.skipIf(TEST_DATABASE_URL === undefined)(
  'notification routes on Postgres',
  () => {
    let database: Awaited<ReturnType<typeof freshDatabase>>
    let db: Db
    let client: postgres.Sql
    let owner: postgres.Sql
    let app: FastifyInstance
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
      app = Fastify()
      registerNotificationRoutes(app, {
        db,
        live,
        authenticate: token => Promise.resolve(callers[token] ?? null)
      })
    })

    const live = createLive()

    it('tells the live streams of each change of state', async () => {
      await notify('t1', '2026-12-10T09:00:00Z')
      const [first] = (await list()).items
      const kinds: string[] = []
      const leave = live.listen(person(ASSIGNEE), message => {
        if (message.id === first?.id) kinds.push(message.kind)
      })
      for (const state of ['read', 'read', 'unread', 'archive']) {
        await call('POST', `/notifications/${first?.id ?? ''}/${state}`)
      }
      leave()
      // The second read changed nothing.
      expect(kinds).toEqual(['updated', 'updated', 'updated'])
    })

    afterAll(async () => {
      await app.close()
      await client.end()
      await owner.end()
      await database.drop()
    })

    beforeEach(async () => {
      await owner`delete from notifications`
      await owner`delete from outbox`
    })

    const outbox = async () =>
      (
        await owner<{ event: Record<string, unknown> }[]>`
          select event from outbox order by id`
      ).map(row => row.event)

    it('tells the app of origin once when a notification is read', async () => {
      await notify('t1', '2026-12-10T09:00:00Z')
      const [first] = (await list()).items
      await call('POST', `/notifications/${first?.id ?? ''}/read`)
      await call('POST', `/notifications/${first?.id ?? ''}/read`)
      await call('POST', `/notifications/${first?.id ?? ''}/unread`)
      await call('POST', `/notifications/${first?.id ?? ''}/archive`)
      const events = await outbox()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        specversion: '1.0',
        source: 'twake://notifications',
        type: 'com.twake.notifications.notification.read.v1',
        twakeorg: 'acme123',
        data: {
          user: ASSIGNEE,
          app: 'project',
          origin_ref: taskAssigned.data.origin_ref,
          object: { type: 'task', id: 't1' }
        }
      })
    })

    const notify = (objectId: string, time: string) =>
      factHandler({ db, catalogue })({
        ...taskAssigned,
        id: crypto.randomUUID(),
        time,
        data: {
          ...taskAssigned.data,
          object: { ...taskAssigned.data.object, id: objectId }
        }
      })

    const call = (method: 'GET' | 'POST', url: string, token = 'bob') =>
      app.inject({ method, url, headers: { authorization: `Bearer ${token}` } })

    const list = async (query = '', token = 'bob') =>
      (await call('GET', `/notifications${query}`, token)).json<{
        items: { id: string; object: { id: string }; action?: object }[]
        next_cursor?: string
      }>()

    it('refuses a call without a valid token', async () => {
      expect((await app.inject('/notifications')).statusCode).toBe(401)
      expect((await call('GET', '/notifications', 'nobody')).statusCode).toBe(
        401
      )
    })

    it('lists the caller notifications, most recent first', async () => {
      await notify('t1', '2026-12-10T09:00:00Z')
      await notify('t2', '2026-12-10T10:00:00Z')
      const { items } = await list()
      expect(items.map(item => item.object.id)).toEqual(['t2', 't1'])
      expect(items[0]).toMatchObject({
        app: 'project',
        event: 'project.task.assigned',
        priority: 'normal',
        title: 'notifications.project.task.assigned.title',
        actor: ACTOR,
        count: 1,
        redirect: '/boards/b7e2c9a1-0000-4000-8000-000000000010?task=WEB-12',
        actions: [],
        read_at: null,
        archived_at: null,
        updated_at: '2026-12-10T10:00:00.000Z'
      })
    })

    it('shows the action once one ran, with its code when refused', async () => {
      await notify('t1', '2026-12-10T09:00:00Z')
      expect((await list()).items[0]).not.toHaveProperty('action')
      await owner`update notifications set action_id = 'accept',
        action_state = 'refused', action_code = 'already_member'`
      expect((await list()).items[0]).toMatchObject({
        action: { id: 'accept', state: 'refused', code: 'already_member' }
      })
      await owner`update notifications set action_state = 'done', action_code = null`
      expect((await list()).items[0]).toMatchObject({
        action: { id: 'accept', state: 'done' }
      })
      expect((await list()).items[0]?.action).not.toHaveProperty('code')
    })

    it('names the actor with what common settings told of them', async () => {
      await settingsHandler({ db })({
        nickname: 'alice',
        version: 1,
        payload: {
          display_name: 'Alice Martin',
          avatar: 'https://example.com/alice.png'
        }
      })
      await notify('t1', '2026-12-10T09:00:00Z')
      const [first] = (await list()).items
      expect(first).toMatchObject({
        actor: {
          ...ACTOR,
          name: 'Alice Martin',
          avatar_url: 'https://example.com/alice.png'
        }
      })
      await owner`delete from people`
    })

    it('shows nothing to another person, even with the same email', async () => {
      await notify('t1', '2026-12-10T09:00:00Z')
      expect((await list('', 'stranger')).items).toEqual([])
      expect((await list('', 'namesake')).items).toEqual([])
    })

    it('pages with a cursor', async () => {
      for (const [id, hour] of [
        ['t1', '09'],
        ['t2', '10'],
        ['t3', '11']
      ] as const) {
        await notify(id, `2026-12-10T${hour}:00:00Z`)
      }
      const first = await list('?limit=2')
      expect(first.items.map(item => item.object.id)).toEqual(['t3', 't2'])
      const second = await list(`?limit=2&cursor=${first.next_cursor ?? ''}`)
      expect(second.items.map(item => item.object.id)).toEqual(['t1'])
      expect(second.next_cursor).toBeUndefined()
    })

    it('marks read and unread, and counts the unread', async () => {
      await notify('t1', '2026-12-10T09:00:00Z')
      await notify('t2', '2026-12-10T10:00:00Z')
      const [first] = (await list()).items
      const count = async () =>
        (await call('GET', '/notifications/unread-count')).json<{
          count: number
        }>().count
      expect(await count()).toBe(2)
      expect(
        (await call('POST', `/notifications/${first?.id ?? ''}/read`))
          .statusCode
      ).toBe(204)
      expect(await count()).toBe(1)
      expect((await list('?read=true')).items.map(item => item.id)).toEqual([
        first?.id
      ])
      await call('POST', `/notifications/${first?.id ?? ''}/unread`)
      expect(await count()).toBe(2)
    })

    it('archives out of the list and the count, into the archive view', async () => {
      await notify('t1', '2026-12-10T09:00:00Z')
      const [first] = (await list()).items
      await call('POST', `/notifications/${first?.id ?? ''}/archive`)
      expect((await list()).items).toEqual([])
      expect(
        (await call('GET', '/notifications/unread-count')).json<{
          count: number
        }>().count
      ).toBe(0)
      expect((await list('?archived=true')).items.map(item => item.id)).toEqual(
        [first?.id]
      )
    })

    it('keeps the first archive time when archived again', async () => {
      await notify('t1', '2026-12-10T09:00:00Z')
      const [first] = (await list()).items
      await call('POST', `/notifications/${first?.id ?? ''}/archive`)
      await owner`update notifications set archived_at = '2026-12-01T00:00:00Z'`
      await call('POST', `/notifications/${first?.id ?? ''}/archive`)
      const [row] = await owner<
        { archived_at: Date }[]
      >`select archived_at from notifications`
      expect(new Date(row?.archived_at ?? 0)).toEqual(
        new Date('2026-12-01T00:00:00Z')
      )
    })

    it('filters by app and priority', async () => {
      await notify('t1', '2026-12-10T09:00:00Z')
      expect((await list('?app=project')).items).toHaveLength(1)
      expect((await list('?app=space')).items).toEqual([])
      expect((await list('?priority=high')).items).toEqual([])
    })

    it("answers 404 on someone else's notification", async () => {
      await notify('t1', '2026-12-10T09:00:00Z')
      const [first] = (await list()).items
      expect(
        (
          await call(
            'POST',
            `/notifications/${first?.id ?? ''}/read`,
            'stranger'
          )
        ).statusCode
      ).toBe(404)
    })

    it('refuses an invalid filter', async () => {
      expect((await call('GET', '/notifications?limit=0')).statusCode).toBe(400)
      expect(
        (await call('GET', '/notifications?cursor=nonsense')).statusCode
      ).toBe(400)
    })
  }
)
