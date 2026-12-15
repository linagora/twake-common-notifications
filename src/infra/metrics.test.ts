import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { consumerStats } from './amqp.ts'
import { registerMetrics } from './metrics.ts'

describe('registerMetrics', () => {
  it('reports facts by outcome and the outbox backlog', async () => {
    const consumer = consumerStats()
    consumer.ended(consumer.started(), 'received')
    consumer.ended(consumer.started(), 'duplicate')
    consumer.ended(consumer.started(), 'received')
    const app = Fastify()
    registerMetrics(app, { consumer, outboxPending: () => Promise.resolve(3) })
    const response = await app.inject('/metrics')
    expect(response.headers['content-type']).toMatch(/^text\/plain/)
    expect(response.body).toContain(
      'twake_notifications_events_total{outcome="received"} 2'
    )
    expect(response.body).toContain(
      'twake_notifications_events_total{outcome="duplicate"} 1'
    )
    expect(response.body).toContain('twake_notifications_outbox_pending 3')
  })

  it('leaves the backlog out when the database does not answer', async () => {
    const app = Fastify()
    registerMetrics(app, {
      consumer: consumerStats(),
      outboxPending: () => Promise.reject(new Error('down'))
    })
    const response = await app.inject('/metrics')
    expect(response.statusCode).toBe(200)
    expect(response.body).not.toContain('twake_notifications_outbox_pending ')
  })
})
