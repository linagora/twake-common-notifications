import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import Fastify, { type FastifyInstance } from 'fastify'
import type postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { projectEvents, testCatalogue } from '../../testing/catalogue.ts'
import { ASSIGNEE, person, taskAssigned } from '../../testing/fixtures.ts'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import { factHandler } from '../facts/facts.ts'
import { createLive } from '../live/live.ts'
import type { Caller } from '../notifications/routes.ts'
import { registerActionRoute } from './routes.ts'

const links = [
  { id: 'accept', method: 'POST', path: '/tasks/t1/accept' },
  { id: 'decline', method: 'POST', path: '/tasks/t1/decline' }
]

const withDecline = {
  ...projectEvents,
  events: projectEvents.events.map(event =>
    event.key === 'project.task.assigned'
      ? {
          ...event,
          actions: [
            ...(event.actions ?? []),
            {
              id: 'decline',
              label: 'notifications.actions.decline',
              method: 'POST',
              path: '/tasks/{id}/decline'
            }
          ]
        }
      : event
  )
}

const callers: Record<string, Caller> = {
  bob: person(ASSIGNEE),
  eve: { nickname: 'eve', email: 'eve@example.com' }
}

interface Line {
  id: string
  read_at: string | null
  action?: { id: string; state: string; code?: string }
}

