import type { FastifyInstance } from 'fastify'
import {
  MANIFEST_STATES,
  type ManifestState
} from '../modules/catalogue/manifests.ts'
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

function manifestStates(states: ReadonlyMap<string, ManifestState>): string[] {
  return [
    '# HELP twake_notifications_manifest_state 1 for the state the manifest of an app was last read in, 0 for the others.',
    '# TYPE twake_notifications_manifest_state gauge',
    ...[...states].flatMap(([app, current]) =>
      MANIFEST_STATES.map(
        state =>
          `twake_notifications_manifest_state{app="${app}",state="${state}"} ${state === current ? '1' : '0'}`
      )
    )
  ]
}

export function registerMetrics(
  app: FastifyInstance,
  deps: {
    consumer: ConsumerStats
    outboxPending: () => Promise<number>
    manifestStates: () => ReadonlyMap<string, ManifestState>
    skippedRecipients: Map<string, number>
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
          ...manifestStates(deps.manifestStates()),
          ...counter(
            'twake_notifications_recipients_skipped_total',
            'Recipients of facts left out for want of a valid nickname and email, by publishing app.',
            'app',
            deps.skippedRecipients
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
