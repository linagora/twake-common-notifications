import type { FastifyInstance } from 'fastify'

// One label of a host, as `*` stands for in a pattern.
const LABEL = '[a-z0-9]([a-z0-9-]*[a-z0-9])?'

function matcher(pattern: string): (origin: string) => boolean {
  if (!pattern.includes('*')) return origin => origin === pattern
  const escaped = pattern
    .split('*')
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join(LABEL)
  const regex = new RegExp(`^${escaped}$`)
  return origin => regex.test(origin)
}

/** Whether an origin is an app's: equal to one entry, or one label of a `*` pattern. */
export function allowedOrigin(patterns: string[], origin: string): boolean {
  return patterns.some(pattern => matcher(pattern)(origin))
}

/**
 * Lets the apps' pages call the service. The token goes in `Authorization`,
 * never in a cookie, so no credentials are allowed.
 */
export function registerCors(app: FastifyInstance, patterns: string[]): void {
  const matchers = patterns.map(matcher)
  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin
    if (origin === undefined) return
    void reply.header('vary', 'Origin')
    const allowed = matchers.some(match => match(origin))
    if (allowed) void reply.header('access-control-allow-origin', origin)
    if (
      request.method === 'OPTIONS' &&
      request.headers['access-control-request-method'] !== undefined
    ) {
      if (!allowed) return reply.code(403).send()
      return reply
        .code(204)
        .header('access-control-allow-methods', 'GET, PUT, POST')
        .header('access-control-allow-headers', 'Authorization, Content-Type')
        .header('access-control-max-age', '600')
        .send()
    }
  })
}
