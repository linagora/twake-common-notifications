import { createDb, type Db } from '@linagora/twake-node-server/postgres'
import type postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { RejectedEventError } from '../../events/errors.ts'
import { testCatalogue } from '../../testing/catalogue.ts'
import { ASSIGNEE, taskAssigned } from '../../testing/fixtures.ts'
import { freshDatabase, TEST_DATABASE_URL } from '../../testing/postgres.ts'
import { factHandler } from '../facts/facts.ts'
import { accountHandler } from './accounts.ts'

describe.skipIf(TEST_DATABASE_URL === undefined)('accounts on Postgres', () => {
  let database: Awaited<ReturnType<typeof freshDatabase>>
  let db: Db
  let client: postgres.Sql
  let owner: postgres.Sql
  const catalogue = testCatalogue()

  beforeAll(async () => {
    database = await freshDatabase(TEST_DATABASE_URL ?? '')
    ;({ db, sql: client } = createDb(database.servingUrl, {
      log: console,
      poolMax: 2
    }))
    ;({ sql: owner } = createDb(database.ownerUrl, {
      log: console,
      poolMax: 1
    }))
  })

  afterAll(async () => {
    await client.end()
    await owner.end()
    await database.drop()
  })

  beforeEach(async () => {
    await owner`delete from notifications`
    await owner`delete from disabled_members`
  })

  const accounts = () =>
    accountHandler({ db, logger: { warn: () => undefined } })

  // A fact of an organization, on an object of its own.
  const notify = (org: string | undefined) => {
    const { twakeorg: _org, ...fact } = taskAssigned
    return factHandler({ db, catalogue })({
      ...fact,
      ...(org !== undefined && { twakeorg: org }),
      id: crypto.randomUUID(),
      data: {
        ...fact.data,
        object: { ...fact.data.object, id: `task-${org ?? 'b2c'}` }
      }
    })
  }

  const orgs = async () =>
    (
      await owner<{ org_id: string | null }[]>`
          select org_id from notifications order by org_id nulls first`
    ).map(row => row.org_id)

  const member = (timestamp: string) => ({
    organizationId: 'acme123',
    username: 'Bob',
    email: ASSIGNEE.email,
    timestamp
  })

  it("deletes a deleted person's notifications, whatever their organization", async () => {
    await notify('acme123')
    await notify('other456')
    await notify(undefined)
    await owner`insert into people (nickname, name, version) values ('bob', 'Bob', 1)`
    await owner`insert into preferences (user_nickname, app, event, channel, enabled)
      values ('bob', 'project', 'project.task.assigned', 'mail', false)`
    expect(
      await accounts()('domain.user.deleted', {
        userId: 'Bob',
        internalEmail: ASSIGNEE.email
      })
    ).toBe('applied')
    expect(await orgs()).toEqual([])
    expect(await owner`select nickname from people`).toEqual([])
    expect(await owner`select user_nickname from preferences`).toEqual([])
  })

  it('skips a deleted account without userId', async () => {
    await notify('acme123')
    expect(
      await accounts()('user.deleted', { internalEmail: ASSIGNEE.email })
    ).toBe('skipped')
    expect(await orgs()).toEqual(['acme123'])
  })

  it("deletes the notifications of a deleted organization's facts only", async () => {
    await notify('acme123')
    await notify('other456')
    await accounts()('domain.organization.deleted', {
      organizationId: 'acme123'
    })
    expect(await orgs()).toEqual(['other456'])
  })

  it('notifies a disabled member of nothing until enabled again', async () => {
    await accounts()('b2b.member.disabled', member('2026-12-10T08:00:00Z'))
    expect(await notify('acme123')).toBe('recipients_disabled')
    expect(await notify('other456')).toBe('recipients_disabled')
    await accounts()('b2b.member.enabled', member('2026-12-10T09:00:00Z'))
    expect(await notify('acme123')).toBe('notified')
  })

  it('keeps a member disabled when an older enabling arrives late', async () => {
    await accounts()('b2b.member.disabled', member('2026-12-10T09:00:00Z'))
    await accounts()('b2b.member.enabled', member('2026-12-10T08:00:00Z'))
    expect(await notify('acme123')).toBe('recipients_disabled')
  })

  it('dead letters a malformed account event', async () => {
    await expect(
      accounts()('b2b.member.disabled', { organizationId: 'acme123' })
    ).rejects.toThrow(RejectedEventError)
  })
})
