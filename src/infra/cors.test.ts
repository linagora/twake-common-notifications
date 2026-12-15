import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { allowedOrigin, registerCors } from './cors.ts'

const ORIGINS = ['https://space.example.com', 'https://*.drive.example.com']

function app() {
  const server = Fastify()
  registerCors(server, ORIGINS)
  // A route behind a token, as the service's are.
  server.get('/notifications', (request, reply) =>
    request.headers.authorization === undefined
      ? reply.code(401).send({ error: 'unauthorized' })
      : reply.send({ items: [] })
  )
  return server
}

describe('allowedOrigin', () => {
  it('matches an app origin, or one label of a pattern', () => {
    expect(allowedOrigin(ORIGINS, 'https://space.example.com')).toBe(true)
    expect(allowedOrigin(ORIGINS, 'https://alice.drive.example.com')).toBe(true)
  })

  it('refuses anything else', () => {
    for (const origin of [
      'http://space.example.com',
      'https://space.example.com.evil.test',
      'https://a.b.drive.example.com',
      'https://drive.example.com',
      'https://evil.test/https://space.example.com',
      'null'
    ]) {
      expect(allowedOrigin(ORIGINS, origin)).toBe(false)
    }
  })
})

describe('registerCors', () => {
  it('answers the preflight of an app without a token', async () => {
    const response = await app().inject({
      method: 'OPTIONS',
      url: '/notifications',
      headers: {
        origin: 'https://alice.drive.example.com',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization'
      }
    })
    expect(response.statusCode).toBe(204)
    expect(response.headers).toMatchObject({
      'access-control-allow-origin': 'https://alice.drive.example.com',
      'access-control-allow-headers': 'Authorization, Content-Type',
      'access-control-allow-methods': 'GET, PUT, POST',
      vary: 'Origin'
    })
    expect(response.headers['access-control-allow-credentials']).toBeUndefined()
  })

  it('lets an app read the answer of a call', async () => {
    const response = await app().inject({
      url: '/notifications',
      headers: {
        origin: 'https://space.example.com',
        authorization: 'Bearer t1'
      }
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['access-control-allow-origin']).toBe(
      'https://space.example.com'
    )
    expect(response.headers.vary).toBe('Origin')
  })

  it('gives nothing to another origin', async () => {
    const preflight = await app().inject({
      method: 'OPTIONS',
      url: '/notifications',
      headers: {
        origin: 'https://evil.test',
        'access-control-request-method': 'GET'
      }
    })
    expect(preflight.statusCode).toBe(403)
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined()
    const call = await app().inject({
      url: '/notifications',
      headers: { origin: 'https://evil.test', authorization: 'Bearer t1' }
    })
    expect(call.headers['access-control-allow-origin']).toBeUndefined()
    expect(call.headers.vary).toBe('Origin')
  })
})
