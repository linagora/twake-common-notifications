import { stdSerializers } from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AuthUnavailableError,
  introspectingAuthenticate
} from './introspection.ts'

// Named unlike LemonLDAP's, so nothing leans on the end of the URL.
const INTROSPECTION = 'https://auth.example.com/oauth2/token-info'
const USERINFO = 'https://auth.example.com/oauth2/userinfo'
const CLIENT = 'twake-common-notifications'
const EXP = Math.floor(Date.now() / 1000) + 3600

interface Answer {
  status?: number
  body?: unknown
  // Sent as is, instead of the JSON of body.
  text?: string
}

// A LemonLDAP stand-in: what introspection and userinfo answer, per token.
function portal(answers: {
  introspect: (token: string) => Answer | Error
  userinfo?: (token: string) => Answer | Error
}) {
  const calls: { url: string; init: RequestInit; body: string }[] = []
  const userinfo =
    answers.userinfo ?? ((): Answer => ({ body: { email: 'Bob@Example.com' } }))
  const fetch = (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === 'string' ? init.body : ''
    calls.push({ url, init, body })
    const token =
      url === INTROSPECTION
        ? (new URLSearchParams(body).get('token') ?? '')
        : (new Headers(init.headers).get('authorization')?.slice(7) ?? '')
    const answer: Answer | Error =
      url === INTROSPECTION ? answers.introspect(token) : userinfo(token)
    if (answer instanceof Error) return Promise.reject(answer)
    return Promise.resolve(
      new Response(answer.text ?? JSON.stringify(answer.body ?? {}), {
        status: answer.status ?? 200,
        headers: { 'content-type': 'application/json' }
      })
    )
  }
  return { fetch, calls }
}

const active = (overrides: object = {}) => ({
  body: {
    active: true,
    sub: 'Bob',
    aud: ['twake-space', CLIENT],
    exp: EXP,
    ...overrides
  }
})

const authenticate = (
  fetch: ReturnType<typeof portal>['fetch'],
  options: {
    cacheTtlMs?: number
    cacheMax?: number
    logger?: { warn(obj: object, msg: string): void }
  } = {}
) =>
  introspectingAuthenticate({
    introspectionUrl: INTROSPECTION,
    userinfoUrl: USERINFO,
    clientId: CLIENT,
    clientSecret: 'secret',
    fetch,
    ...options
  })

