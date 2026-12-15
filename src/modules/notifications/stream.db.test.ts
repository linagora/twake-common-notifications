import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import Fastify, { type FastifyInstance } from 'fastify'
import type postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { testCatalogue } from '../../testing/catalogue.ts'
import { ASSIGNEE, person, taskAssigned } from '../../testing/fixtures.ts'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import { factHandler } from '../facts/facts.ts'
import { createLive } from '../live/live.ts'
import { registerNotificationRoutes, type Caller } from './routes.ts'

describe.skipIf(TEST_DATABASE_URL === undefined)(
  'the stream on Postgres',
  () => {
    let database: Awaited<ReturnType<typeof freshDatabase>>
    let db: Db
    let client: postgres.Sql
    let owner: postgres.Sql
    let app: FastifyInstance
    let base: string
    const live = createLive()
    const catalogue = testCatalogue()
    const callers: Record<string, Caller> = {}

    beforeAll(async () => {
      database = await freshDatabase(TEST_DATABASE_URL ?? '')
      ;({ db, sql: client } = createDb(database.servingUrl, {
        log: console,
        poolMax: 4
      }))
      ;({ sql: owner } = createDb(database.ownerUrl, {
        log: console,
        poolMax: 1
      }))
      app = Fastify()
      registerNotificationRoutes(app, {
        db,
        live,
        authenticate: token => Promise.resolve(callers[token] ?? null),
        maxStreams: 2,
        heartbeatMs: 50
      })
      base = await app.listen({ host: '127.0.0.1', port: 0 })
    })

    afterAll(async () => {
      await app.close()
      await client.end()
      await owner.end()
      await database.drop()
    })

    beforeEach(async () => {
      await owner`delete from notifications`
      callers.bob = person(ASSIGNEE)
    })

    const open = async (token = 'bob') => {
      const controller = new AbortController()
      const response = await fetch(`${base}/stream`, {
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal
      })
      const reader: ReadableStreamDefaultReader<Uint8Array> | undefined =
        response.body?.getReader()
      const decoder = new TextDecoder()
      let text = ''
      return {
        response,
        close: () => {
          controller.abort()
        },
        // Reads until the text holds `until`, or the stream ends.
        async read(until: string) {
          while (reader !== undefined && !text.includes(until)) {
            const { value, done } = await reader.read()
            if (done) break
            text += decoder.decode(value)
          }
          return text
        }
      }
    }

    it('sends the count, then each new notification and the count again', async () => {
      const stream = await open()
      expect(stream.response.headers.get('content-type')).toMatch(
        /^text\/event-stream/
      )
      expect(stream.response.headers.get('cache-control')).toBe('no-store')
      await stream.read('event: unread_count\ndata: {"count":0}')
      await factHandler({ db, catalogue, live })({
        ...taskAssigned,
        id: crypto.randomUUID()
      })
      const text = await stream.read('data: {"count":1}')
      expect(text).toMatch(/event: notification\.created\ndata: \{"id":"/)
      expect(text).toContain('"event":"project.task.assigned"')
      stream.close()
    })

    it('sends a heartbeat comment', async () => {
      const stream = await open()
      expect(await stream.read(': heartbeat')).toContain(': heartbeat')
      stream.close()
    })

    it('refuses a caller without a valid token', async () => {
      const stream = await open('nobody')
      expect(stream.response.status).toBe(401)
    })

    it('bounds the open streams of a person', async () => {
      const first = await open()
      const second = await open()
      await first.read('unread_count')
      await second.read('unread_count')
      const third = await open()
      expect(third.response.status).toBe(429)
      first.close()
      second.close()
    })

    it('closes when the token expires', async () => {
      callers.bob = {
        ...person(ASSIGNEE),
        expiresAt: new Date(Date.now() + 200)
      }
      const stream = await open()
      const text = await stream.read('never sent')
      expect(text).toContain('unread_count')
    })
  }
)
