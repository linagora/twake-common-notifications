import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import type postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { freshDatabase, TEST_DATABASE_URL } from '../testing/postgres.ts'
import {
  createRelay,
  enqueue,
  pendingEvents,
  type OutgoingEvent
} from './outbox.ts'

const silent = { warn: () => undefined, error: () => undefined }

const event = (id: string): OutgoingEvent => ({
  specversion: '1.0',
  id,
  source: 'twake://notifications',
  type: 'com.twake.notifications.notification.read.v1',
  time: '2026-12-10T09:10:00Z',
  data: { user: '6f1c1b5e-0000-4000-8000-000000000002' }
})

describe.skipIf(TEST_DATABASE_URL === undefined)(
  'the outbox on Postgres',
  () => {
    let database: Awaited<ReturnType<typeof freshDatabase>>
    let db: Db
    let client: postgres.Sql

    beforeAll(async () => {
      database = await freshDatabase(TEST_DATABASE_URL ?? '')
      ;({ db, sql: client } = createDb(database.servingUrl, {
        log: console,
        poolMax: 4
      }))
    })

    afterAll(async () => {
      await client.end()
      await database.drop()
    })

    beforeEach(async () => {
      await client`delete from outbox`
    })

    it('publishes in order, with the type as routing key and the id as message id', async () => {
      await db.transaction(async tx => {
        await enqueue(tx, event('a'))
        await enqueue(tx, event('b'))
      })
      const published: [string, string][] = []
      const relay = createRelay({
        db,
        logger: silent,
        publish: (routingKey, body, messageId) => {
          expect(body.id).toBe(messageId)
          published.push([routingKey, messageId])
          return Promise.resolve()
        }
      })
      expect(await relay.relayOnce()).toBe(2)
      expect(published).toEqual([
        ['com.twake.notifications.notification.read.v1', 'a'],
        ['com.twake.notifications.notification.read.v1', 'b']
      ])
      expect(await pendingEvents(db)).toBe(0)
    })

    it('keeps an event a rolled back transaction wrote out of the outbox', async () => {
      await db
        .transaction(async tx => {
          await enqueue(tx, event('a'))
          throw new Error('rollback')
        })
        .catch(() => undefined)
      expect(await pendingEvents(db)).toBe(0)
    })

    it('stops at the first failure and keeps the rest for the next run', async () => {
      await db.transaction(async tx => {
        for (const id of ['a', 'b', 'c']) await enqueue(tx, event(id))
      })
      const relay = createRelay({
        db,
        logger: silent,
        publish: (_key, _body, id) =>
          id === 'b'
            ? Promise.reject(new Error('broker down'))
            : Promise.resolve()
      })
      expect(await relay.relayOnce()).toBe(1)
      expect(await pendingEvents(db)).toBe(2)
    })

    it('lets one replica relay at a time', async () => {
      await db.transaction(async tx => enqueue(tx, event('a')))
      const { promise: held, resolve: release } =
        Promise.withResolvers<undefined>()
      const slow = createRelay({
        db,
        logger: silent,
        publish: () => held
      })
      const fast = createRelay({
        db,
        logger: silent,
        publish: () => Promise.resolve()
      })
      const first = slow.relayOnce()
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(await fast.relayOnce()).toBe(0)
      release(undefined)
      expect(await first).toBe(1)
    })
  }
)
