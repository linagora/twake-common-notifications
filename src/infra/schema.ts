import { sql } from 'drizzle-orm'
import {
  bigint,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp
} from 'drizzle-orm/pg-core'

const timestamptz = (name: string) =>
  timestamp(name, { withTimezone: true, mode: 'date' })

// The facts already handled, by CloudEvent source and id. Written in the
// transaction of the fact's effects, so a redelivery finds it and does nothing.
export const seenEvents = pgTable(
  'seen_events',
  {
    source: text().notNull(),
    id: text().notNull(),
    seenAt: timestamptz('seen_at')
      .notNull()
      .default(sql`now()`)
  },
  table => [
    primaryKey({ columns: [table.source, table.id] }),
    index('seen_events_seen_at').on(table.seenAt)
  ]
)

// Events for other apps, written in the transaction of the change they tell,
// then published in id order by the relay.
export const outbox = pgTable('outbox', {
  id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  event: jsonb().notNull(),
  createdAt: timestamptz('created_at')
    .notNull()
    .default(sql`now()`)
})
