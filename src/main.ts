import * as Sentry from '@sentry/node'
import { createServer, handleSignals } from '@linagora/twake-node-server'
import { pino } from 'pino'
import { loadConfig } from './config.ts'

const SHUTDOWN_DEADLINE_MS = 25_000

const config = loadConfig()
const logger = pino({ level: config.LOG_LEVEL })
const lifecycle = handleSignals({
  log: logger,
  deadlineMs: SHUTDOWN_DEADLINE_MS
})

let accepting = false
const server = createServer({
  logger,
  isReady: () => Promise.resolve(accepting),
  isAlive: () => true
})
await server.listen({ host: config.HTTP_HOST, port: config.HTTP_PORT })
accepting = true

lifecycle.started(async () => {
  accepting = false
  await server.close()
  await Sentry.flush(2000)
})
