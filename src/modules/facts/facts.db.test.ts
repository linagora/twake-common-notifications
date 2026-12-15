import {
  createDb,
  isTransient,
  type Db
} from '@linagora/twake-node-server/postgres'
import type postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { RejectedEventError } from '../../events/errors.ts'
import { asPerson, asService } from '../../infra/db.ts'
import { notifications } from '../../infra/schema.ts'
import { testCatalogue } from '../../testing/catalogue.ts'
import {
  ACTOR,
  ASSIGNEE,
  person,
  taskAssigned
} from '../../testing/fixtures.ts'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import { createLive, type LiveMessage } from '../live/live.ts'
import { factHandler, forgetSeenEvents, MAX_ORIGIN_REFS } from './facts.ts'

const OTHER = { nickname: 'carol', email: 'carol@example.com' }

describe.skipIf(TEST_DATABASE_URL === undefined)('facts on Postgres', () => {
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
  })

  const handle = (body: unknown) => factHandler({ db, catalogue })(body)

  const fact = (
    overrides: Record<string, unknown> = {},
    data: object = {}
  ) => ({
    ...taskAssigned,
    id: crypto.randomUUID(),
    ...overrides,
    data: { ...taskAssigned.data, ...data }
  })

  // Another person acted.
  const byOther = {
    twakeactor: OTHER.email,
    twakeactornickname: OTHER.nickname
  }

  const rows = () =>
    owner<
      {
        org_id: string | null
        user_nickname: string
        user_email: string
        app: string
        source: string
        event: string
        object_id: string
        title: string
        redirect: string | null
        priority: string
        actor_email: string | null
        actor_nickname: string | null
        count: number
        preview: string | null
        origin_refs: string[]
        read_at: Date | null
        archived_at: Date | null
        last_fact_at: Date
      }[]
    >`select * from notifications order by user_nickname`

  it('makes a notification for a recipient whose reason leads to an event', async () => {
    expect(await handle(fact({}, { preview: 'Can you check it?' }))).toBe(
      'notified'
    )
    expect(await rows()).toMatchObject([
      {
        org_id: 'acme123',
        user_nickname: ASSIGNEE.nickname,
        user_email: ASSIGNEE.email,
        app: 'project',
        source: 'twake://tasks',
        event: 'project.task.assigned',
        object_id: taskAssigned.data.object.id,
        title: 'notifications.project.task.assigned.title',
        redirect: '/boards/b7e2c9a1-0000-4000-8000-000000000010?task=WEB-12',
        priority: 'normal',
        actor_email: ACTOR.email,
        actor_nickname: ACTOR.nickname,
        count: 1,
        preview: 'Can you check it?',
        origin_refs: [taskAssigned.data.origin_ref],
        read_at: null
      }
    ])
  })

  it('keeps the person whatever the case of their nickname', async () => {
    await handle(
      fact(
        {},
        {
          recipients: [
            {
              nickname: 'Bob',
              email: 'Bob@Example.com',
              reason: 'assigned'
            }
          ]
        }
      )
    )
    expect((await rows()).map(row => row.user_nickname)).toEqual([
      ASSIGNEE.nickname
    ])
  })

  it('keeps the action links its event offers, with their labels', async () => {
    const accept = { id: 'accept', method: 'POST', path: '/tasks/t1/accept' }
    const other = { id: 'delete', method: 'DELETE', path: '/tasks/t1' }
    await handle(fact({}, { actions: [accept, other] }))
    const [row] = await owner<
      { actions: unknown }[]
    >`select actions from notifications`
    expect(row?.actions).toEqual([
      { ...accept, label: 'notifications.actions.accept' }
    ])
  })

  it.each([
    ['another method', { method: 'GET', path: '/tasks/t1/accept' }],
    ['another route', { method: 'POST', path: '/tasks/t1/decline' }],
    ['a query the manifest does not declare', { path: '/tasks/t1/accept?x=1' }],
    ['a slash in the parameter', { path: '/tasks/a/b/accept' }],
    ['a dot segment as the parameter', { path: '/tasks/../accept' }],
    ['an encoded slash in the parameter', { path: '/tasks/a%2Fb/accept' }],
    ['an empty parameter', { path: '/tasks//accept' }]
  ])('drops an action with %s', async (_name, change) => {
    const accept = { id: 'accept', method: 'POST', path: '/tasks/t1/accept' }
    await handle(fact({}, { actions: [{ ...accept, ...change }] }))
    const [row] = await owner<
      { actions: unknown }[]
    >`select actions from notifications`
    expect(row?.actions).toEqual([])
  })

  it('resets the action of a line when a new fact reaches it', async () => {
    const accept = { id: 'accept', method: 'POST', path: '/tasks/t1/accept' }
    await handle(fact({}, { actions: [accept] }))
    await owner`update notifications set action_id = 'accept',
      action_state = 'pending', action_code = 'x',
      action_claim = gen_random_uuid(), action_attempts = 2,
      action_next_at = now()`
    await handle(fact({ time: '2026-12-10T09:05:00Z' }, { actions: [accept] }))
    const [row] = await owner<Record<string, unknown>[]>`
      select action_id, action_state, action_code, action_claim,
        action_attempts, action_next_at from notifications`
    expect(Object.values(row ?? { x: 1 })).toEqual([
      null,
      null,
      null,
      null,
      null,
      null
    ])
  })

  it('dead letters an action too long to keep', async () => {
    const accept = {
      id: 'accept',
      method: 'POST',
      path: `/tasks/${'x'.repeat(2048)}/accept`
    }
    await expect(
      handle(fact({}, { actions: [accept] }))
    ).rejects.toBeInstanceOf(RejectedEventError)
  })

  it('tells the live streams a line was created, then updated', async () => {
    const live = createLive()
    const seen: LiveMessage[] = []
    live.listen(person(ASSIGNEE), message => seen.push(message))
    const told = factHandler({ db, catalogue, live })
    await told(fact({ time: '2026-12-10T09:00:00Z' }))
    await told(fact({ time: '2026-12-10T10:00:00Z' }))
    const [row] = await owner<{ id: string }[]>`select id from notifications`
    expect(seen).toEqual([
      { ...person(ASSIGNEE), id: row?.id, kind: 'created' },
      { ...person(ASSIGNEE), id: row?.id, kind: 'updated' }
    ])
  })

  it('handles a fact once', async () => {
    const event = fact()
    expect(await handle(event)).toBe('notified')
    expect(await handle(event)).toBe('duplicate')
    expect((await rows())[0]?.count).toBe(1)
  })

  it('notifies nobody when no reason leads to an event', async () => {
    const event = fact(
      {},
      { recipients: [{ ...ASSIGNEE, reason: 'reviewer' }] }
    )
    expect(await handle(event)).toBe('no_notification_event')
    expect(await rows()).toEqual([])
  })

  it('leaves out an event that is off in the app by default', async () => {
    const event = fact({}, { recipients: [{ ...OTHER, reason: 'following' }] })
    expect(await handle(event)).toBe('turned_off')
    expect(await rows()).toEqual([])
  })

  const prefer = (event: string, enabled: boolean) =>
    owner`insert into preferences (user_nickname, app, event, channel, enabled)
      values (${ASSIGNEE.nickname}, 'project', ${event}, 'in_app', ${enabled})`

  it('leaves out an event the recipient turned off', async () => {
    await prefer('project.task.assigned', false)
    expect(await handle(fact())).toBe('turned_off')
    expect(await rows()).toEqual([])
    await owner`delete from preferences`
  })

  it('notifies an event off by default once the recipient turned it on', async () => {
    await prefer('project.task.changed', true)
    const event = fact(
      {},
      { recipients: [{ ...ASSIGNEE, reason: 'following' }] }
    )
    expect(await handle(event)).toBe('notified')
    await owner`delete from preferences`
  })

  it('always notifies an event that cannot be turned off', async () => {
    await prefer('project.task.mentioned', false)
    const event = fact(
      { type: 'com.twake.tasks.task.commented.v1' },
      { recipients: [{ ...ASSIGNEE, reason: 'mentioned' }] }
    )
    expect(await handle(event)).toBe('notified')
    await owner`delete from preferences`
  })

  it('never notifies the actor of their own fact', async () => {
    const event = fact({}, { recipients: [{ ...ACTOR, reason: 'assigned' }] })
    expect(await handle(event)).toBe('no_notification_event')
  })

  it('never notifies the actor named by their nickname alone', async () => {
    const { twakeactor: _email, ...event } = fact(
      { twakeactornickname: 'Alice' },
      { recipients: [{ ...ACTOR, reason: 'assigned' }] }
    )
    expect(await handle(event)).toBe('no_notification_event')
    expect(await rows()).toEqual([])
  })

  it('notifies another person with the email of the actor', async () => {
    const event = fact(
      {},
      {
        recipients: [
          {
            nickname: 'alice2',
            email: ACTOR.email,
            reason: 'assigned'
          }
        ]
      }
    )
    expect(await handle(event)).toBe('notified')
  })

  it('skips and counts a recipient without nickname', async () => {
    const event = fact(
      {},
      {
        recipients: [
          { email: 'dave@example.com', reason: 'assigned' },
          { ...ASSIGNEE, reason: 'assigned' }
        ]
      }
    )
    const skipped: [string, number][] = []
    const counted = factHandler({
      db,
      catalogue,
      skipped: (app, count) => skipped.push([app, count])
    })
    expect(await counted(event)).toBe('notified')
    expect(await counted(event)).toBe('duplicate')
    expect((await rows()).map(row => row.user_nickname)).toEqual([
      ASSIGNEE.nickname
    ])
    expect(skipped).toEqual([['tasks', 1]])
  })

  it('groups the unread facts on the same object into one line', async () => {
    await handle(fact({ time: '2026-12-10T09:00:00Z' }))
    await handle(
      fact(
        { time: '2026-12-10T10:00:00Z', ...byOther },
        { origin_ref: 'second' }
      )
    )
    expect(await rows()).toMatchObject([
      {
        count: 2,
        actor_email: OTHER.email,
        origin_refs: [taskAssigned.data.origin_ref, 'second']
      }
    ])
    const [row] = await rows()
    expect(new Date(row?.last_fact_at ?? 0)).toEqual(
      new Date('2026-12-10T10:00:00Z')
    )
  })

  it('starts the group again when a fact lands on a read line', async () => {
    await handle(fact({ time: '2026-12-10T09:00:00Z' }))
    await owner`update notifications set read_at = now(), archived_at = now()`
    await handle(
      fact({ time: '2026-12-10T10:00:00Z' }, { origin_ref: 'second' })
    )
    expect(await rows()).toMatchObject([
      { count: 1, read_at: null, archived_at: null, origin_refs: ['second'] }
    ])
  })

  it('notifies nobody for an app whose source no manifest declares, without dead lettering', async () => {
    const event = fact({
      source: 'twake://chat',
      type: 'com.twake.chat.message.sent.v1'
    })
    expect(await handle(event)).toBe('unknown_app')
    expect(await rows()).toEqual([])
  })

  it('opens the app itself when the fact lacks a value of the route', async () => {
    await handle(
      fact({}, { object: { type: 'task', id: 't1', title: 'Without board' } })
    )
    expect(await rows()).toMatchObject([{ redirect: '/' }])
  })

  it('lets an older fact change nothing', async () => {
    await handle(fact({ time: '2026-12-10T10:00:00Z' }))
    await handle(fact({ time: '2026-12-10T09:00:00Z', ...byOther }))
    expect(await rows()).toMatchObject([{ count: 1, actor_email: ACTOR.email }])
  })

  it('dates a fact from the future no later than its arrival', async () => {
    await handle(fact({ time: '2099-01-01T00:00:00Z' }))
    const [row] = await rows()
    expect(new Date(row?.last_fact_at ?? 0).getTime()).toBeLessThanOrEqual(
      Date.now()
    )
    await handle(fact({ time: new Date().toISOString(), ...byOther }))
    expect(await rows()).toMatchObject([{ count: 2, actor_email: OTHER.email }])
  })

  it('keeps each origin_ref once, and the last ones only', async () => {
    for (let index = 0; index < MAX_ORIGIN_REFS + 2; index++) {
      const time = new Date(Date.UTC(2026, 11, 10, 9, index)).toISOString()
      const ref = `ref-${String(index)}`
      await handle(fact({ time }, { origin_ref: ref }))
      await handle(fact({ time }, { origin_ref: ref }))
    }
    const [row] = await rows()
    expect(row?.origin_refs).toHaveLength(MAX_ORIGIN_REFS)
    expect(row?.origin_refs.at(-1)).toBe(`ref-${String(MAX_ORIGIN_REFS + 1)}`)
    expect(new Set(row?.origin_refs).size).toBe(MAX_ORIGIN_REFS)
  })

  it('dead letters a NUL character in what it reads', async () => {
    await expect(
      handle(fact({}, { preview: 'a\u0000b' }))
    ).rejects.toBeInstanceOf(RejectedEventError)
  })

  it('fails for good on a NUL character Postgres refuses elsewhere', async () => {
    const event = fact(
      {},
      { object: { ...taskAssigned.data.object, title: 'a\u0000b' } }
    )
    const failure: unknown = await handle(event).catch(
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(Error)
    expect(isTransient(failure)).toBe(false)
  })

  it('shows no line to a session that names no person', async () => {
    await handle(fact())
    expect(await db.select().from(notifications)).toEqual([])
    expect(
      await asService(db, tx => tx.select().from(notifications))
    ).toHaveLength(1)
    expect(
      await asPerson(db, person(ASSIGNEE), tx =>
        tx.select().from(notifications)
      )
    ).toHaveLength(1)
    expect(
      await asPerson(db, person(OTHER), tx => tx.select().from(notifications))
    ).toEqual([])
  })

  it('keeps the organization of the fact, none for B2C', async () => {
    const { twakeorg: _org, ...b2c } = fact()
    await handle(b2c)
    expect(await rows()).toMatchObject([{ org_id: null }])
  })

  it('dead letters a malformed fact', async () => {
    await expect(handle({ nope: true })).rejects.toThrow(RejectedEventError)
  })

  it('forgets the facts seen before a time', async () => {
    const event = fact()
    await handle(event)
    await forgetSeenEvents(db, new Date(Date.now() + 1000))
    expect(await handle(event)).toBe('notified')
  })
})
