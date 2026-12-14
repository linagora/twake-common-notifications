import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import type postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import { namesOf, settingsHandler } from './people.ts'

// user.settings.updated, as common settings publishes it.
const updated = (version: number, payload: Record<string, unknown>) => ({
  source: 'common-settings',
  nickname: 'Alice',
  request_id: crypto.randomUUID(),
  timestamp: Date.now(),
  version,
  payload: {
    nickname: 'Alice',
    version,
    email: 'alice@example.com',
    ...payload
  }
})

describe.skipIf(TEST_DATABASE_URL === undefined)('people on Postgres', () => {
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

  beforeEach(async () => {
    await owner`delete from people`
  })

  const handle = (body: unknown) => settingsHandler({ db })(body)

  it('keeps the display name and avatar of a person, by nickname', async () => {
    expect(
      await handle(
        updated(2, {
          display_name: 'Alice Martin',
          avatar: 'https://example.com/alice.png'
        })
      )
    ).toBe('kept')
    expect(await namesOf(db, ['alice', 'bob'])).toEqual(
      new Map([
        [
          'alice',
          { name: 'Alice Martin', avatar_url: 'https://example.com/alice.png' }
        ]
      ])
    )
  })

  it('makes the name from first and last names without a display name', async () => {
    await handle(updated(1, { first_name: 'Alice', last_name: 'Martin' }))
    expect((await namesOf(db, ['alice'])).get('alice')).toEqual({
      name: 'Alice Martin'
    })
  })

  it('lets an older version change nothing', async () => {
    await handle(updated(3, { display_name: 'Alice Martin' }))
    expect(await handle(updated(2, { display_name: 'Old name' }))).toBe('stale')
    expect((await namesOf(db, ['alice'])).get('alice')?.name).toBe(
      'Alice Martin'
    )
  })

  it('drops a message without nickname', async () => {
    expect(await handle({ version: 1, payload: {} })).toBe('dropped')
  })

  it('drops a version Postgres cannot keep', async () => {
    expect(await handle(updated(2 ** 31, {}))).toBe('dropped')
  })

  it('leaves out a name Postgres cannot keep', async () => {
    expect(await handle(updated(1, { display_name: 'Al\u0000ice' }))).toBe(
      'kept'
    )
    expect((await namesOf(db, ['alice'])).get('alice')).toEqual({})
  })
})
