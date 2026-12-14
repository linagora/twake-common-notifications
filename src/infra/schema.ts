import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn
} from 'drizzle-orm/pg-core'

const timestamptz = (name: string) =>
  timestamp(name, { withTimezone: true, mode: 'date' })

const currentNickname = sql`current_setting('app.user_nickname', true)`

// A request sees its caller's rows only, and a session that names no one sees
// none. Work on behalf of no one, such as handling a fact, says so.
const ownRows = (nickname: AnyPgColumn) => {
  const own = sql`${nickname} = ${currentNickname} or current_setting('app.service', true) = 'on'`
  return pgPolicy('own', { using: own, withCheck: own })
}

// One row per recipient, app, notification event and object: a new fact
// updates it rather than adding a line to the panel.
export const notifications = pgTable.withRLS(
  'notifications',
  {
    id: uuid()
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    // The organization of the fact, for its deletion. Not who sees the line.
    orgId: text('org_id'),
    userNickname: text('user_nickname').notNull(),
    userEmail: text('user_email').notNull(),
    app: text().notNull(),
    // The CloudEvent source of its facts, such as twake://tasks for the
    // project app: the read events of the app come from it.
    source: text().notNull(),
    event: text().notNull(),
    objectType: text('object_type').notNull(),
    objectId: text('object_id').notNull(),
    object: jsonb().notNull(),
    priority: text().notNull(),
    title: text().notNull(),
    redirect: text().notNull(),
    actorNickname: text('actor_nickname'),
    actorEmail: text('actor_email'),
    count: integer().notNull().default(1),
    preview: text(),
    originRefs: text('origin_refs')
      .array()
      .notNull()
      .default(sql`'{}'`),
    actions: jsonb()
      .notNull()
      .default(sql`'[]'`),
    // The action the person took, and where its call to the app stands. All
    // null until one is taken, and again when a new fact reaches the line.
    actionId: text('action_id'),
    actionState: text('action_state'),
    actionCode: text('action_code'),
    // Names the claim of the action: a call that ends later writes only while
    // it still matches.
    actionClaim: uuid('action_claim'),
    actionAttempts: integer('action_attempts'),
    // When the call is next due while pending; a call under way holds it
    // ahead, so a crash lets another replica resume it.
    actionNextAt: timestamptz('action_next_at'),
    lastFactAt: timestamptz('last_fact_at').notNull(),
    readAt: timestamptz('read_at'),
    archivedAt: timestamptz('archived_at'),
    createdAt: timestamptz('created_at')
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamptz('updated_at')
      .notNull()
      .default(sql`now()`)
  },
  table => [
    uniqueIndex('notifications_group').on(
      table.userNickname,
      table.app,
      table.event,
      table.objectType,
      table.objectId
    ),
    index('notifications_list').on(
      table.userNickname,
      table.lastFactAt,
      table.id
    ),
    index('notifications_unread')
      .on(table.userNickname)
      .where(sql`${table.readAt} is null and ${table.archivedAt} is null`),
    // What the purge looks for.
    index('notifications_archived')
      .on(table.archivedAt)
      .where(sql`${table.archivedAt} is not null`),
    index('notifications_untouched')
      .on(table.updatedAt)
      .where(sql`${table.archivedAt} is null`),
    // What the action poller looks for.
    index('notifications_action_due')
      .on(table.actionNextAt)
      .where(sql`${table.actionState} = 'pending'`),
    ownRows(table.userNickname)
  ]
)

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

// While a member is disabled, no notification is made for them. Read and
// written by the service only, never on behalf of a person.
export const disabledMembers = pgTable(
  'disabled_members',
  {
    orgId: text('org_id').notNull(),
    userNickname: text('user_nickname').notNull(),
    disabledAt: timestamptz('disabled_at').notNull()
  },
  table => [
    primaryKey({
      columns: [table.orgId, table.userNickname]
    }),
    index('disabled_members_person').on(table.userNickname)
  ]
)

// A person's choice for an event and channel of an app, kept only while it
// differs from the manifest's default.
export const preferences = pgTable.withRLS(
  'preferences',
  {
    userNickname: text('user_nickname').notNull(),
    app: text().notNull(),
    event: text().notNull(),
    channel: text().notNull(),
    enabled: boolean().notNull(),
    frequency: text(),
    updatedAt: timestamptz('updated_at')
      .notNull()
      .default(sql`now()`)
  },
  table => [
    primaryKey({
      columns: [table.userNickname, table.app, table.event, table.channel]
    }),
    ownRows(table.userNickname)
  ]
)

// The names and avatars of user.settings.updated, by nickname, to show the
// actor of a notification. Read for anyone, so no row level security.
export const people = pgTable('people', {
  nickname: text().primaryKey(),
  name: text(),
  avatarUrl: text('avatar_url'),
  version: integer().notNull()
})
