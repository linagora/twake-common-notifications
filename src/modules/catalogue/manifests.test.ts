import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  createManifestStore,
  loadManifests,
  loadManifestsDir
} from './manifests.ts'

function section(source: string, key: string) {
  const app = source.replace('twake://', '')
  return {
    source,
    types: [{ type: `com.twake.${app}.thing.done.v1`, reasons: ['done'] }],
    events: [
      {
        key,
        facts: [{ type: `com.twake.${app}.thing.done.v1`, reason: 'done' }],
        channels: { in_app: { default: true } },
        can_turn_off: true,
        priority: 'normal',
        label: `${key}.label`,
        title: `${key}.title`,
        redirect: '/things/{object.id}'
      }
    ]
  }
}

const manifest = (slug: string, notifications: unknown) => ({
  slug,
  name: slug,
  twake_notifications: notifications
})

function logs() {
  const errors: string[] = []
  const warnings: string[] = []
  const warned: object[] = []
  return {
    errors,
    warnings,
    warned,
    logger: {
      warn: (object: object, message: string) => {
        warned.push(object)
        warnings.push(message)
      },
      error: (_object: object, message: string) => errors.push(message)
    }
  }
}

const DONE = ['com.twake.tasks.thing.done.v1', 'done'] as const

describe('loadManifestsDir', () => {
  it('reads the *.webapp files and skips an invalid one with a log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'manifests-'))
    writeFileSync(
      join(dir, 'project.webapp'),
      JSON.stringify(manifest('project', section('twake://tasks', 'project.a')))
    )
    writeFileSync(join(dir, 'broken.webapp'), '{ not json')
    writeFileSync(
      join(dir, 'notes.txt'),
      JSON.stringify(manifest('notes', section('twake://notes', 'notes.a')))
    )
    const { errors, logger } = logs()
    const catalogue = loadManifestsDir(dir, logger)
    expect(catalogue.eventOf(...DONE)?.key).toBe('project.a')
    expect(catalogue.eventOf('com.twake.notes.thing.done.v1', 'done')).toBe(
      undefined
    )
    expect(errors).toEqual([expect.stringContaining('broken.webapp')])
  })
})

describe('the example manifests of twake-adr#12', () => {
  const folder = fileURLToPath(
    new URL('../../testing/manifests', import.meta.url)
  )
  const examples = readdirSync(folder)
    .filter(name => name.endsWith('.webapp'))
    .map(
      name =>
        JSON.parse(readFileSync(join(folder, name), 'utf8')) as {
          slug: string
          twake_notifications: {
            source: string
            events: {
              key: string
              facts: { type: string; reason: string }[]
            }[]
          }
        }
    )

  it('are the five apps', () => {
    expect(examples.map(({ slug }) => slug).sort()).toEqual([
      'chatng',
      'docsng',
      'drive',
      'project',
      'space'
    ])
  })

  it('all load, with their events', () => {
    const { errors, logger } = logs()
    const catalogue = loadManifestsDir(folder, logger)
    expect(errors).toEqual([])
    for (const { slug, twake_notifications } of examples) {
      expect(catalogue.declares(twake_notifications.source)).toBe(true)
      expect(twake_notifications.events.length).toBeGreaterThan(0)
      for (const event of twake_notifications.events) {
        for (const { type, reason } of event.facts) {
          expect(catalogue.eventOf(type, reason)).toMatchObject({
            app: slug,
            key: event.key
          })
        }
      }
    }
  })
})

describe('a manifest store on a folder', () => {
  it('keeps the source each file declares and reports the state of each app', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'manifests-'))
    const write = (name: string, content: unknown) => {
      writeFileSync(join(dir, `${name}.webapp`), JSON.stringify(content))
    }
    write('chatng', manifest('chatng', section('twake://tasks', 'chatng.a')))
    write('drive', { slug: 'drive' })
    write('space', manifest('space', { source: 'twake://space' }))
    const store = createManifestStore({ dir }, logs().logger)
    expect(await store.refresh()).toBe(true)
    expect(store.eventOf(...DONE)?.app).toBe('chatng')
    expect([...store.states()]).toEqual([
      ['chatng', 'loaded'],
      ['drive', 'absent'],
      ['space', 'invalid']
    ])
  })

  it('rejects, and does not throw, when the folder is gone', async () => {
    const store = createManifestStore(
      { dir: join(tmpdir(), 'manifests-that-do-not-exist') },
      logs().logger
    )
    let promise: Promise<boolean> | undefined
    expect(() => {
      promise = store.refresh()
    }).not.toThrow()
    await expect(promise).rejects.toThrow()
  })
})