describe('introspectingAuthenticate', () => {
  it('names the person of an active token for the service', async () => {
    const { fetch, calls } = portal({ introspect: () => active() })
    expect(await authenticate(fetch)('t1')).toEqual({
      nickname: 'bob',
      email: 'bob@example.com',
      expiresAt: new Date(EXP * 1000)
    })
    const [introspection] = calls
    expect(new Headers(introspection?.init.headers).get('authorization')).toBe(
      `Basic ${Buffer.from(`${CLIENT}:secret`).toString('base64')}`
    )
    expect(introspection?.body).toBe('token=t1')
  })

  it('accepts an audience given as one string', async () => {
    const { fetch } = portal({ introspect: () => active({ aud: CLIENT }) })
    expect(await authenticate(fetch)('t1')).not.toBeNull()
  })

  it('refuses an inactive token, such as an expired or revoked one', async () => {
    const { fetch } = portal({
      introspect: () => ({ body: { active: false } })
    })
    expect(await authenticate(fetch)('t1')).toBeNull()
  })

  it('refuses a token issued for others than the service', async () => {
    const { fetch } = portal({
      introspect: () => active({ aud: ['twake-space'] })
    })
    expect(await authenticate(fetch)('t1')).toBeNull()
  })

  it('refuses a token without subject', async () => {
    const { fetch } = portal({ introspect: () => active({ sub: '' }) })
    expect(await authenticate(fetch)('t1')).toBeNull()
  })

  it('refuses a token whose person has no email', async () => {
    const { fetch } = portal({
      introspect: () => active(),
      userinfo: () => ({ body: { sub: 'bob' } })
    })
    expect(await authenticate(fetch)('t1')).toBeNull()
  })

  it('says the portal is unavailable rather than refusing the token', async () => {
    for (const introspect of [
      () => ({ status: 503 }),
      () => new TypeError('fetch failed')
    ]) {
      const { fetch } = portal({ introspect })
      await expect(authenticate(fetch)('t1')).rejects.toBeInstanceOf(
        AuthUnavailableError
      )
    }
    const { fetch } = portal({
      introspect: () => active(),
      userinfo: () => ({ status: 502 })
    })
    await expect(authenticate(fetch)('t1')).rejects.toBeInstanceOf(
      AuthUnavailableError
    )
  })

  it('keeps a checked token for a while, and sees its revocation after', async () => {
    let revoked = false
    const answers = {
      introspect: () => (revoked ? { body: { active: false } } : active())
    }
    const cached = portal(answers)
    const keep = authenticate(cached.fetch)
    await keep('t1')
    revoked = true
    expect(await keep('t1')).not.toBeNull()
    expect(
      cached.calls.filter(call => call.url === INTROSPECTION)
    ).toHaveLength(1)

    revoked = false
    const fresh = portal(answers)
    const check = authenticate(fresh.fetch, { cacheTtlMs: 0 })
    await check('t1')
    revoked = true
    expect(await check('t1')).toBeNull()
  })

  it('says the portal is unavailable when it refuses the credentials of the service', async () => {
    for (const status of [401, 403]) {
      const { fetch } = portal({ introspect: () => ({ status }) })
      await expect(authenticate(fetch)('t1')).rejects.toBeInstanceOf(
        AuthUnavailableError
      )
    }
  })

  it('says the portal is unavailable when it answers without JSON', async () => {
    const introspection = portal({
      introspect: () => ({ text: '<html>maintenance</html>' })
    })
    await expect(
      authenticate(introspection.fetch)('t1')
    ).rejects.toBeInstanceOf(AuthUnavailableError)
    const userinfo = portal({
      introspect: () => active(),
      userinfo: () => ({ text: '<html>maintenance</html>' })
    })
    await expect(authenticate(userinfo.fetch)('t1')).rejects.toBeInstanceOf(
      AuthUnavailableError
    )
  })

  it('keeps the text of a body without JSON out of the error it throws', async () => {
    const { fetch } = portal({
      introspect: () => active(),
      userinfo: () => ({ text: '{"email":bob.secret@example.com}' })
    })
    const error: unknown = await authenticate(fetch)('t1').catch(
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(AuthUnavailableError)
    // As pino writes it: message, stack and causes.
    expect(JSON.stringify(stdSerializers.err(error as Error))).not.toContain(
      'bob.secret'
    )
  })

  describe('with a clock', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('checks a token again once its exp has passed, even before the ttl', async () => {
      vi.useFakeTimers()
      const exp = Math.floor(Date.now() / 1000) + 10
      const { fetch, calls } = portal({
        introspect: () => active({ exp })
      })
      const check = authenticate(fetch, { cacheTtlMs: 60_000 })
      const introspections = () =>
        calls.filter(call => call.url === INTROSPECTION).length
      await check('t1')
      vi.advanceTimersByTime(9000)
      await check('t1')
      expect(introspections()).toBe(1)
      vi.advanceTimersByTime(2000)
      await check('t1')
      expect(introspections()).toBe(2)
    })

    it('remembers a refused token for a short while, and never a 503', async () => {
      vi.useFakeTimers()
      let answer: Answer = { body: { active: false } }
      const { fetch, calls } = portal({ introspect: () => answer })
      const check = authenticate(fetch)
      const introspections = () =>
        calls.filter(call => call.url === INTROSPECTION).length
      expect(await check('t1')).toBeNull()
      expect(await check('t1')).toBeNull()
      expect(introspections()).toBe(1)
      vi.advanceTimersByTime(11_000)
      expect(await check('t1')).toBeNull()
      expect(introspections()).toBe(2)

      answer = { status: 503 }
      vi.advanceTimersByTime(11_000)
      await expect(check('t1')).rejects.toBeInstanceOf(AuthUnavailableError)
      answer = active()
      expect(await check('t1')).not.toBeNull()
    })

    it('keeps a bounded number of refused tokens', async () => {
      const { fetch, calls } = portal({
        introspect: () => ({ body: { active: false } })
      })
      const check = authenticate(fetch, { cacheMax: 2 })
      for (const token of ['t1', 't2', 't3', 't1']) await check(token)
      expect(calls.filter(call => call.url === INTROSPECTION)).toHaveLength(4)
    })
  })

  describe('the reason of a refusal', () => {
    const TOKEN = 'secret-token-0123456789'
    const refusals: [string, Parameters<typeof portal>[0]][] = [
      ['inactive', { introspect: () => ({ body: { active: false } }) }],
      ['audience', { introspect: () => active({ aud: ['twake-space'] }) }],
      ['no_sub', { introspect: () => active({ sub: '' }) }],
      [
        'no_email',
        {
          introspect: () => active(),
          userinfo: () => ({ body: { sub: 'bob' } })
        }
      ]
    ]

    it.each(refusals)(
      'is logged for %s, without the token or the email',
      async (reason, answers) => {
        const warned: [object, string][] = []
        const { fetch } = portal({
          ...answers,
          userinfo:
            answers.userinfo ??
            (() => ({ body: { email: 'bob.secret@example.com' } }))
        })
        const check = authenticate(fetch, {
          logger: { warn: (obj, msg) => warned.push([obj, msg]) }
        })
        expect(await check(TOKEN)).toBeNull()
        expect(warned).toHaveLength(1)
        expect(warned[0]?.[0]).toMatchObject({ reason })
        const logged = warned.flatMap(([obj, msg]) => [
          msg,
          ...Object.entries(obj).flat().map(String)
        ])
        for (const text of logged) {
          expect(text).not.toContain(TOKEN)
          expect(text).not.toContain('bob.secret')
        }
      }
    )
  })

  it('keeps a bounded number of tokens', async () => {
    const { fetch, calls } = portal({ introspect: () => active() })
    const check = authenticate(fetch, { cacheMax: 2 })
    for (const token of ['t1', 't2', 't3', 't1']) await check(token)
    expect(calls.filter(call => call.url === INTROSPECTION)).toHaveLength(4)
  })
})
