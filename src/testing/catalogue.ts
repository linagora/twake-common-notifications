import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadManifestsDir } from '../modules/catalogue/manifests.ts'

const TASK_ROUTE = '/boards/{object.board.id}?task={object.key}'

export const projectEvents = {
  app: 'project',
  source: 'twake://tasks',
  events: [
    {
      key: 'project.task.assigned',
      facts: [{ type: 'com.twake.tasks.task.assigned.v1', reason: 'assigned' }],
      channels: { in_app: { default: true }, mail: { default: true } },
      can_turn_off: true,
      priority: 'normal',
      label: 'notifications.project.task.assigned.label',
      title: 'notifications.project.task.assigned.title',
      redirect: TASK_ROUTE,
      actions: [
        {
          id: 'accept',
          label: 'notifications.actions.accept',
          method: 'POST',
          path: '/tasks/{id}/accept'
        }
      ]
    },
    {
      key: 'project.task.changed',
      facts: [
        { type: 'com.twake.tasks.task.assigned.v1', reason: 'following' }
      ],
      channels: { in_app: { default: false } },
      can_turn_off: true,
      priority: 'normal',
      label: 'notifications.project.task.changed.label',
      title: 'notifications.project.task.changed.title',
      redirect: TASK_ROUTE
    },
    {
      key: 'project.task.mentioned',
      facts: [
        { type: 'com.twake.tasks.task.commented.v1', reason: 'mentioned' }
      ],
      channels: {
        in_app: { default: true },
        mail: {
          default: true,
          frequencies: ['instant', 'daily'],
          default_frequency: 'instant'
        }
      },
      can_turn_off: false,
      priority: 'high',
      label: 'notifications.project.task.mentioned.label',
      title: 'notifications.project.task.mentioned.title',
      redirect: TASK_ROUTE
    }
  ]
}

const failing = {
  warn: () => undefined,
  error: (_object: object, message: string) => {
    throw new Error(message)
  }
}

/** The manifests of the given apps, written as *.webapp files and read in the local mode. */
export function testCatalogue(
  apps: { app: string; source: string; events: object[] }[] = [projectEvents]
) {
  const dir = mkdtempSync(join(tmpdir(), 'manifests-'))
  for (const { app, source, events } of apps) {
    writeFileSync(
      join(dir, `${app}.webapp`),
      JSON.stringify({
        slug: app,
        twake_notifications: { source, types: [], events }
      })
    )
  }
  return loadManifestsDir(dir, failing)
}
