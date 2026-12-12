import { fileURLToPath } from 'node:url'
import {
  createDb,
  migrateDb,
  type Db,
  type Tx
} from '@linagora/twake-node-server/postgres'
import { sql } from 'drizzle-orm'
import type postgres from 'postgres'

export type { Db, Tx }

export const migrationsFolder = fileURLToPath(
  new URL('../../drizzle', import.meta.url)
)

/**
 * A person (ADR 077), as common settings names them: their nickname, which is
 * their key, and their email. A notification belongs to a person, whatever
 * organization published its fact.
 */
export interface Person {
  nickname: string
  email: string
}

/** The same person whatever the case. */
export function personOf(nickname: string, email: string): Person {
  return { nickname: nickname.toLowerCase(), email: email.toLowerCase() }
}

/**
 * Runs `work` in one transaction that sees the rows of one person. A session
 * that names no one sees no row.
 */
export function asPerson<T>(
  db: Db,
  person: Person,
  work: (tx: Tx) => Promise<T>
): Promise<T> {
  return db.transaction(async tx => {
    await tx.execute(
      sql`select set_config('app.user_nickname', ${person.nickname}, true)`
    )
    return work(tx)
  })
}

/**
 * Runs `work` in one transaction that sees every row, for work done on behalf
 * of no one: a fact, a read from an app, an account change, the purge.
 */
export function asService<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async tx => {
    await tx.execute(sql`select set_config('app.service', 'on', true)`)
    return work(tx)
  })
}

// The owner of a table can lift its row level security, and a superuser or a
// BYPASSRLS role always does.
export async function assertRowLevelSecurity(
  client: postgres.Sql,
  log: { warn(object: object, message: string): void }
): Promise<void> {
  const [role] = await client<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
    select rolsuper, rolbypassrls from pg_roles where rolname = current_user`
  if (!role || role.rolsuper || role.rolbypassrls) {
    throw new Error(
      'The database role bypasses row level security: connect as a role without SUPERUSER and BYPASSRLS'
    )
  }
  const owned = await client<{ tablename: string }[]>`
    select tablename from pg_tables
    where schemaname = 'public'
      and pg_has_role(current_user, tableowner, 'MEMBER')`
  if (owned.length > 0) {
    log.warn(
      { tables: owned.map(row => row.tablename) },
      'the database role owns tables, so it lifts their row level security: serve as a role without ownership and migrate through DATABASE_MIGRATION_URL'
    )
  }
}

// Granted again on every start, so the tables a migration adds are covered.
async function grantServing(client: postgres.Sql, role: string) {
  const [session] = await client<{ user: string }[]>`
    select current_user as user`
  if (session?.user === role) return
  await client`grant usage on schema public to ${client(role)}`
  await client`grant select, insert, update, delete on all tables in schema public to ${client(role)}`
  await client`grant usage on all sequences in schema public to ${client(role)}`
}

export async function migrate(
  migrationUrl: string,
  servingRole: string,
  log: { error(object: object, message: string): void }
): Promise<void> {
  const { sql: client } = createDb(migrationUrl, { log, poolMax: 2 })
  try {
    await migrateDb(client, migrationsFolder)
    await grantServing(client, servingRole)
  } finally {
    await client.end()
  }
}
