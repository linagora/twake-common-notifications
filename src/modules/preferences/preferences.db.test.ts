import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import Fastify, { type FastifyInstance } from 'fastify'
import type postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { projectEvents, testCatalogue } from '../../testing/catalogue.ts'
import { ASSIGNEE, person } from '../../testing/fixtures.ts'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import type { Caller } from '../notifications/routes.ts'
import {
  changePreferences,
  preferencesOf,
  registerPreferenceRoutes
} from './preferences.ts'

const callers: Record<string, Caller> = {
  bob: person(ASSIGNEE),
  eve: { nickname: 'eve', email: 'eve@example.com' }
}

const assigned = {
  key: 'project.task.assigned',
  label: 'notifications.project.task.assigned.label',
  can_turn_off: true,
  priority: 'normal',
  channels: {
    in_app: { enabled: true, default: true },
    mail: { enabled: true, default: true }
  }
}
const changed = {
  key: 'project.task.changed',
  label: 'notifications.project.task.changed.label',
  can_turn_off: true,
  priority: 'normal',
  channels: { in_app: { enabled: false, default: false } }
}
const mentioned = {
  key: 'project.task.mentioned',
  label: 'notifications.project.task.mentioned.label',
  can_turn_off: false,
  priority: 'high',
  channels: {
    in_app: { enabled: true, default: true },
    mail: {
      enabled: true,
      default: true,
      frequencies: ['instant', 'daily'],
      frequency: 'instant'
    }
  }
}

