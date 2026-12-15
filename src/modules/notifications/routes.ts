import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  and,
  count,
  desc,
  eq,
  isNotNull,
  isNull,
  lt,
  or,
  sql
} from 'drizzle-orm'
import { z } from 'zod'
import { enqueue, type OutgoingEvent } from '../../events/outbox.ts'
import { asPerson, type Db, type Person } from '../../infra/db.ts'
import { notifications } from '../../infra/schema.ts'
import { AuthUnavailableError } from '../auth/introspection.ts'
import type { Live } from '../live/live.ts'
import { namesOf } from '../people/people.ts'

/** The person of the token: its sub, their nickname, and its email (ADR 077). */
export interface Caller extends Person {
  // When the token expires: a stream closes then.
  expiresAt?: Date
}

// Row level security already keeps the caller to their rows; the filter
// makes the plan use the person's index.
export const mine = (caller: Caller) =>
  eq(notifications.userNickname, caller.nickname)

const HEARTBEAT_MS = 25_000
const RECHECK_MS = 60_000
const MAX_STREAMS = 5

export type Authenticate = (accessToken: string) => Promise<Caller | null>

const BEARER = /^Bearer\s+(\S+)$/i

const tokenOf = (request: FastifyRequest) =>
  BEARER.exec(request.headers.authorization ?? '')?.[1]

/** The caller of a request, or null once it answered 401. */
export function callerFrom(authenticate: Authenticate) {
  return async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<Caller | null> => {
    const token = tokenOf(request)
    let caller: Caller | null
    try {
      caller = token === undefined ? null : await authenticate(token)
    } catch (error) {
      // A 401 would make the client drop a token that may be good.
      if (!(error instanceof AuthUnavailableError)) throw error
      request.log.warn({ err: error }, 'the token could not be checked')
      await reply.code(503).send({ error: 'unavailable' })
      return null
    }
    if (caller === null) {
      await reply
        .code(401)
        .header('www-authenticate', 'Bearer')
        .send({ error: 'unauthorized' })
    }
    return caller
  }
}

const flag = z.enum(['true', 'false']).transform(value => value === 'true')

// The last line of a page: its time and id, so lines of the same time keep
// their order.
const cursor = z.string().transform((value, ctx) => {
  const [time, id] = Buffer.from(value, 'base64url').toString().split('|')
  const at = new Date(time ?? '')
  if (Number.isNaN(at.getTime()) || !z.uuid().safeParse(id).success) {
    ctx.addIssue({ code: 'custom', message: 'must be a next_cursor' })
    return z.NEVER
  }
  return { at, id: id as string }
})

const listQuery = z.strictObject({
  app: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/)
    .optional(),
  read: flag.optional(),
  priority: z.literal('high').optional(),
  archived: flag.default(false),
  cursor: cursor.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30)
})

const idParams = z.object({ id: z.uuid() })

export type Row = typeof notifications.$inferSelect

export interface StoredAction {
  id: string
  label?: string
}

type Names = Awaited<ReturnType<typeof namesOf>>

export function serialize(row: Row, names: Names) {
  return {
    id: row.id,
    app: row.app,
    event: row.event,
    priority: row.priority,
    title: row.title,
    ...(row.actorNickname !== null &&
      row.actorEmail !== null && {
        actor: {
          nickname: row.actorNickname,
          email: row.actorEmail,
          ...names.get(row.actorNickname)
        }
      }),
    object: row.object,
    count: row.count,
    ...(row.preview !== null && { preview: row.preview }),
    redirect: row.redirect,
    actions: (row.actions as StoredAction[]).map(({ id, label }) => ({
      id,
      label
    })),
    ...(row.actionId !== null &&
      row.actionState !== null && {
        action: {
          id: row.actionId,
          state: row.actionState,
          ...(row.actionCode !== null && { code: row.actionCode })
        }
      }),
    read_at: row.readAt?.toISOString() ?? null,
    archived_at: row.archivedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.lastFactAt.toISOString()
  }
}

