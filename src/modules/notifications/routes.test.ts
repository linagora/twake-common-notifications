import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { AuthUnavailableError } from '../auth/introspection.ts'
import { callerFrom, type Authenticate } from './routes.ts'

function app(authenticate: Authenticate) {
  const server = Fastify()
  const callerOf = callerFrom(authenticate)
  server.get('/me', async (request, reply) => {
    const caller = await callerOf(request, reply)
    if (caller === null) return reply
    return reply.send(caller)
  })
  return server
}

const call = (server: ReturnType<typeof app>, authorization?: string) =>
  server.inject({
    url: '/me',
    headers: authorization === undefined ? {} : { authorization }
  })

describe('callerFrom', () => {
  it('gives the caller of a valid token', async () => {
    const server = app(() =>
      Promise.resolve({ nickname: 'bob', email: 'bob@example.com' })
    )
    expect((await call(server, 'Bearer t1')).json()).toEqual({
      nickname: 'bob',
      email: 'bob@example.com'
    })
  })

  it('answers 401 without a token or with a refused one', async () => {
    const server = app(() => Promise.resolve(null))
    for (const authorization of [undefined, 'Basic x', 'Bearer t1']) {
      const response = await call(server, authorization)
      expect(response.statusCode).toBe(401)
      expect(response.headers['www-authenticate']).toBe('Bearer')
    }
  })

  it('answers 503 while the portal does not answer, so the token is kept', async () => {
    const server = app(() => Promise.reject(new AuthUnavailableError('down')))
    const response = await call(server, 'Bearer t1')
    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ error: 'unavailable' })
  })
})