describe('loadManifests', () => {
  it('tries again until every app has been read once', async () => {
    const answers = [false, false, true]
    let tries = 0
    const waiting = loadManifests(
      {
        refresh: () => Promise.resolve(answers[tries++] ?? true)
      },
      logs().logger,
      1
    )
    await waiting
    expect(tries).toBe(3)
  })
})

describe('the registry', () => {
  const MAX = 1024 * 1024
  const url = (slug: string) =>
    `https://registry.example.test/registry/${slug}/stable/latest`

  function fake() {
    const routes = new Map<string, () => Response | Promise<Response>>()
    const calls: { url: string; init: RequestInit | undefined }[] = []
    const fetcher = (input: string | URL | Request, init?: RequestInit) => {
      const target = input as string
      calls.push({ url: target, init })
      const route = routes.get(target)
      return Promise.resolve(
        route === undefined ? new Response(null, { status: 404 }) : route()
      )
    }
    const serve = (slug: string, body: unknown) =>
      routes.set(url(slug), () =>
        Response.json({ slug, manifest: body }, { status: 200 })
      )
    return { routes, calls, fetcher, serve }
  }

  const PINNED: Record<string, string> = {
    project: 'twake://tasks',
    chatng: 'twake://chat',
    copy: 'twake://copy'
  }

  function store(slugs: string[], registry = fake()) {
    const seen = logs()
    return {
      ...seen,
      registry,
      store: createManifestStore(
        {
          registryUrl: 'https://registry.example.test',
          channel: 'stable',
          apps: slugs.map(slug => ({ slug, source: PINNED[slug] ?? '' })),
          fetch: registry.fetcher
        },
        seen.logger
      )
    }
  }

  it('asks the registry for the latest manifest of each slug, without redirects', async () => {
    const { store: manifests, registry } = store(['project'])
    registry.serve(
      'project',
      manifest('project', section('twake://tasks', 'project.a'))
    )
    expect(await manifests.refresh()).toBe(true)
    expect(registry.calls).toHaveLength(1)
    expect(registry.calls[0]?.url).toBe(url('project'))
    expect(registry.calls[0]?.init).toMatchObject({ redirect: 'error' })
    expect(registry.calls[0]?.init?.signal).toBeInstanceOf(AbortSignal)
    expect(manifests.eventOf(...DONE)?.key).toBe('project.a')
    expect(manifests.declares('twake://tasks')).toBe(true)
  })

  it('refuses a slug that is not a slug', () => {
    expect(() => store(['../admin'])).toThrow(/slug/)
  })

  it('drops an app whose manifest the registry no longer has (404), and logs it', async () => {
    const { store: manifests, registry, warned } = store(['project'])
    registry.serve(
      'project',
      manifest('project', section('twake://tasks', 'project.a'))
    )
    await manifests.refresh()
    expect(manifests.states().get('project')).toBe('loaded')
    registry.routes.delete(url('project'))
    expect(await manifests.refresh()).toBe(true)
    expect(manifests.eventOf(...DONE)).toBeUndefined()
    expect(manifests.states().get('project')).toBe('absent')
    expect(warned).toEqual([{ slug: 'project', state: 'absent' }])
    await manifests.refresh()
    expect(warned).toHaveLength(1)
  })

  it('keeps the last valid manifest on a 5xx or a network error', async () => {
    const { store: manifests, registry } = store(['project'])
    registry.serve(
      'project',
      manifest('project', section('twake://tasks', 'project.a'))
    )
    await manifests.refresh()
    registry.routes.set(
      url('project'),
      () => new Response(null, { status: 503 })
    )
    expect(await manifests.refresh()).toBe(true)
    expect(manifests.eventOf(...DONE)?.key).toBe('project.a')
    registry.routes.set(url('project'), () => {
      throw new TypeError('fetch failed')
    })
    expect(await manifests.refresh()).toBe(true)
    expect(manifests.eventOf(...DONE)?.key).toBe('project.a')
  })

  it('says a load is not complete while an app was never read', async () => {
    const { store: manifests, registry } = store(['project'])
    registry.routes.set(
      url('project'),
      () => new Response(null, { status: 502 })
    )
    expect(await manifests.refresh()).toBe(false)
    expect(manifests.eventOf(...DONE)).toBeUndefined()
  })

  it('keeps the last valid manifest when the new one is invalid, and logs it', async () => {
    const { store: manifests, registry, errors } = store(['project'])
    registry.serve(
      'project',
      manifest('project', section('twake://tasks', 'project.a'))
    )
    await manifests.refresh()
    registry.serve('project', manifest('project', { source: 'twake://tasks' }))
    expect(await manifests.refresh()).toBe(true)
    expect(manifests.eventOf(...DONE)?.key).toBe('project.a')
    expect(errors).toEqual([expect.stringContaining('project')])
  })

  it('refuses a response past 1 MiB', async () => {
    const { store: manifests, registry, errors } = store(['project'])
    registry.routes.set(url('project'), () =>
      Response.json({
        manifest: manifest('project', {
          ...section('twake://tasks', 'project.a'),
          padding: 'x'.repeat(MAX)
        })
      })
    )
    await manifests.refresh()
    expect(manifests.eventOf(...DONE)).toBeUndefined()
    expect(errors).toEqual([expect.stringContaining('project')])
  })

  it('refuses a response past 1 MiB that does not say its length', async () => {
    const { store: manifests, registry } = store(['project'])
    const chunk = new TextEncoder().encode('x'.repeat(MAX / 4))
    registry.routes.set(
      url('project'),
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(chunk)
            }
          })
        )
    )
    await manifests.refresh()
    expect(manifests.eventOf(...DONE)).toBeUndefined()
  })

  it('refuses a section whose source is not the pinned one of its app', async () => {
    const { store: manifests, registry, errors } = store(['project', 'chatng'])
    registry.serve(
      'project',
      manifest('project', section('twake://tasks', 'project.a'))
    )
    registry.serve(
      'chatng',
      manifest('chatng', section('twake://tasks', 'chatng.a'))
    )
    expect(await manifests.refresh()).toBe(true)
    expect(manifests.eventOf(...DONE)?.key).toBe('project.a')
    expect(manifests.states().get('chatng')).toBe('invalid')
    expect(manifests.states().get('project')).toBe('loaded')
    expect(errors).toEqual([expect.stringMatching(/chatng.*twake:\/\/tasks/)])
  })

  it('refuses it too when the pinned app answers 404, so nobody takes its facts', async () => {
    const { store: manifests, registry, errors } = store(['project', 'chatng'])
    registry.serve(
      'chatng',
      manifest('chatng', section('twake://tasks', 'chatng.a'))
    )
    expect(await manifests.refresh()).toBe(true)
    expect(manifests.eventOf(...DONE)).toBeUndefined()
    expect(manifests.states().get('project')).toBe('absent')
    expect(manifests.states().get('chatng')).toBe('invalid')
    expect(errors).toEqual([expect.stringMatching(/chatng.*twake:\/\/tasks/)])
  })

  it('keeps the last valid manifest of an app that now claims another source', async () => {
    const { store: manifests, registry } = store(['chatng'])
    registry.serve(
      'chatng',
      manifest('chatng', section('twake://chat', 'chatng.a'))
    )
    await manifests.refresh()
    registry.serve(
      'chatng',
      manifest('chatng', section('twake://tasks', 'chatng.a'))
    )
    await manifests.refresh()
    expect(manifests.eventOf('com.twake.chat.thing.done.v1', 'done')?.key).toBe(
      'chatng.a'
    )
    expect(manifests.eventOf(...DONE)).toBeUndefined()
    expect(manifests.states().get('chatng')).toBe('invalid')
  })

  it('drops an app whose manifest has no section, and logs it', async () => {
    const { store: manifests, registry, warned } = store(['project'])
    registry.serve(
      'project',
      manifest('project', section('twake://tasks', 'project.a'))
    )
    await manifests.refresh()
    registry.serve('project', { slug: 'project' })
    expect(await manifests.refresh()).toBe(true)
    expect(manifests.eventOf(...DONE)).toBeUndefined()
    expect(manifests.states().get('project')).toBe('absent')
    expect(warned).toEqual([{ slug: 'project', state: 'absent' }])
  })

  it('tells an app that declares nothing from one that cannot be read', async () => {
    const { store: manifests, registry } = store(['project', 'chatng', 'copy'])
    registry.serve('project', { slug: 'project' })
    registry.routes.set(
      url('chatng'),
      () => new Response(null, { status: 503 })
    )
    registry.serve('copy', manifest('copy', { source: 'twake://copy' }))
    expect(await manifests.refresh()).toBe(false)
    expect([...manifests.states()]).toEqual([
      ['project', 'absent'],
      ['chatng', 'registry_error'],
      ['copy', 'invalid']
    ])
  })
})
