// People are named as common settings names them (ADR 077).
export const ACTOR = { nickname: 'alice', email: 'alice@example.com' }
export const ASSIGNEE = { nickname: 'bob', email: 'bob@example.com' }

/** The person of a recipient or caller, as the database keeps it. */
export const person = (who: { nickname: string; email: string }) => ({
  nickname: who.nickname,
  email: who.email
})

export const taskAssigned = {
  specversion: '1.0',
  id: '0193b2c1-7c1e-7000-8000-4b1f2a3c5d6e',
  source: 'twake://tasks',
  type: 'com.twake.tasks.task.assigned.v1',
  time: '2026-12-10T09:00:00Z',
  twakeorg: 'acme123',
  twakeactor: ACTOR.email,
  twakeactornickname: ACTOR.nickname,
  data: {
    object: {
      type: 'task',
      id: '4c2d1e0f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
      key: 'WEB-12',
      title: 'Update onboarding flow wireframes',
      board: { id: 'b7e2c9a1-0000-4000-8000-000000000010' }
    },
    origin_ref: '9e8d7c6b-0000-4000-8000-000000000042',
    recipients: [{ ...ASSIGNEE, reason: 'assigned' }]
  }
}
