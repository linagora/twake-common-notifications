import type { Db } from '@linagora/twake-node-server/postgres'
import { lt } from 'drizzle-orm'
import { z } from 'zod'
import { RejectedEventError } from '../../events/errors.ts'
import { seenEvents } from '../../infra/schema.ts'

// Postgres refuses a NUL character in text.
const key = z
  .string()
  .min(1)
  .max(255)
  .refine(value => !value.includes('\u0000'), 'contains a NUL character')

// The envelope of a fact (ADR 067). The validator of the manifest section
// checks the data of each type in its publisher's CI; the service reads only
// what it uses.
const fact = z.looseObject({
  specversion: z.literal('1.0'),
  id: key,
  source: key,
  type: z.string().regex(/^com\.twake\.[a-z][a-z0-9-]*\.[a-z0-9_.]+$/),
  time: z.iso.datetime({ offset: true }).optional(),
  twakeorg: key.optional(),
  twakeactorid: z.uuid().optional(),
  data: z.looseObject({})
})

export type Fact = z.infer<typeof fact>

const APP_OF_TYPE = /^com\.twake\.([a-z][a-z0-9-]*)\./

// An app may only publish its own facts: the type names the app, and the
// source must be that app's. The AMQP user-id, which the broker checks against
// the user that published, is not read: @linagora/rabbitmq-client does not
// pass it on.
export function parseFact(body: unknown): Fact {
  const parsed = fact.safeParse(body)
  if (!parsed.success) {
    throw new RejectedEventError(
      `malformed fact: ${z.prettifyError(parsed.error)}`
    )
  }
  const app = APP_OF_TYPE.exec(parsed.data.type)?.[1]
  if (parsed.data.source !== `twake://${app ?? ''}`) {
    throw new RejectedEventError(
      `the source of ${parsed.data.type} is not twake://${app ?? ''}`
    )
  }
  return parsed.data
}

export type FactOutcome = 'received' | 'duplicate'

export function factHandler(deps: { db: Db }) {
  return async (body: unknown): Promise<FactOutcome> => {
    const event = parseFact(body)
    return deps.db.transaction(async tx => {
      const seen = await tx
        .insert(seenEvents)
        .values({ source: event.source, id: event.id })
        .onConflictDoNothing()
        .returning({ id: seenEvents.id })
      return seen.length === 0 ? 'duplicate' : 'received'
    })
  }
}

export async function forgetSeenEvents(db: Db, before: Date): Promise<number> {
  const forgotten = await db
    .delete(seenEvents)
    .where(lt(seenEvents.seenAt, before))
    .returning({ id: seenEvents.id })
  return forgotten.length
}
