import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import type postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RejectedEventError } from '../../events/errors.ts'
import { taskAssigned } from '../../testing/fixtures.ts'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import { factHandler, forgetSeenEvents } from './facts.ts'

describe.skipIf(TEST_DATABASE_URL === undefined)('facts on Postgres', () => {
  let database: Awaited<ReturnType<typeof freshDatabase>>
  let db: Db
  let client: postgres.Sql

  beforeAll(async () => {
    database = await freshDatabase(TEST_DATABASE_URL ?? '')
    ;({ db, sql: client } = createDb(database.servingUrl, {
      log: console,
      poolMax: 2
    }))
  })

  afterAll(async () => {
    await client.end()
    await database.drop()
  })

  const fact = () => ({ ...taskAssigned, id: crypto.randomUUID() })

  it('handles a fact once', async () => {
    const handle = factHandler({ db })
    const event = fact()
    expect(await handle(event)).toBe('received')
    expect(await handle(event)).toBe('duplicate')
  })

  it('dead letters a malformed fact', async () => {
    await expect(factHandler({ db })({ nope: true })).rejects.toThrow(
      RejectedEventError
    )
  })

  it('forgets the facts seen before a time', async () => {
    const handle = factHandler({ db })
    const event = fact()
    await handle(event)
    await forgetSeenEvents(db, new Date(Date.now() + 1000))
    expect(await handle(event)).toBe('received')
  })
})