// One event per fact grouped in the line, so the app marks each of its own
// notifications read; one without origin_ref when the app keeps no list.
export function readEvents(row: Row, readAt: Date): OutgoingEvent[] {
  const refs = row.originRefs.length > 0 ? row.originRefs : [undefined]
  return refs.map(originRef => ({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: 'twake://notifications',
    type: 'com.twake.notifications.notification.read.v1',
    time: readAt.toISOString(),
    ...(row.orgId !== null && { twakeorg: row.orgId }),
    data: {
      user: { nickname: row.userNickname, email: row.userEmail },
      app: row.app,
      ...(originRef !== undefined && { origin_ref: originRef }),
      object: { type: row.objectType, id: row.objectId },
      read_at: readAt.toISOString()
    }
  }))
}

export const actorsOf = (rows: Row[]) =>
  rows.flatMap(row => (row.actorNickname === null ? [] : [row.actorNickname]))

function nextCursor(row: Row) {
  return Buffer.from(`${row.lastFactAt.toISOString()}|${row.id}`).toString(
    'base64url'
  )
}

function badRequest(reply: FastifyReply, error: z.ZodError) {
  return reply
    .code(400)
    .send({ error: 'invalid_request', message: z.prettifyError(error) })
}

export function registerNotificationRoutes(
  app: FastifyInstance,
  deps: {
    db: Db
    authenticate: Authenticate
    live?: Live
    // Open streams a person may hold on this replica.
    maxStreams?: number
    heartbeatMs?: number
    // How often a stream checks its token again, on a heartbeat.
    recheckMs?: number
  }
): void {
  const callerOf = callerFrom(deps.authenticate)

  app.get('/notifications', async (request, reply) => {
    const caller = await callerOf(request, reply)
    if (caller === null) return reply
    const query = listQuery.safeParse(request.query)
    if (!query.success) return badRequest(reply, query.error)
    const { app: appSlug, read, priority, archived, limit } = query.data
    const after = query.data.cursor
    const rows = await asPerson(deps.db, caller, tx =>
      tx
        .select()
        .from(notifications)
        .where(
          and(
            mine(caller),
            archived
              ? isNotNull(notifications.archivedAt)
              : isNull(notifications.archivedAt),
            appSlug === undefined ? undefined : eq(notifications.app, appSlug),
            read === undefined
              ? undefined
              : read
                ? isNotNull(notifications.readAt)
                : isNull(notifications.readAt),
            priority === undefined
              ? undefined
              : eq(notifications.priority, priority),
            after === undefined
              ? undefined
              : or(
                  lt(notifications.lastFactAt, after.at),
                  and(
                    eq(notifications.lastFactAt, after.at),
                    lt(notifications.id, after.id)
                  )
                )
          )
        )
        .orderBy(desc(notifications.lastFactAt), desc(notifications.id))
        .limit(limit + 1)
    )
    const page = rows.slice(0, limit)
    const names = await namesOf(deps.db, actorsOf(page))
    const last = page.at(-1)
    return reply.send({
      items: page.map(row => serialize(row, names)),
      ...(rows.length > limit &&
        last !== undefined && { next_cursor: nextCursor(last) })
    })
  })

  const unreadCount = async (caller: Caller) => {
    const [row] = await asPerson(deps.db, caller, tx =>
      tx
        .select({ count: count() })
        .from(notifications)
        .where(
          and(
            mine(caller),
            isNull(notifications.readAt),
            isNull(notifications.archivedAt)
          )
        )
    )
    return row?.count ?? 0
  }

  app.get('/notifications/unread-count', async (request, reply) => {
    const caller = await callerOf(request, reply)
    if (caller === null) return reply
    return reply.send({ count: await unreadCount(caller) })
  })

  const maxStreams = deps.maxStreams ?? MAX_STREAMS
  const heartbeatMs = deps.heartbeatMs ?? HEARTBEAT_MS
  const recheckMs = deps.recheckMs ?? RECHECK_MS
  const openBy = new Map<string, number>()

  // Live events tell what changed: the line as the list shows it, then the
  // count of the bell. A client refetches what it shows when it reconnects.
  app.get('/stream', async (request, reply) => {
    const caller = await callerOf(request, reply)
    if (caller === null) return reply
    const key = caller.nickname
    const open = openBy.get(key) ?? 0
    if (open >= maxStreams) {
      return reply.code(429).send({ error: 'too_many_requests' })
    }
    openBy.set(key, open + 1)
    reply.hijack()
    const raw = reply.raw
    // The headers hooks set, such as CORS, would be lost with the hijack.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) raw.setHeader(name, value)
    }
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
      connection: 'keep-alive'
    })
    const send = (event: string, data: unknown) => {
      raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    // One write at a time, in the order the changes arrived.
    let writing = Promise.resolve()
    const queue = (work: () => Promise<void>) => {
      writing = writing.then(work).catch((error: unknown) => {
        request.log.warn({ err: error }, 'a live event was not sent')
      })
    }
    queue(async () => {
      send('unread_count', { count: await unreadCount(caller) })
    })
    const leave = deps.live?.listen(caller, message => {
      queue(async () => {
        const [row] = await asPerson(deps.db, caller, tx =>
          tx
            .select()
            .from(notifications)
            .where(and(eq(notifications.id, message.id), mine(caller)))
        )
        if (row === undefined) return
        const names = await namesOf(deps.db, actorsOf([row]))
        send(`notification.${message.kind}`, serialize(row, names))
        send('unread_count', { count: await unreadCount(caller) })
      })
    })
    // A revoked token ends the stream at the next check; an unreachable
    // portal leaves it open, as it does a request.
    const token = tokenOf(request)
    let checkedAt = Date.now()
    const heartbeat = setInterval(() => {
      raw.write(': heartbeat\n\n')
      if (token === undefined || Date.now() - checkedAt < recheckMs) return
      checkedAt = Date.now()
      deps.authenticate(token).then(
        still => {
          if (still === null) raw.end()
        },
        (error: unknown) => {
          if (!(error instanceof AuthUnavailableError)) raw.end()
          request.log.warn({ err: error }, 'the token could not be checked')
        }
      )
    }, heartbeatMs)
    const expiry =
      caller.expiresAt === undefined
        ? undefined
        : setTimeout(
            () => raw.end(),
            Math.max(0, caller.expiresAt.getTime() - Date.now())
          )
    raw.once('close', () => {
      clearInterval(heartbeat)
      clearTimeout(expiry)
      leave?.()
      const left = (openBy.get(key) ?? 1) - 1
      if (left > 0) openBy.set(key, left)
      else openBy.delete(key)
    })
    return reply
  })

  for (const state of ['read', 'unread', 'archive'] as const) {
    app.post(`/notifications/:id/${state}`, async (request, reply) => {
      const caller = await callerOf(request, reply)
      if (caller === null) return reply
      const params = idParams.safeParse(request.params)
      if (!params.success) return reply.code(404).send({ error: 'not_found' })
      const now = new Date()
      const change =
        state === 'read'
          ? { readAt: now }
          : state === 'archive'
            ? // Archived again, a line keeps its first time, and its purge.
              { archivedAt: sql`coalesce(${notifications.archivedAt}, now())` }
            : { readAt: null }
      const updated = await asPerson(deps.db, caller, async tx => {
        const rows = await tx
          .update(notifications)
          .set(change)
          .where(
            and(
              eq(notifications.id, params.data.id),
              mine(caller),
              // Read only moves forward: a second read keeps the first time.
              state === 'read' ? isNull(notifications.readAt) : undefined
            )
          )
          .returning()
        for (const row of rows) {
          deps.live?.tell(tx, { ...caller, id: row.id, kind: 'updated' })
        }
        // Only a read that changed something is told to the app of origin.
        for (const row of state === 'read' ? rows : []) {
          for (const event of readEvents(row, now)) await enqueue(tx, event)
        }
        return rows
      })
      if (updated.length === 0 && state !== 'read') {
        return reply.code(404).send({ error: 'not_found' })
      }
      if (updated.length === 0) {
        const [exists] = await asPerson(deps.db, caller, tx =>
          tx
            .select({ id: notifications.id })
            .from(notifications)
            .where(and(eq(notifications.id, params.data.id), mine(caller)))
        )
        if (exists === undefined) {
          return reply.code(404).send({ error: 'not_found' })
        }
      }
      return reply.code(204).send()
    })
  }
}
