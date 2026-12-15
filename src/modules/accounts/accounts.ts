import { and, eq, lte, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Config } from '../../config.ts'
import { RejectedEventError } from '../../events/errors.ts'
import type { Source } from '../../infra/amqp.ts'
import { asService, type Db } from '../../infra/db.ts'
import {
  disabledMembers,
  notifications,
  people,
  preferences
} from '../../infra/schema.ts'

// The keys the service binds to follow people and organizations (ADR 059).
export const ACCOUNT_KEYS = {
  auth: ['user.deleted'],
  b2b: [
    'domain.user.deleted',
    'domain.organization.deleted',
    'b2b.member.disabled',
    'b2b.member.enabled'
  ]
} as const

export type AccountOutcome = 'applied' | 'skipped'

type AccountHandle = (
  routingKey: string,
  body: unknown
) => Promise<AccountOutcome>

// One passive source per account exchange that is set; ldap-rest owns them.
export function accountSources(
  config: Pick<Config, 'AUTH_EXCHANGE' | 'B2B_EXCHANGE'>,
  handle: AccountHandle
): Source[] {
  const source = (
    exchange: string,
    routingKeys: readonly [string, ...string[]]
  ): Source => ({
    exchange,
    routingKeys,
    passive: true,
    handle: (body, properties) => handle(properties.routingKey, body)
  })
  return [
    ...(config.AUTH_EXCHANGE === undefined
      ? []
      : [source(config.AUTH_EXCHANGE, ACCOUNT_KEYS.auth)]),
    ...(config.B2B_EXCHANGE === undefined
      ? []
      : [source(config.B2B_EXCHANGE, ACCOUNT_KEYS.b2b)])
  ]
}

const text = z.string().min(1).max(255)

// Only the person is read: notifications are kept by nickname, the uid
// ldap-rest gives as userId.
const userDeleted = z.looseObject({ userId: text.optional() })

const organizationDeleted = z.looseObject({ organizationId: text })

// The b2b.member.* messages give the uid as username.
const member = z.looseObject({
  organizationId: text,
  username: text,
  timestamp: z.iso.datetime({ offset: true }).optional()
})

function parse<T>(schema: z.ZodType<T>, body: unknown, key: string): T {
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new RejectedEventError(
      `malformed ${key}: ${z.prettifyError(parsed.error)}`
    )
  }
  return parsed.data
}

export function accountHandler(deps: {
  db: Db
  logger: { warn(object: object, message: string): void }
}) {
  const { db } = deps
  return async (routingKey: string, body: unknown): Promise<AccountOutcome> => {
    switch (routingKey) {
      case 'user.deleted':
      case 'domain.user.deleted': {
        const { userId } = parse(userDeleted, body, routingKey)
        if (userId === undefined) {
          deps.logger.warn(
            { routingKey },
            'a deleted account carries no userId: nothing to delete'
          )
          return 'skipped'
        }
        const nickname = userId.toLowerCase()
        await asService(db, async tx => {
          await tx
            .delete(notifications)
            .where(eq(notifications.userNickname, nickname))
          await tx
            .delete(disabledMembers)
            .where(eq(disabledMembers.userNickname, nickname))
          await tx.delete(people).where(eq(people.nickname, nickname))
          await tx
            .delete(preferences)
            .where(eq(preferences.userNickname, nickname))
        })
        return 'applied'
      }
      case 'domain.organization.deleted': {
        const { organizationId } = parse(organizationDeleted, body, routingKey)
        await asService(db, async tx => {
          await tx
            .delete(notifications)
            .where(eq(notifications.orgId, organizationId))
          await tx
            .delete(disabledMembers)
            .where(eq(disabledMembers.orgId, organizationId))
        })
        return 'applied'
      }
      case 'b2b.member.disabled': {
        const event = parse(member, body, routingKey)
        const at =
          event.timestamp === undefined ? new Date() : new Date(event.timestamp)
        await db
          .insert(disabledMembers)
          .values({
            orgId: event.organizationId,
            userNickname: event.username.toLowerCase(),
            disabledAt: at
          })
          .onConflictDoUpdate({
            target: [disabledMembers.orgId, disabledMembers.userNickname],
            set: {
              disabledAt: sql`greatest(${disabledMembers.disabledAt}, excluded.disabled_at)`
            }
          })
        return 'applied'
      }
      case 'b2b.member.enabled': {
        const event = parse(member, body, routingKey)
        const at =
          event.timestamp === undefined ? new Date() : new Date(event.timestamp)
        // An older enabling, handled late, leaves a newer disabling alone.
        await db
          .delete(disabledMembers)
          .where(
            and(
              eq(disabledMembers.orgId, event.organizationId),
              eq(disabledMembers.userNickname, event.username.toLowerCase()),
              lte(disabledMembers.disabledAt, at)
            )
          )
        return 'applied'
      }
      default:
        return 'skipped'
    }
  }
}
