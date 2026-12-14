import { describe, expect, it } from 'vitest'
import {
  buildCatalogue,
  fillRoute,
  parseSection,
  type Section
} from './catalogue.ts'

const projectSection = {
  source: 'twake://tasks',
  types: [
    {
      type: 'com.twake.tasks.task.assigned.v1',
      reasons: ['assigned', 'following']
    }
  ],
  events: [
    {
      key: 'project.task.assigned',
      facts: [
        { type: 'com.twake.tasks.task.assigned.v1', reason: 'assigned' },
        {
          type: 'com.twake.tasks.task.unassigned.v1',
          reason: 'unassigned',
          title: 'notifications.project.task.assigned.title_removed'
        }
      ],
      channels: { in_app: { default: true }, mail: { default: true } },
      can_turn_off: true,
      priority: 'normal',
      label: 'notifications.project.task.assigned.label',
      title: 'notifications.project.task.assigned.title',
      redirect: '/boards/{object.board.id}?task={object.key}'
    }
  ]
}

function logs() {
  const errors: string[] = []
  return {
    errors,
    logger: {
      warn: () => undefined,
      error: (_object: object, message: string) => errors.push(message)
    }
  }
}

function section(value: object, slug = 'project'): Section {
  const parsed = parseSection(value, slug)
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.section
}

describe('buildCatalogue', () => {
  const catalogue = () =>
    buildCatalogue(
      [{ slug: 'project', section: section(projectSection) }],
      logs().logger
    )

  it('finds the notification event of a type and reason', () => {
    expect(
      catalogue().eventOf('com.twake.tasks.task.assigned.v1', 'assigned')
    ).toMatchObject({
      app: 'project',
      key: 'project.task.assigned',
      title: 'notifications.project.task.assigned.title',
      inAppDefault: true,
      priority: 'normal'
    })
  })

  it('takes the title of the fact when it has one', () => {
    expect(
      catalogue().eventOf('com.twake.tasks.task.unassigned.v1', 'unassigned')
        ?.title
    ).toBe('notifications.project.task.assigned.title_removed')
  })

  it('gives the route an event declares for an action', () => {
    const withAccept = {
      ...projectSection,
      events: [
        {
          ...projectSection.events[0],
          actions: [
            {
              id: 'accept',
              label: 'notifications.actions.accept',
              method: 'POST',
              path: '/tasks/{id}/accept'
            }
          ]
        }
      ]
    }
    const built = buildCatalogue(
      [{ slug: 'project', section: section(withAccept) }],
      logs().logger
    )
    expect(
      built.actionOf('project', 'project.task.assigned', 'accept')
    ).toEqual({
      method: 'POST',
      path: '/tasks/{id}/accept'
    })
    expect(built.actionOf('project', 'project.task.assigned', 'x')).toBe(
      undefined
    )
    expect(built.actionOf('other', 'project.task.assigned', 'accept')).toBe(
      undefined
    )
  })

  it('refuses a path whose {param} is not a whole segment', () => {
    const partial = {
      ...projectSection,
      events: [
        {
          ...projectSection.events[0],
          actions: [
            { id: 'a', label: 'l', method: 'POST', path: '/tasks/x{id}/accept' }
          ]
        }
      ]
    }
    expect(parseSection(partial, 'project')).toHaveProperty('error')
  })

  it('knows the sources the manifests declare', () => {
    expect(catalogue().declares('twake://tasks')).toBe(true)
    expect(catalogue().declares('twake://chat')).toBe(false)
  })

  it('finds nothing for a type and reason no event lists', () => {
    expect(
      catalogue().eventOf('com.twake.tasks.task.assigned.v1', 'following')
    ).toBeUndefined()
  })

  it('lists the events of an app with their channels and choices', () => {
    const daily = {
      ...projectSection.events[0],
      key: 'project.task.followed',
      facts: [
        { type: 'com.twake.tasks.task.commented.v1', reason: 'following' }
      ],
      channels: {
        in_app: { default: false },
        mail: {
          default: true,
          frequencies: ['instant', 'daily'],
          default_frequency: 'daily'
        }
      },
      can_turn_off: false,
      priority: 'high',
      description: 'notifications.project.task.followed.description'
    }
    const built = buildCatalogue(
      [
        {
          slug: 'project',
          section: section({
            ...projectSection,
            events: [...projectSection.events, daily]
          })
        }
      ],
      logs().logger
    )
    expect(built.eventsOf('project')).toEqual([
      {
        key: 'project.task.assigned',
        label: 'notifications.project.task.assigned.label',
        canTurnOff: true,
        priority: 'normal',
        channels: { in_app: { default: true }, mail: { default: true } }
      },
      {
        key: 'project.task.followed',
        label: 'notifications.project.task.assigned.label',
        description: 'notifications.project.task.followed.description',
        canTurnOff: false,
        priority: 'high',
        channels: {
          in_app: { default: false },
          mail: {
            default: true,
            frequencies: ['instant', 'daily'],
            defaultFrequency: 'daily'
          }
        }
      }
    ])
    expect(built.eventsOf('drive')).toBeUndefined()
  })

  it('keeps the first manifest that claims a source and logs the other', () => {
    const { errors, logger } = logs()
    const copy = {
      ...projectSection,
      events: [{ ...projectSection.events[0], key: 'other.task.assigned' }]
    }
    const built = buildCatalogue(
      [
        { slug: 'project', section: section(projectSection) },
        { slug: 'other', section: section(copy, 'other') }
      ],
      logger
    )
    expect(
      built.eventOf('com.twake.tasks.task.assigned.v1', 'assigned')?.key
    ).toBe('project.task.assigned')
    expect(errors).toEqual([expect.stringMatching(/twake:\/\/tasks/)])
  })
})

