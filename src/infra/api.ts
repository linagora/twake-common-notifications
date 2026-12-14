import type { FastifyInstance } from 'fastify'
import type { Catalogue } from '../modules/catalogue/catalogue.ts'
import type { Live } from '../modules/live/live.ts'
import { registerActionRoute } from '../modules/actions/routes.ts'
import {
  registerNotificationRoutes,
  type Authenticate
} from '../modules/notifications/routes.ts'
import { registerPreferenceRoutes } from '../modules/preferences/preferences.ts'
import { registerCors } from './cors.ts'
import type { Db } from './db.ts'

/** The routes of the OpenAPI, under its server URL `/api`, for the apps' pages. */
export async function registerApi(
  app: FastifyInstance,
  deps: {
    db: Db
    catalogue: Catalogue
    live: Live
    authenticate: Authenticate
    origins: string[]
    // How often an open stream checks its token again.
    recheckMs?: number
    // Told when an action is claimed, to call the app of origin at once.
    onActionClaimed?: () => void
  }
): Promise<void> {
  registerCors(app, deps.origins)
  await app.register(
    api => {
      registerNotificationRoutes(api, {
        db: deps.db,
        live: deps.live,
        authenticate: deps.authenticate,
        ...(deps.recheckMs !== undefined && { recheckMs: deps.recheckMs })
      })
      registerActionRoute(api, {
        db: deps.db,
        live: deps.live,
        authenticate: deps.authenticate,
        onClaimed: deps.onActionClaimed
      })
      registerPreferenceRoutes(api, {
        db: deps.db,
        catalogue: deps.catalogue,
        authenticate: deps.authenticate
      })
      return Promise.resolve()
    },
    { prefix: '/api' }
  )
}
