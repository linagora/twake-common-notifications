import { describe, expect, it } from 'vitest'
import { loadConfig } from './config.ts'

const base = {
  AMQP_URL: 'amqp://guest:guest@localhost:5672',
  REGISTRY_APPS: 'project=twake://tasks',
  DATABASE_URL: 'postgres://serving:serving@localhost:5432/twake_notifications'
}

const withoutApps = { AMQP_URL: base.AMQP_URL, DATABASE_URL: base.DATABASE_URL }

describe('loadConfig', () => {
  it('defaults to the topology of ADR 077', () => {
    const config = loadConfig(base)
    expect(config.AMQP_EXCHANGE).toBe('activity')
    expect(config.NOTIFICATIONS_EXCHANGE).toBe('notifications')
    expect(config.AMQP_QUEUE).toBe('twake-common-notifications')
    expect(config.AMQP_DEAD_LETTER_EXCHANGE).toBe(
      'twake-common-notifications.dlx'
    )
    expect(config.DATABASE_MIGRATION_URL).toBe(base.DATABASE_URL)
    expect(config.OUTBOX_POLL_MS).toBe(500)
    expect(config.LIVE_EXCHANGE).toBe('twake-common-notifications.live')
  })

  it('reads the manifests from the apps registry, stable channel, by default', () => {
    const config = loadConfig({
      ...base,
      REGISTRY_APPS:
        'project=twake://tasks, drive=twake://drive,chatng=twake://chat'
    })
    expect(config.REGISTRY_URL).toBe('https://apps-registry.cozycloud.cc')
    expect(config.REGISTRY_CHANNEL).toBe('stable')
    expect(config.REGISTRY_APPS).toEqual([
      { slug: 'project', source: 'twake://tasks' },
      { slug: 'drive', source: 'twake://drive' },
      { slug: 'chatng', source: 'twake://chat' }
    ])
    expect(config.REGISTRY_REFRESH_SECONDS).toBe(300)
  })

  it('reads the manifests of a folder instead', () => {
    const config = loadConfig({ ...withoutApps, MANIFESTS_DIR: '/manifests' })
    expect(config.MANIFESTS_DIR).toBe('/manifests')
  })

  it('needs the registry apps or a manifests folder, not both', () => {
    expect(() => loadConfig(withoutApps)).toThrow(
      /REGISTRY_APPS or MANIFESTS_DIR/
    )
    expect(() => loadConfig({ ...base, MANIFESTS_DIR: '/manifests' })).toThrow(
      /REGISTRY_APPS or MANIFESTS_DIR/
    )
  })

  it('refuses a registry app that is not a slug=source pair', () => {
    for (const apps of [
      'project=twake://tasks,../x=twake://x',
      'project',
      'project=',
      'project=tasks',
      'project=twake://Tasks',
      'project=twake://tasks=x',
      'project=twake://tasks,'
    ]) {
      expect(() => loadConfig({ ...base, REGISTRY_APPS: apps })).toThrow(
        /REGISTRY_APPS/
      )
    }
  })

  it('refuses a slug or a source that two registry apps share', () => {
    for (const apps of [
      'project=twake://tasks,project=twake://other',
      'project=twake://tasks,chatng=twake://tasks'
    ]) {
      expect(() => loadConfig({ ...base, REGISTRY_APPS: apps })).toThrow(
        /REGISTRY_APPS/
      )
    }
  })

  it('lists every invalid key', () => {
    expect(() => loadConfig({ AMQP_URL: 'http://localhost' })).toThrow(
      /AMQP_URL[\s\S]*DATABASE_URL/
    )
  })

  const oidc = {
    OIDC_INTROSPECTION_URL: 'https://auth.example.com/oauth2/introspect',
    OIDC_USERINFO_URL: 'https://auth.example.com/oauth2/userinfo',
    OIDC_CLIENT_ID: 'twake-common-notifications',
    OIDC_CLIENT_SECRET: 'not-a-real-secret'
  }

  it('reads the client that checks the tokens, and the apps origins', () => {
    const config = loadConfig({
      ...base,
      ...oidc,
      CORS_ORIGINS: 'https://space.example.com, https://*.example.com'
    })
    expect(config.OIDC_CLIENT_ID).toBe('twake-common-notifications')
    expect(config.TOKEN_CACHE_SECONDS).toBe(60)
    expect(config.CORS_ORIGINS).toEqual([
      'https://space.example.com',
      'https://*.example.com'
    ])
  })

  it('keeps a token for 60 seconds at most', () => {
    expect(
      loadConfig({ ...base, TOKEN_CACHE_SECONDS: '60' }).TOKEN_CACHE_SECONDS
    ).toBe(60)
    expect(() => loadConfig({ ...base, TOKEN_CACHE_SECONDS: '61' })).toThrow(
      /TOKEN_CACHE_SECONDS/
    )
  })

  it('serves no route without the client, and no origin by default', () => {
    const config = loadConfig(base)
    expect(config.OIDC_INTROSPECTION_URL).toBeUndefined()
    expect(config.CORS_ORIGINS).toEqual([])
  })

  it('refuses part of the client', () => {
    const { OIDC_CLIENT_SECRET: _secret, ...partial } = oidc
    expect(() => loadConfig({ ...base, ...partial })).toThrow(
      /OIDC_CLIENT_SECRET/
    )
  })

  it('refuses an origin without its scheme', () => {
    expect(() =>
      loadConfig({ ...base, CORS_ORIGINS: 'space.example.com' })
    ).toThrow(/CORS_ORIGINS/)
  })

  it('reads a blank optional value as unset', () => {
    const config = loadConfig({ ...base, AMQP_DEAD_LETTER_EXCHANGE: '' })
    expect(config.AMQP_DEAD_LETTER_EXCHANGE).toBe(
      'twake-common-notifications.dlx'
    )
  })

  it('refuses a blank count', () => {
    expect(() => loadConfig({ ...base, AMQP_PREFETCH: '' })).toThrow(
      /AMQP_PREFETCH/
    )
  })

  it('refuses the same exchange for facts and notifications', () => {
    expect(() =>
      loadConfig({ ...base, NOTIFICATIONS_EXCHANGE: 'activity' })
    ).toThrow(/must differ from AMQP_EXCHANGE/)
  })

  it('refuses a settings exchange that is another exchange of the service', () => {
    expect(() =>
      loadConfig({ ...base, SETTINGS_EXCHANGE: 'activity' })
    ).toThrow(/must differ from the other exchanges[\s\S]*SETTINGS_EXCHANGE/)
  })

  it('follows no account or settings exchange unless set', () => {
    const config = loadConfig(base)
    expect(config.AUTH_EXCHANGE).toBeUndefined()
    expect(config.B2B_EXCHANGE).toBeUndefined()
    expect(config.SETTINGS_EXCHANGE).toBeUndefined()
    expect(loadConfig({ ...base, B2B_EXCHANGE: 'b2b' }).B2B_EXCHANGE).toBe(
      'b2b'
    )
  })

  it('reads the APIs of the apps, none by default', () => {
    expect(loadConfig(base).APP_APIS).toEqual({})
    const apis = {
      project: { url: 'https://api.example.com/v1', token: 'not-a-real-token' }
    }
    expect(
      loadConfig({ ...base, APP_APIS: JSON.stringify(apis) }).APP_APIS
    ).toEqual(apis)
  })

  it.each([
    ['not json', 'not json'],
    ['a list', '[]'],
    [
      'an app name that is no slug',
      '{"Project":{"url":"https://a.example.com","token":"t"}}'
    ],
    [
      'a url that is not http',
      '{"project":{"url":"ftp://a.example.com","token":"t"}}'
    ],
    [
      'a url with a query',
      '{"project":{"url":"https://a.example.com/?x=1","token":"t"}}'
    ],
    ['no token', '{"project":{"url":"https://a.example.com"}}'],
    [
      'an unknown key',
      '{"project":{"url":"https://a.example.com","token":"t","x":1}}'
    ]
  ])('refuses APP_APIS with %s', (_name, value) => {
    expect(() => loadConfig({ ...base, APP_APIS: value })).toThrow(/APP_APIS/)
  })

  it('never prints a token of APP_APIS when it refuses it', () => {
    const value =
      '{"project":{"url":"ftp://a.example.com","token":"secret-token"}}'
    expect(() => loadConfig({ ...base, APP_APIS: value })).not.toThrow(
      /secret-token/
    )
  })

  it('refuses an account exchange that is another exchange of the service', () => {
    expect(() =>
      loadConfig({ ...base, AUTH_EXCHANGE: 'notifications' })
    ).toThrow(/must differ from the other exchanges[\s\S]*AUTH_EXCHANGE/)
  })
})