describe.skipIf(TEST_DATABASE_URL === undefined)(
  'the action route on Postgres',
  () => {
    let database: Awaited<ReturnType<typeof freshDatabase>>
    let db: Db
    let client: postgres.Sql
    let owner: postgres.Sql
    let app: FastifyInstance
    const live = createLive()
    const catalogue = testCatalogue([withDecline])
    let claimed = 0

    beforeAll(async () => {
      database = await freshDatabase(TEST_DATABASE_URL ?? '')
      ;({ db, sql: client } = createDb(database.servingUrl, {
        log: console,
        poolMax: 6
      }))
      ;({ sql: owner } = createDb(database.ownerUrl, {
        log: console,
        poolMax: 1
      }))
      app = Fastify()
      registerActionRoute(app, {
        db,
        live,
        authenticate: token => Promise.resolve(callers[token] ?? null),
        perMinute: 1000,
        onClaimed: () => {
          claimed++
        }
      })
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
      claimed = 0
    })

    const notify = async () => {
      await factHandler({ db, catalogue })({
        ...taskAssigned,
        id: crypto.randomUUID(),
        data: { ...taskAssigned.data, actions: links }
      })
      const [row] = await owner<{ id: string }[]>`select id from notifications`
      return row?.id ?? ''
    }

    const run = (id: string, action: string, token = 'bob') =>
      app.inject({
        method: 'POST',
        url: `/notifications/${id}/actions/${action}`,
        headers: { authorization: `Bearer ${token}` }
      })

    const outbox = () =>
      owner<{ event: { type: string } }[]>`select event from outbox`

    it('refuses a call without a valid token', async () => {
      const id = await notify()
      const response = await app.inject({
        method: 'POST',
        url: `/notifications/${id}/actions/accept`
      })
      expect(response.statusCode).toBe(401)
    })

    it('claims the action, marks the line read and tells the app of origin', async () => {
      const id = await notify()
      const response = await run(id, 'accept')
      expect(response.statusCode).toBe(202)
      expect(response.json<Line>()).toMatchObject({
        id,
        action: { id: 'accept', state: 'pending' }
      })
      expect(response.json<Line>().read_at).not.toBeNull()
      const [row] = await owner<
        { action_claim: string; action_attempts: number }[]
      >`select action_claim, action_attempts from notifications`
      expect(row?.action_claim).toMatch(/^[0-9a-f-]{36}$/)
      expect(row?.action_attempts).toBe(0)
      expect((await outbox()).map(({ event }) => event.type)).toEqual([
        'com.twake.notifications.notification.read.v1'
      ])
      expect(claimed).toBe(1)
    })

    it('tells the live streams of the claim', async () => {
      const id = await notify()
      const kinds: string[] = []
      const leave = live.listen(person(ASSIGNEE), message => {
        if (message.id === id) kinds.push(message.kind)
      })
      await run(id, 'accept')
      leave()
      expect(kinds).toEqual(['updated'])
    })

    it('keeps an earlier read time and tells nothing more', async () => {
      const id = await notify()
      await owner`update notifications set read_at = '2026-12-01T00:00:00Z'`
      const response = await run(id, 'accept')
      expect(response.json<Line>().read_at).toBe('2026-12-01T00:00:00.000Z')
      expect(await outbox()).toHaveLength(0)
    })

    it('answers 404 for an unknown line, and for the line of someone else', async () => {
      const id = await notify()
      expect(
        (await run('6f1c1b5e-0000-4000-8000-000000000009', 'accept')).statusCode
      ).toBe(404)
      expect((await run('nonsense', 'accept')).statusCode).toBe(404)
      const other = await run(id, 'accept', 'eve')
      expect(other.statusCode).toBe(404)
      expect(other.json()).toEqual({ error: 'not_found' })
      const [row] = await owner<
        { action_id: string | null }[]
      >`select action_id from notifications`
      expect(row?.action_id).toBeNull()
    })

    it('answers 422 for an action the line does not offer', async () => {
      const id = await notify()
      for (const action of ['archive', 'Accept']) {
        const response = await run(id, action)
        expect(response.statusCode).toBe(422)
        expect(response.json()).toEqual({ error: 'unknown_action' })
      }
    })

    it('answers 202 with the same line for the same action again', async () => {
      const id = await notify()
      const first = await run(id, 'accept')
      const [before] = await owner<
        { action_claim: string }[]
      >`select action_claim from notifications`
      const again = await run(id, 'accept')
      expect(again.statusCode).toBe(202)
      expect(again.json()).toEqual(first.json())
      const [after] = await owner<
        { action_claim: string }[]
      >`select action_claim from notifications`
      expect(after?.action_claim).toBe(before?.action_claim)
      expect(await outbox()).toHaveLength(1)
      expect(claimed).toBe(1)
    })

    it('answers 409 for another action once one is taken', async () => {
      const id = await notify()
      await run(id, 'accept')
      const response = await run(id, 'decline')
      expect(response.statusCode).toBe(409)
      expect(response.json()).toEqual({ error: 'action_taken' })
    })

    it('limits the calls of a person for a minute, per replica', async () => {
      const id = await notify()
      let clock = Date.parse('2026-12-14T10:00:00Z')
      const limited = Fastify()
      registerActionRoute(limited, {
        db,
        authenticate: token => Promise.resolve(callers[token] ?? null),
        perMinute: 2,
        now: () => clock
      })
      const call = (token: string) =>
        limited.inject({
          method: 'POST',
          url: `/notifications/${id}/actions/accept`,
          headers: { authorization: `Bearer ${token}` }
        })
      expect((await call('bob')).statusCode).toBe(202)
      expect((await call('bob')).statusCode).toBe(202)
      const refused = await call('bob')
      expect(refused.statusCode).toBe(429)
      expect(refused.json()).toEqual({ error: 'too_many_requests' })
      // Another person has their own count.
      expect((await call('eve')).statusCode).toBe(404)
      clock += 60_000
      expect((await call('bob')).statusCode).toBe(202)
      await limited.close()
    })

    it('gives one claim to two calls at once', async () => {
      const id = await notify()
      const same = await Promise.all([run(id, 'accept'), run(id, 'accept')])
      expect(same.map(response => response.statusCode)).toEqual([202, 202])
      expect(await outbox()).toHaveLength(1)
      expect(claimed).toBe(1)
    })

    // Both calls reach the line while another transaction holds it, so they
    // meet as they would in a race. Only the lock of the claim makes the
    // second wait to see the first one's claim: without it, it loses the
    // update and answers 409 for an action that was taken, as it asked.
    it('makes calls that meet at the line wait for each other', async () => {
      const id = await notify()
      const holder = await owner.reserve()
      await holder`begin`
      await holder`select id from notifications where id = ${id} for update`
      const meeting = Promise.all([run(id, 'accept'), run(id, 'accept')])
      await new Promise(resolve => setTimeout(resolve, 500))
      await holder`commit`
      holder.release()
      const calls = await meeting
      expect(calls.map(response => response.statusCode)).toEqual([202, 202])
      expect(await outbox()).toHaveLength(1)
      expect(claimed).toBe(1)
    })

    it('lets only one of two different actions at once win', async () => {
      const id = await notify()
      const calls = await Promise.all([run(id, 'accept'), run(id, 'decline')])
      expect(calls.map(response => response.statusCode).sort()).toEqual([
        202, 409
      ])
      const winner = calls.find(response => response.statusCode === 202)
      const [row] = await owner<
        { action_id: string }[]
      >`select action_id from notifications`
      expect(winner?.json<Line>().action?.id).toBe(row?.action_id)
    })
  }
)