describe('parseSection', () => {
  it('refuses a section whose type is not under its source', () => {
    const stolen = {
      ...projectSection,
      types: [{ type: 'com.twake.chat.message.sent.v1', reasons: ['mention'] }]
    }
    expect(parseSection(stolen, 'project')).toHaveProperty(
      'error',
      expect.stringContaining('com.twake.tasks.')
    )
  })

  it('refuses an event whose fact is not under the source', () => {
    const stolen = {
      ...projectSection,
      events: [
        {
          ...projectSection.events[0],
          facts: [{ type: 'com.twake.chat.message.sent.v1', reason: 'mention' }]
        }
      ]
    }
    expect(parseSection(stolen, 'project')).toHaveProperty('error')
  })

  it('refuses a type and reason that lead to two events', () => {
    const twice = {
      ...projectSection,
      events: [
        projectSection.events[0],
        { ...projectSection.events[0], key: 'project.task.again' }
      ]
    }
    expect(parseSection(twice, 'project')).toHaveProperty(
      'error',
      expect.stringContaining('already leads to')
    )
  })

  it('refuses what is not a section', () => {
    expect(parseSection({ source: 'twake://tasks' }, 'project')).toHaveProperty(
      'error'
    )
    expect(parseSection('nothing', 'project')).toHaveProperty('error')
  })

  it('refuses a section past its bounds', () => {
    const many = {
      ...projectSection,
      events: Array.from({ length: 201 }, (_, index) => ({
        ...projectSection.events[0],
        key: `project.event.n${String(index)}`
      }))
    }
    expect(parseSection(many, 'project')).toHaveProperty('error')
  })

  it('ignores what the service does not read, such as the schema of a type', () => {
    const withData = {
      ...projectSection,
      types: [
        {
          type: 'com.twake.tasks.task.assigned.v1',
          reasons: ['assigned'],
          description: 'A task was assigned',
          data: { type: 'object' },
          example: { object: {} }
        }
      ]
    }
    expect(parseSection(withData, 'project')).toHaveProperty('section')
  })

  it('accepts a type with no reason, as the schema does', () => {
    const readOnly = {
      ...projectSection,
      types: [{ type: 'com.twake.tasks.task.read.v1', reasons: [] }]
    }
    expect(parseSection(readOnly, 'project')).toHaveProperty('section')
  })

  it('refuses an event key that does not start with the slug', () => {
    expect(parseSection(projectSection, 'chatng')).toHaveProperty(
      'error',
      expect.stringContaining('chatng.')
    )
    const prefix = { ...projectSection.events[0], key: 'projects.task.x' }
    expect(
      parseSection({ ...projectSection, events: [prefix] }, 'project')
    ).toHaveProperty('error')
  })

  describe('the actions of an event', () => {
    const withActions = (actions: object[]) => ({
      ...projectSection,
      events: [{ ...projectSection.events[0], actions }]
    })
    const action = (path: string, method = 'POST', id = 'accept') => ({
      id,
      label: 'notifications.project.task.assigned.accept',
      method,
      path
    })
    const parsed = (...actions: object[]) =>
      parseSection(withActions(actions), 'project')

    it('accepts a method that changes something and a path of literals and {param}', () => {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        expect(
          parsed(action('/tasks/{task_id2}/accept', method))
        ).toHaveProperty('section')
      }
    })

    it('refuses GET and any other method', () => {
      expect(parsed(action('/tasks/{id}', 'GET'))).toHaveProperty('error')
      expect(parsed(action('/tasks/{id}', 'HEAD'))).toHaveProperty('error')
    })

    it('refuses more than 2 actions', () => {
      const two = [action('/a', 'POST', 'a'), action('/b', 'POST', 'b')]
      expect(parsed(...two)).toHaveProperty('section')
      expect(parsed(...two, action('/c', 'POST', 'c'))).toHaveProperty('error')
    })

    it('refuses a {param} name that is not [a-z][a-z0-9_]*', () => {
      for (const name of [
        'Id',
        'taskId',
        'task-id',
        '1id',
        '_id',
        'id.x',
        ''
      ]) {
        expect(parsed(action(`/tasks/{${name}}/accept`))).toHaveProperty(
          'error'
        )
      }
    })

    it('refuses a {param} that is not a whole segment', () => {
      expect(parsed(action('/tasks/x{id}'))).toHaveProperty('error')
      expect(parsed(action('/tasks/{id}.json'))).toHaveProperty('error')
    })

    it('refuses a query string or a fragment', () => {
      expect(parsed(action('/tasks/{id}?force=1'))).toHaveProperty('error')
      expect(parsed(action('/tasks/{id}#top'))).toHaveProperty('error')
    })

    it('refuses a literal segment that climbs or hides a slash', () => {
      for (const path of [
        '/tasks/./accept',
        '/tasks/../accept',
        '/tasks/%2e%2e/accept',
        '/tasks/%2E/accept',
        '/tasks/a%2Fb/accept',
        '/tasks/a%2fb'
      ]) {
        expect(parsed(action(path))).toHaveProperty('error')
      }
    })

    it('refuses an empty segment and a path that does not start with /', () => {
      for (const path of ['/', '/tasks//accept', '/tasks/', 'tasks/accept']) {
        expect(parsed(action(path))).toHaveProperty('error')
      }
    })
  })
})

describe('fillRoute', () => {
  const data = {
    object: { key: 'WEB 12', board: { id: 'b7' } },
    origin_ref: 'r1'
  }

  it('fills the placeholders with the fact data, URL-encoded', () => {
    expect(fillRoute('/boards/{object.board.id}?task={object.key}', data)).toBe(
      '/boards/b7?task=WEB%2012'
    )
  })

  it('gives nothing when the fact lacks a placeholder', () => {
    expect(fillRoute('/rooms/{object.container.id}', data)).toBeUndefined()
  })
})
