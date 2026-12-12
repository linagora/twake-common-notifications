import { describe, expect, it } from 'vitest'
import { loadConfig } from './config.ts'

const base = {
  AMQP_URL: 'amqp://guest:guest@localhost:5672',
  DATABASE_URL: 'postgres://serving:serving@localhost:5432/twake_notifications'
}

describe('loadConfig', () => {
  it('defaults to the topology of ADR 077', () => {
    const config = loadConfig(base)
    expect(config.AMQP_EXCHANGE).toBe('activity')
    expect(config.NOTIFICATIONS_EXCHANGE).toBe('notifications')
    expect(config.AMQP_QUEUE).toBe('twake-common-notifications')
    expect(config.AMQP_DEAD_LETTER_EXCHANGE).toBe(
      'twake-common-notifications.dlx'
    )
    expect(config.DATABASE_MIGRATION_URL).toBe(base.DATABASE_URL)
    expect(config.OUTBOX_POLL_MS).toBe(500)
  })

  it('lists every invalid key', () => {
    expect(() => loadConfig({ AMQP_URL: 'http://localhost' })).toThrow(
      /AMQP_URL[\s\S]*DATABASE_URL/
    )
  })

  it('reads a blank optional value as unset', () => {
    const config = loadConfig({ ...base, AMQP_DEAD_LETTER_EXCHANGE: '' })
    expect(config.AMQP_DEAD_LETTER_EXCHANGE).toBe(
      'twake-common-notifications.dlx'
    )
  })

  it('refuses a blank count', () => {
    expect(() => loadConfig({ ...base, AMQP_PREFETCH: '' })).toThrow(
      /AMQP_PREFETCH/
    )
  })

  it('refuses the same exchange for facts and notifications', () => {
    expect(() =>
      loadConfig({ ...base, NOTIFICATIONS_EXCHANGE: 'activity' })
    ).toThrow(/must differ from AMQP_EXCHANGE/)
  })
})
