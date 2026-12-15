import { createHash } from 'node:crypto'
import { z } from 'zod'
import { personOf } from '../../infra/db.ts'
import type { Authenticate, Caller } from '../notifications/routes.ts'

/** The portal did not answer: the token is neither good nor bad yet. */
export class AuthUnavailableError extends Error {
  override name = 'AuthUnavailableError'
}

const introspected = z.looseObject({
  active: z.boolean(),
  sub: z.string().optional(),
  aud: z.union([z.string(), z.array(z.string())]).optional(),
  exp: z.number().optional()
})

const userinfo = z.looseObject({ email: z.email().max(255) })

const TIMEOUT_MS = 5000

type Fetch = (url: string, init: RequestInit) => Promise<Response>

const REFUSAL_TTL_MS = 10_000

async function call(
  fetch: Fetch,
  url: string,
  init: RequestInit,
  introspection = false
): Promise<Response> {
  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error'
    })
  } catch (error) {
    throw new AuthUnavailableError(`${url} did not answer`, { cause: error })
  }
  // A 5xx, or a refusal of the service's own credentials (invalid_client),
  // says nothing of the token.
  if (response.status >= 500 || (introspection && !response.ok)) {
    throw new AuthUnavailableError(`${url} answered ${String(response.status)}`)
  }
  return response
}

async function json(response: Response, url: string): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    // No cause: the parser's message quotes the start of the body.
    throw new AuthUnavailableError(`${url} did not answer with JSON`)
  }
}

function remember<T>(
  cache: Map<string, T>,
  max: number,
  key: string,
  value: T
) {
  if (cache.size >= max) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

/**
 * Checks a bar's token at LemonLDAP (ADR 077): introspection, with the
 * service's own client, says it is active and meant for the service, and its
 * `sub` is the person's nickname; userinfo, with the token, gives their
 * email. A checked token is kept a short while, so a revocation shows after
 * at most `cacheTtlMs`.
 */
export function introspectingAuthenticate(options: {
  introspectionUrl: string
  userinfoUrl: string
  clientId: string
  clientSecret: string
  cacheTtlMs?: number
  cacheMax?: number
  fetch?: Fetch
  // Told why a token is refused, never the token or the email.
  logger?: { warn(obj: object, msg: string): void }
}): Authenticate {
  const fetch = options.fetch ?? globalThis.fetch
  const ttl = options.cacheTtlMs ?? 60_000
  const max = options.cacheMax ?? 10_000
  const refusalTtl = Math.min(ttl, REFUSAL_TTL_MS)
  const basic = `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString('base64')}`
  const cache = new Map<string, { caller: Caller; until: number }>()
  // A client that retries a refused token should not reach LemonLDAP each time.
  const refused = new Map<string, { until: number }>()

  return async token => {
    const key = createHash('sha256').update(token).digest('hex')
    const kept = cache.get(key)
    if (kept !== undefined && kept.until > Date.now()) return kept.caller
    cache.delete(key)
    const turnedDown = refused.get(key)
    if (turnedDown !== undefined && turnedDown.until > Date.now()) return null
    refused.delete(key)

    const refuse = (reason: string) => {
      options.logger?.warn({ reason }, 'a token was refused')
      remember(refused, max, key, { until: Date.now() + refusalTtl })
      return null
    }

    const introspection = await call(
      fetch,
      options.introspectionUrl,
      {
        method: 'POST',
        headers: {
          authorization: basic,
          'content-type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({ token }).toString()
      },
      true
    )
    const claims = introspected.safeParse(
      await json(introspection, options.introspectionUrl)
    )
    if (!claims.success) return refuse('malformed')
    if (!claims.data.active) return refuse('inactive')
    const { sub, aud, exp } = claims.data
    const audiences = typeof aud === 'string' ? [aud] : (aud ?? [])
    if (!audiences.includes(options.clientId)) return refuse('audience')
    if (sub === undefined || sub === '') return refuse('no_sub')

    const info = await call(fetch, options.userinfoUrl, {
      headers: { authorization: `Bearer ${token}` }
    })
    if (!info.ok) return refuse('userinfo_refused')
    const person = userinfo.safeParse(await json(info, options.userinfoUrl))
    if (!person.success) return refuse('no_email')

    const expiresAt = exp === undefined ? undefined : new Date(exp * 1000)
    const caller: Caller = {
      ...personOf(sub, person.data.email),
      ...(expiresAt !== undefined && { expiresAt })
    }
    const until = Math.min(
      Date.now() + ttl,
      expiresAt?.getTime() ?? Number.POSITIVE_INFINITY
    )
    if (until > Date.now()) remember(cache, max, key, { caller, until })
    return caller
  }
}
