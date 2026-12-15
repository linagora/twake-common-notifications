import { inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from '../../infra/db.ts'
import { people } from '../../infra/schema.ts'

const optional = <T extends z.ZodType>(schema: T) =>
  schema.nullish().catch(null)

// Postgres refuses a NUL character in text.
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine(value => !value.includes('\u0000'))

// user.settings.updated of common settings: the person is the nickname, and
// the payload the whole stored settings.
const settingsUpdated = z.looseObject({
  nickname: text(255).min(1),
  // The version column is a Postgres integer.
  version: z.int().nonnegative().max(2_147_483_647),
  payload: z.looseObject({
    display_name: optional(text(255)),
    first_name: optional(text(255)),
    last_name: optional(text(255)),
    avatar: optional(z.url({ protocol: /^https?$/ }))
  })
})

export type SettingsOutcome = 'kept' | 'stale' | 'dropped'

function nameOf(payload: z.infer<typeof settingsUpdated>['payload']) {
  const display = payload.display_name?.trim()
  if (display) return display
  const full = [payload.first_name, payload.last_name]
    .map(part => part?.trim())
    .filter(Boolean)
    .join(' ')
  return full === '' ? null : full
}

export function settingsHandler(deps: { db: Db }) {
  return async (body: unknown): Promise<SettingsOutcome> => {
    const parsed = settingsUpdated.safeParse(body)
    // A message of the platform is consumed as its owner publishes it: one we
    // cannot read is dropped, not dead lettered.
    if (!parsed.success) return 'dropped'
    const { nickname, version, payload } = parsed.data
    const row = {
      nickname: nickname.toLowerCase(),
      name: nameOf(payload),
      avatarUrl: payload.avatar ?? null,
      version
    }
    const kept = await deps.db
      .insert(people)
      .values(row)
      .onConflictDoUpdate({
        target: people.nickname,
        set: row,
        setWhere: sql`${people.version} < excluded.version`
      })
      .returning({ nickname: people.nickname })
    return kept.length > 0 ? 'kept' : 'stale'
  }
}

/** The name and avatar of the people the service knows, by nickname. */
export async function namesOf(
  db: Db,
  nicknames: string[]
): Promise<Map<string, { name?: string; avatar_url?: string }>> {
  if (nicknames.length === 0) return new Map()
  const rows = await db
    .select()
    .from(people)
    .where(inArray(people.nickname, nicknames))
  return new Map(
    rows.map(row => [
      row.nickname,
      {
        ...(row.name !== null && { name: row.name }),
        ...(row.avatarUrl !== null && { avatar_url: row.avatarUrl })
      }
    ])
  )
}