describe.skipIf(TEST_DATABASE_URL === undefined)(
  'preference routes on Postgres',
  () => {
    let database: Awaited<ReturnType<typeof freshDatabase>>
    let db: Db
    let client: postgres.Sql
    let owner: postgres.Sql
    let app: FastifyInstance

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
      registerPreferenceRoutes(app, {
        db,
        catalogue: testCatalogue(),
        authenticate: token => Promise.resolve(callers[token] ?? null)
      })
    })

    afterAll(async () => {
      await app.close()
      await client.end()
      await owner.end()
      await database.drop()
    })

    beforeEach(async () => {
      await owner`delete from preferences`
      await owner`delete from outbox`
    })

    const get = (query: string, token = 'bob') =>
      app.inject({
        method: 'GET',
        url: `/preferences${query}`,
        headers: { authorization: `Bearer ${token}` }
      })

    const put = (body: unknown, token = 'bob') =>
      app.inject({
        method: 'PUT',
        url: '/preferences',
        headers: { authorization: `Bearer ${token}` },
        payload: body as object
      })

    const stored = () =>
      owner<
        {
          user_nickname: string
          event: string
          channel: string
          enabled: boolean
          frequency: string | null
        }[]
      >`select user_nickname, event, channel, enabled, frequency from preferences order by event, channel`

    it('refuses a call without a valid token', async () => {
      expect((await get('?app=project', 'nobody')).statusCode).toBe(401)
    })

    it('gives the events of an app with the manifest defaults', async () => {
      const response = await get('?app=project')
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({
        app: 'project',
        events: [assigned, changed, mentioned]
      })
    })

    it('answers 404 for an app no manifest declares', async () => {
      expect((await get('?app=drive')).json()).toEqual({ error: 'not_found' })
    })

    it('keeps a change from the default, and nothing for the default', async () => {
      const response = await put({
        app: 'project',
        changes: [
          { event: 'project.task.assigned', channel: 'mail', enabled: false },
          { event: 'project.task.changed', channel: 'in_app', enabled: true },
          {
            event: 'project.task.mentioned',
            channel: 'mail',
            frequency: 'daily'
          }
        ]
      })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({
        app: 'project',
        events: [
          {
            ...assigned,
            channels: {
              ...assigned.channels,
              mail: { enabled: false, default: true }
            }
          },
          {
            ...changed,
            channels: { in_app: { enabled: true, default: false } }
          },
          {
            ...mentioned,
            channels: {
              ...mentioned.channels,
              mail: { ...mentioned.channels.mail, frequency: 'daily' }
            }
          }
        ]
      })
      expect(await stored()).toEqual([
        {
          user_nickname: 'bob',
          event: 'project.task.assigned',
          channel: 'mail',
          enabled: false,
          frequency: null
        },
        {
          user_nickname: 'bob',
          event: 'project.task.changed',
          channel: 'in_app',
          enabled: true,
          frequency: null
        },
        {
          user_nickname: 'bob',
          event: 'project.task.mentioned',
          channel: 'mail',
          enabled: true,
          frequency: 'daily'
        }
      ])
      await put({
        app: 'project',
        changes: [
          { event: 'project.task.assigned', channel: 'mail', enabled: true }
        ]
      })
      expect((await stored()).map(row => row.event)).toEqual([
        'project.task.changed',
        'project.task.mentioned'
      ])
    })

    it('follows a new default frequency after the mail was turned off', async () => {
      const withFrequency = (defaultFrequency: string) =>
        testCatalogue([
          {
            ...projectEvents,
            events: [
              {
                ...projectEvents.events[0],
                channels: {
                  in_app: { default: true },
                  mail: {
                    default: true,
                    frequencies: ['instant', 'daily'],
                    default_frequency: defaultFrequency
                  }
                }
              }
            ]
          }
        ])
      const bob = person(ASSIGNEE)
      await changePreferences(db, withFrequency('instant'), bob, 'project', [
        { event: 'project.task.assigned', channel: 'mail', enabled: false }
      ])
      expect(await stored()).toMatchObject([
        { enabled: false, frequency: null }
      ])
      const after = await preferencesOf(
        db,
        withFrequency('daily'),
        bob,
        'project'
      )
      expect(after?.events[0]?.channels.mail).toMatchObject({
        enabled: false,
        frequency: 'daily'
      })
    })

    it("keeps one person's choices from another", async () => {
      await put({
        app: 'project',
        changes: [
          { event: 'project.task.assigned', channel: 'mail', enabled: false }
        ]
      })
      expect((await get('?app=project', 'eve')).json()).toEqual({
        app: 'project',
        events: [assigned, changed, mentioned]
      })
    })

    it('tells the apps the whole set of the app through the outbox', async () => {
      await put({
        app: 'project',
        changes: [
          {
            event: 'project.task.mentioned',
            channel: 'mail',
            frequency: 'daily'
          }
        ]
      })
      const events = await owner<
        { event: Record<string, unknown> }[]
      >`select event from outbox`
      expect(events.map(row => row.event)).toMatchObject([
        {
          specversion: '1.0',
          source: 'twake://notifications',
          type: 'com.twake.notifications.preferences.updated.v1',
          data: {
            user: { nickname: 'bob', email: ASSIGNEE.email },
            app: 'project',
            preferences: [
              {
                event: 'project.task.assigned',
                channel: 'in_app',
                enabled: true
              },
              {
                event: 'project.task.assigned',
                channel: 'mail',
                enabled: true
              },
              {
                event: 'project.task.changed',
                channel: 'in_app',
                enabled: false
              },
              {
                event: 'project.task.mentioned',
                channel: 'in_app',
                enabled: true
              },
              {
                event: 'project.task.mentioned',
                channel: 'mail',
                enabled: true,
                frequency: 'daily'
              }
            ]
          }
        }
      ])
    })

    it('keeps nothing when the database fails after a first write', async () => {
      await owner.unsafe(`
        create function refuse_changed() returns trigger language plpgsql as $$
        begin raise exception 'refused'; end $$;
        create trigger refuse_changed before insert on preferences for each row
          when (new.event = 'project.task.changed') execute function refuse_changed();`)
      try {
        const response = await put({
          app: 'project',
          changes: [
            { event: 'project.task.assigned', channel: 'mail', enabled: false },
            { event: 'project.task.changed', channel: 'in_app', enabled: true }
          ]
        })
        expect(response.statusCode).toBe(500)
        expect(await stored()).toEqual([])
        expect(await owner`select 1 from outbox`).toEqual([])
      } finally {
        await owner.unsafe(`
          drop trigger refuse_changed on preferences;
          drop function refuse_changed();`)
      }
    })

    it('applies two requests of one person one after the other', async () => {
      const bob = person(ASSIGNEE)
      const catalogue = testCatalogue()
      await Promise.all([
        changePreferences(db, catalogue, bob, 'project', [
          { event: 'project.task.assigned', channel: 'mail', enabled: false }
        ]),
        changePreferences(db, catalogue, bob, 'project', [
          { event: 'project.task.changed', channel: 'in_app', enabled: true }
        ])
      ])
      expect((await stored()).map(row => row.event)).toEqual([
        'project.task.assigned',
        'project.task.changed'
      ])
      const sets = await owner<
        { preferences: { event: string; enabled: boolean }[] }[]
      >`select event->'data'->'preferences' as preferences from outbox order by id`
      // The second event carries both changes: it read the first one's row.
      expect(sets.at(-1)?.preferences).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: 'project.task.assigned',
            channel: 'mail',
            enabled: false
          }),
          expect.objectContaining({
            event: 'project.task.changed',
            enabled: true
          })
        ])
      )
    })

    it.each([
      [
        'cannot_turn_off',
        { event: 'project.task.mentioned', channel: 'in_app', enabled: false }
      ],
      [
        'unknown_event',
        { event: 'project.task.deleted', channel: 'in_app', enabled: false }
      ],
      [
        'unknown_event',
        { event: 'project.task.changed', channel: 'mail', enabled: true }
      ],
      [
        'unknown_frequency',
        { event: 'project.task.assigned', channel: 'mail', frequency: 'daily' }
      ],
      [
        'unknown_frequency',
        {
          event: 'project.task.mentioned',
          channel: 'in_app',
          frequency: 'daily'
        }
      ]
    ])('refuses %s and keeps nothing of the request', async (code, change) => {
      const response = await put({
        app: 'project',
        changes: [
          { event: 'project.task.assigned', channel: 'mail', enabled: false },
          change
        ]
      })
      expect(response.statusCode).toBe(422)
      expect(response.json()).toMatchObject({ error: code })
      expect(await stored()).toEqual([])
      expect(await owner`select 1 from outbox`).toEqual([])
    })

    it('refuses an invalid request', async () => {
      for (const body of [
        { app: 'project', changes: [] },
        { app: 'project', changes: [{ event: 'x', channel: 'in_app' }] },
        {
          app: 'project',
          changes: [{ event: 'x', channel: 'sms', enabled: true }]
        }
      ]) {
        const response = await put(body)
        expect(response.statusCode).toBe(400)
        expect(response.json()).toMatchObject({ error: 'invalid_request' })
      }
    })

    it('answers 404 for a change to an unknown app', async () => {
      const response = await put({
        app: 'drive',
        changes: [
          { event: 'drive.file.shared', channel: 'in_app', enabled: false }
        ]
      })
      expect(response.statusCode).toBe(404)
    })
  }
)
