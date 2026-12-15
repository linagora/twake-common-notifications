import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm'
import { asService, type Db } from '../../infra/db.ts'
import { notifications } from '../../infra/schema.ts'
import type { Catalogue } from '../catalogue/catalogue.ts'
import type { Live } from '../live/live.ts'
import type { StoredAction } from '../notifications/routes.ts'
import { pathMatches, resolveLink } from './links.ts'

const BATCH = 20
const MAX_CODE_LENGTH = 64
const MAX_BODY_BYTES = 4096
const CODE = /^[a-z][a-z_]*$/
// What a call under way holds the line for, beyond its timeout: a replica that
// dies mid-call leaves a line another replica takes up after this.
const LEASE_GRACE_MS = 20_000

export interface AppApi {
  url: string
  token: string
}

type Row = typeof notifications.$inferSelect

type Result =
  | { state: 'done' }
  | { state: 'refused'; code: string | null }
  | { state: 'failed' }
  | { state: 'retry' }

interface StoredLink extends StoredAction {
  method?: unknown
  path?: unknown
}

// Only the start of a body is read: the app is not trusted with our memory.
async function readHead(response: Response): Promise<string> {
  const reader = response.body?.getReader() as
    ReadableStreamDefaultReader<Uint8Array> | undefined
  if (reader === undefined) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size < MAX_BODY_BYTES) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.length
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString()
}

// The app's own word on why it refused, in the `error` of a JSON body.
async function codeOf(response: Response): Promise<string | null> {
  try {
    const body: unknown = JSON.parse(await readHead(response))
    const code = (body as { error?: unknown } | null)?.error
    return typeof code === 'string' &&
      code.length <= MAX_CODE_LENGTH &&
      CODE.test(code)
      ? code
      : null
  } catch {
    return null
  }
}

/**
 * Calls the app of origin for each action a person took (ADR 077), outside any
 * transaction. A due line is leased first, so replicas never call the same
 * line together, and a line left by a crash is due again when its lease ends.
 */
export function createActionRunner(deps: {
  db: Db
  apis: Record<string, AppApi>
  catalogue: Catalogue
  live?: Live
  logger: {
    warn(object: object, message: string): void
    error(object: object, message: string): void
  }
  fetch?: typeof fetch
  // The wait after each failed attempt: one more attempt than there are waits.
  backoffMs?: number[]
  timeoutMs?: number
}) {
  const send = deps.fetch ?? fetch
  const backoffMs = deps.backoffMs ?? [1000, 5000]
  const timeoutMs = deps.timeoutMs ?? 10_000

  const lease = () =>
    asService(deps.db, async tx => {
      const due = await tx
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.actionState, 'pending'),
            lte(notifications.actionNextAt, sql`now()`)
          )
        )
        .orderBy(asc(notifications.actionNextAt))
        .limit(BATCH)
        .for('update', { skipLocked: true })
      if (due.length > 0) {
        await tx
          .update(notifications)
          .set({
            actionNextAt: sql`now() + ${String(timeoutMs + LEASE_GRACE_MS)} * interval '1 millisecond'`
          })
          .where(
            inArray(
              notifications.id,
              due.map(row => row.id)
            )
          )
      }
      return due
    })

  async function call(row: Row): Promise<Result> {
    const api = deps.apis[row.app]
    const link = (row.actions as StoredLink[]).find(
      candidate => candidate.id === row.actionId
    )
    // The manifest may have dropped or changed the route since the fact came.
    const route = deps.catalogue.actionOf(
      row.app,
      row.event,
      row.actionId ?? ''
    )
    const target =
      api === undefined ||
      link === undefined ||
      route === undefined ||
      link.method !== route.method ||
      typeof link.path !== 'string' ||
      !pathMatches(route.path, link.path)
        ? null
        : resolveLink(api.url, link.method, link.path)
    if (api === undefined || target === null) {
      deps.logger.warn(
        { notification: row.id, app: row.app, action: row.actionId },
        'an action has no usable link, route or API'
      )
      return { state: 'failed' }
    }
    try {
      const response = await send(target.url.href, {
        method: target.method,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Bearer ${api.token}`,
          'x-user-sub': row.userNickname,
          // Stable across the retries of a claim, new for the next claim.
          'idempotency-key': `${row.id}:${row.actionId ?? ''}:${row.actionClaim ?? ''}`
        }
      })
      if (response.ok) {
        await response.body?.cancel()
        return { state: 'done' }
      }
      const { status } = response
      if (status === 401 || status === 403) {
        await response.body?.cancel()
        // The app turned the service token down, whatever the person did.
        deps.logger.warn(
          { notification: row.id, app: row.app, status },
          'an app refused the service token'
        )
        return { state: 'failed' }
      }
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        return { state: 'refused', code: await codeOf(response) }
      }
      await response.body?.cancel()
      deps.logger.warn(
        { notification: row.id, app: row.app, status: response.status },
        'an action call failed'
      )
    } catch (error) {
      deps.logger.warn(
        { err: error, notification: row.id, app: row.app },
        'an action call failed'
      )
    }
    return { state: 'retry' }
  }

  // Written only while the claim still names this call, so a new fact on the
  // line, which resets it, is never overwritten.
  const settle = (row: Row, result: Result) =>
    asService(deps.db, async tx => {
      const attempts = (row.actionAttempts ?? 0) + 1
      const wait = backoffMs[attempts - 1]
      const change =
        result.state === 'retry' && wait !== undefined
          ? {
              actionAttempts: attempts,
              actionNextAt: sql`now() + ${String(wait)} * interval '1 millisecond'`
            }
          : {
              actionState: result.state === 'retry' ? 'failed' : result.state,
              actionCode: result.state === 'refused' ? result.code : null,
              actionAttempts: attempts,
              actionNextAt: null
            }
      const [written] = await tx
        .update(notifications)
        .set(change)
        .where(
          and(
            eq(notifications.id, row.id),
            eq(notifications.actionClaim, row.actionClaim ?? ''),
            eq(notifications.actionState, 'pending')
          )
        )
        .returning({ id: notifications.id })
      if (written !== undefined && 'actionState' in change) {
        deps.live?.tell(tx, {
          nickname: row.userNickname,
          email: row.userEmail,
          id: row.id,
          kind: 'updated'
        })
      }
    })

  const runOnce = async () => {
    const due = await lease()
    await Promise.all(
      due.map(async row => {
        try {
          await settle(row, await call(row))
        } catch (error) {
          // The lease ends and the line is taken up again.
          deps.logger.error(
            { err: error, notification: row.id },
            'an action result was not written'
          )
        }
      })
    )
    return due.length
  }

  let running = Promise.resolve()
  let queued = false

  // At most one run waits behind the one under way.
  const kick = () => {
    if (queued) return
    queued = true
    running = running
      .then(async () => {
        queued = false
        while ((await runOnce()) === BATCH);
      })
      .catch((error: unknown) => {
        deps.logger.error({ err: error }, 'action run failed')
      })
  }

  return {
    runOnce,
    kick,
    // Runs now, so a line left pending by a crash resumes, then each interval.
    start: (intervalMs: number) => {
      kick()
      const timer = setInterval(kick, intervalMs)
      return async () => {
        clearInterval(timer)
        await running
      }
    }
  }
}
