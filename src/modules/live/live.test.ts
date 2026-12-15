import { describe, expect, it } from 'vitest'
import { createLive, type LiveMessage } from './live.ts'

const bob = { nickname: 'bob', email: 'bob@example.com' }

const message: LiveMessage = {
  ...bob,
  id: '0193b2c1-7c1e-7000-8000-000000000001',
  kind: 'created'
}

describe('createLive', () => {
  it('hands a message to the listeners of its person only', () => {
    const live = createLive()
    const seen: LiveMessage[] = []
    const others: LiveMessage[] = []
    live.listen(bob, m => seen.push(m))
    live.listen({ ...bob, nickname: 'bob2' }, m => others.push(m))
    live.deliver(message)
    expect(seen).toEqual([message])
    expect(others).toEqual([])
  })

  it('stops a listener that left', () => {
    const live = createLive()
    const seen: LiveMessage[] = []
    const leave = live.listen(bob, m => seen.push(m))
    leave()
    live.deliver(message)
    expect(seen).toEqual([])
    expect(live.listening()).toBe(0)
  })

  it('goes through the broker once connected, on a queue of its own', async () => {
    const live = createLive()
    const published: unknown[] = []
    let handler: ((body: Record<string, unknown>) => Promise<void>) | undefined
    let options: Record<string, unknown> | undefined
    await live.connect(
      {
        publish: (_exchange, _key, body) => {
          published.push(body)
          return Promise.resolve()
        },
        subscribe: (_exchange, _key, _queue, handle, given) => {
          handler = handle as typeof handler
          options = given as Record<string, unknown>
          return Promise.resolve()
        }
      },
      'twake-common-notifications.live',
      { warn: () => undefined }
    )
    live.send(message)
    expect(published).toEqual([message])
    const seen: LiveMessage[] = []
    live.listen(bob, m => seen.push(m))
    await handler?.({ ...message })
    await handler?.({ nonsense: true })
    expect(seen).toEqual([message])
    expect(options).toMatchObject({ exclusive: true })
  })
})
