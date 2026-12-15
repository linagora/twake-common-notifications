import type { RabbitMQClient } from '@linagora/rabbitmq-client'
import { afterCommit, type Tx } from '@linagora/twake-node-server/postgres'
import { z } from 'zod'
import type { Person } from '../../infra/db.ts'

const CHANGED = 'notification.changed'

const liveMessage = z.object({
  nickname: z.string().min(1),
  email: z.string().min(1),
  id: z.uuid(),
  kind: z.enum(['created', 'updated'])
})

export type LiveMessage = z.infer<typeof liveMessage>

export type Broker = Pick<RabbitMQClient, 'publish' | 'subscribe'>

type Listener = (message: LiveMessage) => void

const keyOf = (person: Person) => person.nickname

// Tells the open streams of a person that one of their notifications changed.
// Each replica holds different streams, so each listens on a queue of its own.
// A message lost while a replica is disconnected only costs a refetch: a
// client refetches when it reconnects.
export function createLive() {
  const listeners = new Map<string, Set<Listener>>()

  const deliver = (message: LiveMessage) => {
    for (const listener of listeners.get(keyOf(message)) ?? []) {
      listener(message)
    }
  }

  // Until connected to the broker, the replica only tells its own streams.
  let send = deliver

  return {
    deliver,
    send: (message: LiveMessage) => {
      send(message)
    },
    // After the commit, so a stream never reads a change that is not there yet.
    tell(tx: Tx, message: LiveMessage) {
      afterCommit(tx, () => {
        send(message)
      })
    },
    listen(person: Person, listener: Listener): () => void {
      const key = keyOf(person)
      const set = listeners.get(key) ?? new Set()
      set.add(listener)
      listeners.set(key, set)
      return () => {
        set.delete(listener)
        if (set.size === 0) listeners.delete(key)
      }
    },
    listening: () =>
      [...listeners.values()].reduce((total, set) => total + set.size, 0),
    async connect(
      broker: Broker,
      exchange: string,
      log: { warn(object: object, message: string): void }
    ) {
      await broker.subscribe(
        exchange,
        CHANGED,
        `${exchange}.replica`,
        body => {
          const parsed = liveMessage.safeParse(body)
          if (parsed.success) deliver(parsed.data)
          else
            log.warn(
              { routingKey: CHANGED },
              'a live message was not understood'
            )
          return Promise.resolve()
        },
        { exclusive: true, queueArguments: { 'x-max-length': 1000 } }
      )
      // Best effort: one attempt, no outbox.
      send = message => {
        broker
          .publish(exchange, CHANGED, message, { maxAttempts: 1 })
          .catch((error: unknown) => {
            log.warn(
              { err: error, routingKey: CHANGED },
              'a live message was not published'
            )
          })
      }
    }
  }
}

export type Live = ReturnType<typeof createLive>
