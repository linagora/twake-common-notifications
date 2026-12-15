import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  buildCatalogue,
  parseSection,
  SLUG,
  type Catalogue,
  type Logger,
  type Section
} from './catalogue.ts'

const MAX_BYTES = 1024 * 1024
const TIMEOUT_MS = 10_000

const manifest = z.looseObject({
  slug: z.string().regex(SLUG).optional(),
  twake_notifications: z.unknown().optional()
})
const registryAnswer = z.looseObject({ manifest })

type Manifests = { slug: string; section: Section }[]

/**
 * What the last read of an app's manifest found: `loaded` a valid section,
 * `absent` an app that declares no notification (a 404, or no section),
 * `invalid` a manifest that does not validate or claims another app's source,
 * `registry_error` a registry that did not answer.
 */
export const MANIFEST_STATES = [
  'loaded',
  'invalid',
  'absent',
  'registry_error'
] as const
export type ManifestState = (typeof MANIFEST_STATES)[number]

type Note = (slug: string, state: ManifestState) => void

/** The manifests of a folder, as the devbox and the tests keep them: one *.webapp file per app. */
function readFolder(dir: string, logger: Logger, note: Note): Manifests {
  const found: Manifests = []
  for (const name of readdirSync(dir)
    .filter(file => file.endsWith('.webapp'))
    .sort()) {
    const read = manifest.safeParse(
      parseJson(readFileSync(join(dir, name), 'utf8'))
    )
    if (!read.success || read.data.slug === undefined) {
      logger.error({ name }, `${name}: not a manifest with a slug`)
      continue
    }
    const { slug } = read.data
    if (read.data.twake_notifications === undefined) {
      note(slug, 'absent')
      continue
    }
    const parsed = parseSection(read.data.twake_notifications, slug)
    if ('error' in parsed) {
      logger.error(
        { name },
        `${name}: invalid twake_notifications\n${parsed.error}`
      )
      note(slug, 'invalid')
      continue
    }
    note(slug, 'loaded')
    found.push({ slug, section: parsed.section })
  }
  return found
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The notification events of the *.webapp files of a folder. */
export function loadManifestsDir(dir: string, logger: Logger): Catalogue {
  return buildCatalogue(
    readFolder(dir, logger, () => undefined),
    logger
  )
}

type RegistryRead =
  | { kind: 'section'; section: Section }
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'unreachable' }

const STATE_OF: Record<RegistryRead['kind'], ManifestState> = {
  section: 'loaded',
  none: 'absent',
  invalid: 'invalid',
  unreachable: 'registry_error'
}

async function readCapped(response: Response): Promise<string | null> {
  if (Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel()
    return null
  }
  const reader = response.body?.getReader() as
    ReadableStreamDefaultReader<Uint8Array> | undefined
  if (reader === undefined) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BYTES) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** An app the registry is read for, with the one source its section may declare. */
export interface PinnedApp {
  slug: string
  source: string
}

interface Registry {
  registryUrl: string
  channel: string
  apps: PinnedApp[]
  fetch?: typeof fetch
}

export type ManifestSource = { dir: string } | Registry

export interface ManifestStore extends Catalogue {
  /**
   * Reads the manifests again and swaps the snapshot. False when an app could
   * not be read and no earlier manifest of it is kept.
   */
  refresh(): Promise<boolean>
  /**
   * The state each app was last read in. An app in `invalid` or
   * `registry_error` keeps its last valid manifest, if it has one.
   */
  states(): ReadonlyMap<string, ManifestState>
  /** Refreshes every `everyMs`; returns the function that stops it. */
  watch(everyMs: number): () => void
}

/** Waits for a first complete load, which the service needs before it consumes facts. */
export async function loadManifests(
  store: Pick<ManifestStore, 'refresh'>,
  logger: Logger,
  retryMs = 5_000
): Promise<void> {
  while (!(await store.refresh())) {
    logger.warn({}, 'the manifests are not all read yet, trying again')
    await new Promise(resolve => setTimeout(resolve, retryMs))
  }
}

/**
 * The manifests in memory, from the apps registry or from a folder. The
 * registry is the source of trust: a 404, or a manifest without the section,
 * means the app no longer declares notifications and drops its last valid
 * manifest, while a failure of the registry, or a manifest that does not
 * validate or claims a source other than the pinned one, keeps it.
 */
