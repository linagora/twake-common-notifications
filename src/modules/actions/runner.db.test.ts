import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import { stdSerializers } from 'pino'
import type postgres from 'postgres'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'
import { projectEvents, testCatalogue } from '../../testing/catalogue.ts'
import { ASSIGNEE, person, taskAssigned } from '../../testing/fixtures.ts'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import type { Catalogue } from '../catalogue/catalogue.ts'
import { factHandler } from '../facts/facts.ts'
import { createLive } from '../live/live.ts'
import { createActionRunner } from './runner.ts'

const TOKEN = 'not-a-real-service-token'
const apis = { project: { url: 'https://api.example.com/v1', token: TOKEN } }
const link = { id: 'accept', method: 'POST', path: '/tasks/t1/accept' }

type Call = [string, RequestInit]

const answer = (status: number, body = '') =>
  new Response(body === '' ? null : body, { status })

describe.skipIf(TEST_DATABASE_URL === undefined)(
  'the action runner on Postgres',
  () => {
    let database: Awaited<ReturnType<typeof freshDatabase>>
    let db: Db
    let client: postgres.Sql
    let owner: postgres.Sql
    const live = createLive()
    const catalogue = testCatalogue([projectEvents])
    const logged: object[] = []
    const messages: string[] = []
    const record = (object: object, message: string) => {
      logged.push(object)
      messages.push(message)
    }
    const logger = { warn: record, error: record }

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
    })

    afterAll(async () => {
      await client.end()
      await owner.end()
      await database.drop()
    })

    beforeEach(async () => {
      await owner`delete from notifications`
      logged.length = 0
      messages.length = 0
    })

    const fact = (action: object = link) => ({
      ...taskAssigned,
      id: crypto.randomUUID(),
      data: { ...taskAssigned.data, actions: [action] }
    })

    // A line whose action was claimed, as the route leaves it.
    const pending = async (action: object = link) => {
      await factHandler({ db, catalogue })(fact(action))
      const [row] = await owner<{ id: string }[]>`
        update notifications set action_id = 'accept', action_state = 'pending',
          action_claim = gen_random_uuid(), action_attempts = 0,
          action_next_at = now() returning id`
      return row?.id ?? ''
    }

    const state = async () => {
      const [row] = await owner<
        {
          action_id: string | null
          action_state: string | null
          action_code: string | null
          action_attempts: number | null
          action_next_at: string | null
        }[]
      >`select action_id, action_state, action_code, action_attempts,
          action_next_at from notifications`
      return row
    }

    const runner = (
      stub: (url: string, init: RequestInit) => Promise<Response>,
      options: {
        backoffMs?: number[]
        timeoutMs?: number
        catalogue?: Catalogue
      } = {}
    ) => {
      const fetch = vi.fn(stub)
      const created = createActionRunner({
        db,
        apis,
        catalogue,
        live,
        logger,
        fetch: fetch as unknown as typeof globalThis.fetch,
        ...options
      })
      return { ...created, fetch }
    }

    const calls = (fetch: { mock: { calls: unknown[] } }) =>
      fetch.mock.calls as Call[]

    it('calls the app with the service token, the person and the idempotency key', async () => {
      const id = await pending()
      const { runOnce, fetch } = runner(() => Promise.resolve(answer(204)))
      expect(await runOnce()).toBe(1)
      const [url, init] = calls(fetch)[0] ?? ['', {}]
      expect(url).toBe('https://api.example.com/v1/tasks/t1/accept')
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
      expect(init.body ?? undefined).toBeUndefined()
      const [{ claim }] = await owner<
        [{ claim: string }]
      >`select action_claim as claim from notifications`
      expect(init.headers).toEqual({
        authorization: `Bearer ${TOKEN}`,
        'x-user-sub': ASSIGNEE.nickname,
        'idempotency-key': `${id}:accept:${claim}`
      })
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(await state()).toMatchObject({
        action_state: 'done',
        action_code: null,
        action_next_at: null
      })
    })

    it('keeps its idempotency key across the retries of a claim, and takes a new one with the next', async () => {
      await pending()
      const { runOnce, fetch } = runner(
        () =>
          Promise.resolve(answer(fetch.mock.calls.length === 1 ? 503 : 200)),
        { backoffMs: [0, 0] }
      )
      await runOnce()
      await runOnce()
      await owner`update notifications set action_claim = gen_random_uuid(),
        action_state = 'pending', action_attempts = 0, action_next_at = now()`
      await runOnce()
      const keys = calls(fetch).map(
        ([, init]) =>
          (init.headers as Record<string, string>)['idempotency-key']
      )
      expect(keys).toHaveLength(3)
      expect(keys[0]).toBe(keys[1])
      expect(keys[2]).not.toBe(keys[0])
    })

    it('tells the live streams the state changed', async () => {
      const id = await pending()
      const kinds: string[] = []
      const leave = live.listen(person(ASSIGNEE), message => {
        if (message.id === id) kinds.push(message.kind)
      })
      await runner(() => Promise.resolve(answer(200))).runOnce()
      leave()
      expect(kinds).toEqual(['updated'])
    })

    it('marks refused on a 4xx, with the code of the app, up to 64 characters', async () => {
      await pending()
      await runner(() =>
        Promise.resolve(
          answer(409, JSON.stringify({ error: 'already_member' }))
        )
      ).runOnce()
      expect(await state()).toMatchObject({
        action_state: 'refused',
        action_code: 'already_member'
      })
      await pending()
      await runner(() =>
        Promise.resolve(answer(422, JSON.stringify({ error: 'x'.repeat(64) })))
      ).runOnce()
      expect((await state())?.action_code).toBe('x'.repeat(64))
    })

    it.each([
      ['a body that is not JSON', 'nope'],
      ['no error string', '{"error":5}'],
      ['an empty body', ''],
      ['a code of more than 64 characters', `{"error":"${'x'.repeat(65)}"}`],
      ['a code with capitals', '{"error":"AlreadyMember"}'],
      ['a code with a space', '{"error":"already member"}'],
      ['a code with a digit', '{"error":"error_42"}'],
      ['a code that starts with an underscore', '{"error":"_hidden"}'],
      ['a code that is a sentence with markup', '{"error":"<b>no</b>"}']
    ])('marks refused without a code for %s', async (_name, body) => {
      await pending()
      const { runOnce, fetch } = runner(() =>
        Promise.resolve(answer(400, body))
      )
      await runOnce()
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(await state()).toMatchObject({
        action_state: 'refused',
        action_code: null
      })
    })

    it.each([400, 404, 409, 410, 422])(
      'marks refused on a %s, which is not retried',
      async status => {
        await pending()
        const { runOnce, fetch } = runner(() => Promise.resolve(answer(status)))
        await runOnce()
        expect(fetch).toHaveBeenCalledTimes(1)
        expect((await state())?.action_state).toBe('refused')
      }
    )

    it.each([401, 403])(
      'fails on a %s, as the service token is wrong, and logs it',
      async status => {
        await pending()
        const { runOnce, fetch } = runner(() =>
          Promise.resolve(answer(status, '{"error":"forbidden"}'))
        )
        await runOnce()
        expect(fetch).toHaveBeenCalledTimes(1)
        expect(await state()).toMatchObject({
          action_state: 'failed',
          action_code: null,
          action_next_at: null
        })
        expect(logged).toHaveLength(1)
        expect(logged[0]).toMatchObject({ status })
      }
    )

    it.each([408, 429])('retries a %s like a 5xx', async status => {
      await pending()
      const { runOnce, fetch } = runner(() => Promise.resolve(answer(status)), {
        backoffMs: [0, 0]
      })
      await runOnce()
      expect(await state()).toMatchObject({
        action_state: 'pending',
        action_attempts: 1
      })
      await runOnce()
      await runOnce()
      expect(fetch).toHaveBeenCalledTimes(3)
      expect((await state())?.action_state).toBe('failed')
    })

    // A body of 1 MiB, in chunks of 1 KiB: how much the runner pulls from it.
    const endless = (json: string) => {
      const chunks = { pulled: 0 }
      const head = new TextEncoder().encode(json)
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = new Uint8Array(1024).fill(0x20)
          if (chunks.pulled === 0) chunk.set(head.subarray(0, 1024))
          chunks.pulled += chunk.length
          if (chunks.pulled >= 1024 * 1024) controller.close()
          else controller.enqueue(chunk)
        }
      })
      return { chunks, response: new Response(body, { status: 409 }) }
    }

    it('reads only the first 4 KiB of the body of a refusal', async () => {
      await pending()
      const { chunks, response } = endless('{"error":"already_member"}')
      await runner(() => Promise.resolve(response)).runOnce()
      expect(chunks.pulled).toBeLessThanOrEqual(16 * 1024)
      expect(await state()).toMatchObject({
        action_state: 'refused',
        action_code: 'already_member'
      })
    })

    it('ignores a code that comes after the first 4 KiB', async () => {
      await pending()
      const late = `${' '.repeat(5000)}{"error":"already_member"}`
      await runner(() => Promise.resolve(answer(409, late))).runOnce()
      expect(await state()).toMatchObject({
        action_state: 'refused',
        action_code: null
      })
    })

    it('retries a 5xx, a network error and a timeout, then fails after 3 attempts', async () => {
      await pending()
      const outcomes = [
        () => Promise.resolve(answer(503)),
        () => Promise.reject(new TypeError('fetch failed')),
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new Error(String(init.signal?.reason)))
            })
          })
      ]
      const { runOnce, fetch } = runner(
        (url, init) =>
          outcomes[fetch.mock.calls.length - 1]?.(
            url,
            init
          ) as Promise<Response>,
        { backoffMs: [0, 0], timeoutMs: 50 }
      )
      await runOnce()
      expect(await state()).toMatchObject({
        action_state: 'pending',
        action_attempts: 1
      })
      await runOnce()
      expect(await state()).toMatchObject({
        action_state: 'pending',
        action_attempts: 2
      })
      await runOnce()
      expect(await state()).toMatchObject({
        action_state: 'failed',
        action_code: null,
        action_next_at: null
      })
      expect(fetch).toHaveBeenCalledTimes(3)
      expect(await runOnce()).toBe(0)
      expect(fetch).toHaveBeenCalledTimes(3)
    })

    it('waits the backoff before the next attempt', async () => {
      await pending()
      const { runOnce, fetch } = runner(() => Promise.resolve(answer(500)), {
        backoffMs: [60_000, 60_000]
      })
      await runOnce()
      expect(await runOnce()).toBe(0)
      expect(fetch).toHaveBeenCalledTimes(1)
      const row = await state()
      expect(
        new Date(row?.action_next_at ?? 0).getTime() - Date.now()
      ).toBeGreaterThan(50_000)
    })

    it('does not call twice a line another run holds', async () => {
      await pending()
      let release = () => undefined
      const { runOnce, fetch } = runner(
        () =>
          new Promise<Response>(resolve => {
            release = () => {
              resolve(answer(200))
            }
          })
      )
      const first = runOnce()
      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1)
      })
      expect(await runOnce()).toBe(0)
      release()
      await first
      expect(fetch).toHaveBeenCalledTimes(1)
      expect((await state())?.action_state).toBe('done')
    })

    it('resumes a call whose lease ran out, as after a crash', async () => {
      await pending()
      await owner`update notifications set action_next_at = now() + interval '1 hour'`
      const { runOnce, fetch } = runner(() => Promise.resolve(answer(200)))
      expect(await runOnce()).toBe(0)
      await owner`update notifications set action_next_at = now() - interval '1 second'`
      expect(await runOnce()).toBe(1)
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['a path that climbs out of the API', { ...link, path: '/a/../b' }],
      ['a path with a scheme', { ...link, path: 'https://evil.example.net/x' }],
      ['a method that reads', { ...link, method: 'GET' }],
      ['no method', { id: 'accept', path: '/tasks/t1/accept' }],
      ['no path', { id: 'accept', method: 'POST' }]
    ])('fails at once on %s, without a call', async (_name, action) => {
      await pending(action)
      const { runOnce, fetch } = runner(() => Promise.resolve(answer(200)))
      await runOnce()
      expect(fetch).not.toHaveBeenCalled()
      expect(await state()).toMatchObject({
        action_state: 'failed',
        action_next_at: null
      })
    })

    it('fails at once for an app without an API in the configuration', async () => {
      await pending()
      const fetch = vi.fn()
      await createActionRunner({
        db,
        apis: {},
        catalogue,
        logger,
        fetch
      }).runOnce()
      expect(fetch).not.toHaveBeenCalled()
      expect((await state())?.action_state).toBe('failed')
    })

    it.each([
      ['it drops the action', undefined],
      ['it changes the method', { method: 'PUT', path: '/tasks/{id}/accept' }],
      ['it changes the route', { method: 'POST', path: '/tasks/{id}/take' }],
      ['it adds a segment', { method: 'POST', path: '/tasks/{id}/x/accept' }]
    ])(
      'fails at once, without a call, when the manifest changed since: %s',
      async (_name, route) => {
        await pending()
        const [assigned, ...others] = projectEvents.events
        const changed = testCatalogue([
          {
            ...projectEvents,
            events: [
              {
                ...assigned,
                actions:
                  route === undefined
                    ? []
                    : [
                        {
                          id: 'accept',
                          label: 'notifications.actions.accept',
                          ...route
                        }
                      ]
              },
              ...others
            ]
          }
        ])
        const { runOnce, fetch } = runner(() => Promise.resolve(answer(204)), {
          catalogue: changed
        })
        await runOnce()
        expect(fetch).not.toHaveBeenCalled()
        expect((await state())?.action_state).toBe('failed')
      }
    )

    it.each(['/tasks/a/b/accept', '/tasks/../accept', '/tasks/a%2Fb/accept'])(
      'fails at once, without a call, for a stored link outside the route: %s',
      async path => {
        await pending()
        await owner`update notifications set actions = ${JSON.stringify([
          { id: 'accept', label: 'x', method: 'POST', path }
        ])}::jsonb`
        const { runOnce, fetch } = runner(() => Promise.resolve(answer(204)))
        await runOnce()
        expect(fetch).not.toHaveBeenCalled()
        expect((await state())?.action_state).toBe('failed')
      }
    )

    it('writes nothing when a new fact reset the line during the call', async () => {
      await pending()
      const { runOnce, fetch } = runner(async () => {
        await factHandler({ db, catalogue })({
          ...fact(),
          time: '2026-12-10T09:05:00Z'
        })
        return answer(200)
      })
      await runOnce()
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(await state()).toMatchObject({
        action_id: null,
        action_state: null,
        action_code: null
      })
    })

    it('writes nothing when the claim changed during a failing call', async () => {
      await pending()
      const { runOnce } = runner(
        async () => {
          await owner`update notifications set action_claim = gen_random_uuid()`
          return answer(503)
        },
        { backoffMs: [0, 0] }
      )
      await runOnce()
      expect(await state()).toMatchObject({
        action_state: 'pending',
        action_attempts: 0
      })
    })

    // What pino writes: an Error becomes its type, message and stack, and its
    // causes, where JSON.stringify of an Error gives {}.
    const written = (objects: object[], lines: string[]) =>
      [
        ...lines,
        ...objects.map(object =>
          JSON.stringify(
            Object.fromEntries(
              Object.entries(object).map(([key, value]) => [
                key,
                value instanceof Error ? stdSerializers.err(value) : value
              ])
            )
          )
        )
      ].join('\n')

    it('sees an Error as pino writes it', () => {
      const error = new Error('outer', { cause: new Error(TOKEN) })
      expect(JSON.stringify(error)).toBe('{}')
      expect(written([{ err: error }], [])).toContain(TOKEN)
    })

    it('never logs the service token, in an object, an error or a message', async () => {
      const failures = [
        () => Promise.reject(new TypeError('fetch failed')),
        () => Promise.resolve(answer(503)),
        () => Promise.resolve(answer(403, '{"error":"forbidden"}'))
      ]
      for (const failure of failures) {
        await pending()
        await runner(failure, { backoffMs: [0, 0] }).runOnce()
      }
      expect(logged).toHaveLength(3)
      expect(logged[0]).toHaveProperty('err')
      expect(written(logged, messages)).not.toContain(TOKEN)
    })

    it('runs on kick and on start', async () => {
      await pending()
      const { start, kick, fetch } = runner(() => Promise.resolve(answer(200)))
      kick()
      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1)
      })
      await pending()
      const stop = start(10_000)
      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(2)
      })
      await stop()
    })
  }
)
