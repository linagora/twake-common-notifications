import type { Db } from '@linagora/twake-node-server/postgres'
import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { testCatalogue } from '../testing/catalogue.ts'
import { createLive } from '../modules/live/live.ts'
import { registerApi } from './api.ts'

const ORIGIN = 'https://space.example.com'

async function app() {
  const server = Fastify()
  await registerApi(server, {
    // Every call here stops at the token, before the database.
    db: {} as Db,
    catalogue: testCatalogue(),
    live: createLive(),
    authenticate: () => Promise.resolve(null),
    origins: [ORIGIN]
  })
  return server
}

describe('registerApi', () => {
  it('serves the routes of the OpenAPI under /api, behind the token', async () => {
    const server = await app()
    for (const [method, url] of [
      ['GET', '/api/notifications'],
      ['GET', '/api/notifications/unread-count'],
      ['GET', '/api/stream'],
      ['GET', '/api/preferences?app=project'],
      ['PUT', '/api/preferences'],
      ['POST', '/api/notifications/0193b2c1-7c1e-7000-8000-4b1f2a3c5d6e/read'],
      [
        'POST',
        '/api/notifications/0193b2c1-7c1e-7000-8000-4b1f2a3c5d6e/actions/accept'
      ]
    ] as const) {
      const response = await server.inject({ method, url })
      expect(response.statusCode, `${method} ${url}`).toBe(401)
    }
  })

  it('answers the preflight of an app', async () => {
    const server = await app()
    const response = await server.inject({
      method: 'OPTIONS',
      url: '/api/notifications',
      headers: { origin: ORIGIN, 'access-control-request-method': 'GET' }
    })
    expect(response.statusCode).toBe(204)
    expect(response.headers['access-control-allow-origin']).toBe(ORIGIN)
  })
})