export function createManifestStore(
  source: ManifestSource,
  logger: Logger
): ManifestStore {
  let current = buildCatalogue([], logger)
  if (!('dir' in source)) {
    for (const { slug } of source.apps) {
      if (!SLUG.test(slug)) throw new Error(`${slug} is not a slug`)
    }
  }
  const lastValid = new Map<string, Section>()
  const states = new Map<string, ManifestState>()

  function note(slug: string, state: ManifestState) {
    if (state === 'absent' && states.get(slug) !== 'absent') {
      logger.warn({ slug, state }, `${slug}: it declares no notification`)
    }
    states.set(slug, state)
  }

  async function readApp(
    { slug, source: pinned }: PinnedApp,
    from: Registry
  ): Promise<RegistryRead> {
    const base = from.registryUrl.replace(/\/+$/, '')
    try {
      const response = await (from.fetch ?? fetch)(
        `${base}/registry/${slug}/${from.channel}/latest`,
        {
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { accept: 'application/json' }
        }
      )
      if (response.status === 404) {
        await response.body?.cancel()
        return { kind: 'none' }
      }
      if (!response.ok) {
        await response.body?.cancel()
        logger.warn(
          { slug, status: response.status },
          `${slug}: the registry answered ${String(response.status)}`
        )
        return { kind: 'unreachable' }
      }
      const body = await readCapped(response)
      if (body === null) {
        logger.error({ slug }, `${slug}: the manifest is over 1 MiB`)
        return { kind: 'invalid' }
      }
      const answer = registryAnswer.safeParse(parseJson(body))
      if (!answer.success) {
        logger.error({ slug }, `${slug}: the registry sent no manifest`)
        return { kind: 'invalid' }
      }
      const notifications = answer.data.manifest.twake_notifications
      if (notifications === undefined) return { kind: 'none' }
      const parsed = parseSection(notifications, slug)
      if ('error' in parsed) {
        logger.error(
          { slug },
          `${slug}: invalid twake_notifications\n${parsed.error}`
        )
        return { kind: 'invalid' }
      }
      if (parsed.section.source !== pinned) {
        logger.error(
          { slug, source: parsed.section.source, pinned },
          `${slug}: ${parsed.section.source} is not its source, ${pinned}`
        )
        return { kind: 'invalid' }
      }
      return { kind: 'section', section: parsed.section }
    } catch (error) {
      logger.warn({ slug, err: error }, `${slug}: the registry did not answer`)
      return { kind: 'unreachable' }
    }
  }

  async function refreshRegistry(from: Registry) {
    const reads = await Promise.all(from.apps.map(app => readApp(app, from)))
    let complete = true
    const manifests: Manifests = []
    from.apps.forEach(({ slug }, index) => {
      const read = reads[index]
      if (read !== undefined) note(slug, STATE_OF[read.kind])
      if (read?.kind === 'section') lastValid.set(slug, read.section)
      else if (read?.kind === 'none') lastValid.delete(slug)
      const section = lastValid.get(slug)
      if (read?.kind === 'unreachable' && section === undefined) {
        complete = false
      }
      if (section !== undefined) manifests.push({ slug, section })
    })
    current = buildCatalogue(manifests, logger)
    return complete
  }

  function refresh() {
    if ('dir' in source) {
      const { dir } = source
      return Promise.resolve().then(() => {
        const seen = new Set<string>()
        current = buildCatalogue(
          readFolder(dir, logger, (slug, state) => {
            seen.add(slug)
            note(slug, state)
          }),
          logger
        )
        for (const slug of states.keys()) {
          if (!seen.has(slug)) states.delete(slug)
        }
        return true
      })
    }
    return refreshRegistry(source)
  }

  function watch(everyMs: number) {
    const timer = setInterval(() => {
      refresh().catch((error: unknown) => {
        logger.error({ err: error }, 'the manifests could not be refreshed')
      })
    }, everyMs)
    return () => {
      clearInterval(timer)
    }
  }

  return {
    eventOf: (type, reason) => current.eventOf(type, reason),
    eventsOf: app => current.eventsOf(app),
    actionOf: (app, event, action) => current.actionOf(app, event, action),
    declares: source => current.declares(source),
    states: () => states,
    refresh,
    watch
  }
}
