import type { FastifyInstance } from 'fastify'
import type { ConsumerStats } from './amqp.ts'

function counter(
  name: string,
  help: string,
  label: string,
  values: Map<string, number>
): string[] {
  return [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} counter`,
    ...[...values].map(
      ([value, total]) => `${name}{${label}="${value}"} ${String(total)}`
    )
  ]
}

function gauge(name: string, help: string, value: number): string[] {
  return [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} gauge`,
    `${name} ${String(value)}`
  ]
}

export function registerMetrics(
  app: FastifyInstance,
  deps: {
    consumer: ConsumerStats
    outboxPending: () => Promise<number>
  }
): void {
  app.get('/metrics', async (_request, reply) => {
    // A failed read reports no series rather than a stale one, so an alert
    // on the series being absent fires.
    const pending = await deps.outboxPending().catch(() => undefined)
    return reply
      .type('text/plain; version=0.0.4; charset=utf-8')
      .send(
        [
          ...counter(
            'twake_notifications_events_total',
            'Handler attempts on bus messages, by outcome; a retried message counts once per attempt.',
            'outcome',
            deps.consumer.outcomes
          ),
          ...(pending === undefined
            ? []
            : gauge(
                'twake_notifications_outbox_pending',
                'Events waiting in the outbox.',
                pending
              )),
          ''
        ].join('\n')
      )
  })
}
