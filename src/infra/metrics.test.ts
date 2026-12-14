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
    registerMetrics(app, {
      consumer,
      outboxPending: () => Promise.resolve(3),
      manifestStates: () => new Map(),
      skippedRecipients: new Map()
    })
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

  it('counts the recipients skipped for want of a nickname and email', async () => {
    const app = Fastify()
    registerMetrics(app, {
      consumer: consumerStats(),
      outboxPending: () => Promise.resolve(0),
      manifestStates: () => new Map(),
      skippedRecipients: new Map([['tasks', 4]])
    })
    const response = await app.inject('/metrics')
    expect(response.body).toContain(
      'twake_notifications_recipients_skipped_total{app="tasks"} 4'
    )
  })

  it('leaves the backlog out when the database does not answer', async () => {
    const app = Fastify()
    registerMetrics(app, {
      consumer: consumerStats(),
      outboxPending: () => Promise.reject(new Error('down')),
      manifestStates: () => new Map(),
      skippedRecipients: new Map()
    })
    const response = await app.inject('/metrics')
    expect(response.statusCode).toBe(200)
    expect(response.body).not.toContain('twake_notifications_outbox_pending ')
  })

  it('reports the state of the manifest of each app, 1 for the current state', async () => {
    const app = Fastify()
    registerMetrics(app, {
      consumer: consumerStats(),
      outboxPending: () => Promise.resolve(0),
      manifestStates: () =>
        new Map([
          ['project', 'loaded'],
          ['chatng', 'invalid']
        ]),
      skippedRecipients: new Map()
    })
    const { body } = await app.inject('/metrics')
    expect(body).toContain('# TYPE twake_notifications_manifest_state gauge')
    const series = body
      .split('\n')
      .filter(line => line.startsWith('twake_notifications_manifest_state{'))
    expect(series).toEqual([
      'twake_notifications_manifest_state{app="project",state="loaded"} 1',
      'twake_notifications_manifest_state{app="project",state="invalid"} 0',
      'twake_notifications_manifest_state{app="project",state="absent"} 0',
      'twake_notifications_manifest_state{app="project",state="registry_error"} 0',
      'twake_notifications_manifest_state{app="chatng",state="loaded"} 0',
      'twake_notifications_manifest_state{app="chatng",state="invalid"} 1',
      'twake_notifications_manifest_state{app="chatng",state="absent"} 0',
      'twake_notifications_manifest_state{app="chatng",state="registry_error"} 0'
    ])
  })
})
