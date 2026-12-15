import { DeadLetterError } from '@linagora/rabbitmq-client'
import type { RabbitMQMessageProperties } from '@linagora/rabbitmq-client'
import { describe, expect, it } from 'vitest'
import { RejectedEventError } from '../events/errors.ts'
import { consumerStats, deliveryHandler } from './amqp.ts'

const properties = {
  exchange: 'activity',
  routingKey: 'com.twake.tasks.task.assigned.v1',
  headers: {}
} as unknown as RabbitMQMessageProperties
const logger = { info: () => undefined, warn: () => undefined }

function failingWith(error: Error) {
  const stats = consumerStats()
  const handle = deliveryHandler(() => Promise.reject(error), stats, logger)
  return { stats, run: () => handle({}, properties) }
}

describe('deliveryHandler', () => {
  it('dead letters a rejected event', async () => {
    const { stats, run } = failingWith(new RejectedEventError('malformed'))
    await expect(run()).rejects.toBeInstanceOf(DeadLetterError)
    expect(stats.outcomes.get('dead_lettered')).toBe(1)
  })

  it('dead letters an error that would fail again the same way', async () => {
    const invalid = Object.assign(new Error('invalid byte sequence'), {
      name: 'PostgresError',
      code: '22021'
    })
    const { stats, run } = failingWith(invalid)
    await expect(run()).rejects.toBeInstanceOf(DeadLetterError)
    expect(stats.outcomes.get('dead_lettered')).toBe(1)
  })

  it('retries a lost connection', async () => {
    const lost = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED'
    })
    const { stats, run } = failingWith(lost)
    await expect(run()).rejects.toBe(lost)
    expect(stats.outcomes.get('failed')).toBe(1)
  })

  it('retries a serialization failure', async () => {
    const conflict = Object.assign(new Error('could not serialize'), {
      name: 'PostgresError',
      code: '40001'
    })
    const { run } = failingWith(conflict)
    await expect(run()).rejects.toBe(conflict)
  })
})
