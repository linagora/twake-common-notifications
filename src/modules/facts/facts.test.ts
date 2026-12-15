import { describe, expect, it } from 'vitest'
import { RejectedEventError } from '../../events/errors.ts'
import { taskAssigned } from '../../testing/fixtures.ts'
import { parseFact } from './facts.ts'

describe('parseFact', () => {
  it('reads a fact of its own publisher', () => {
    expect(parseFact(taskAssigned)).toMatchObject({
      source: 'twake://tasks',
      id: taskAssigned.id
    })
  })

  it('rejects a body that is not a CloudEvent', () => {
    expect(() => parseFact({ id: 'x' })).toThrow(RejectedEventError)
  })

  it('rejects a fact whose source is not the app of its type', () => {
    expect(() =>
      parseFact({ ...taskAssigned, source: 'twake://space' })
    ).toThrow(
      /the source of com.twake.tasks.task.assigned.v1 is not twake:\/\/tasks/
    )
  })

  it('rejects a NUL character, which Postgres cannot store', () => {
    expect(() => parseFact({ ...taskAssigned, id: 'a\u0000b' })).toThrow(
      RejectedEventError
    )
  })

  it('rejects a type outside com.twake', () => {
    expect(() =>
      parseFact({ ...taskAssigned, type: 'org.example.thing.v1' })
    ).toThrow(RejectedEventError)
  })
})
