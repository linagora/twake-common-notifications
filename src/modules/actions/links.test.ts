import { describe, expect, it } from 'vitest'
import { resolveLink } from './links.ts'

const BASE = 'https://api.example.com/v1/'

describe('resolveLink', () => {
  it('joins the path under the base of the app', () => {
    const link = resolveLink(BASE, 'POST', '/tasks/t1/accept?x=1')
    expect(link?.method).toBe('POST')
    expect(link?.url.href).toBe(
      'https://api.example.com/v1/tasks/t1/accept?x=1'
    )
  })

  it('accepts a base without a path', () => {
    expect(
      resolveLink('https://api.example.com', 'DELETE', '/t')?.url.href
    ).toBe('https://api.example.com/t')
  })

  it.each(['post', 'PUT', 'Patch', 'DELETE'])(
    'accepts the method %s',
    method => {
      expect(resolveLink(BASE, method, '/t')?.method).toBe(method.toUpperCase())
    }
  )

  it.each(['GET', 'HEAD', 'CONNECT', '', 7, null])(
    'refuses the method %s',
    method => {
      expect(resolveLink(BASE, method, '/t')).toBeNull()
    }
  )

  it.each([
    'tasks/t1',
    '',
    '//evil.example.net/x',
    'https://evil.example.net/x',
    '/a/../b',
    '/..',
    '/a/%2e%2e/b',
    '/a\\b',
    '/a b',
    '/a\n/b',
    '/a#frag',
    '@evil.example.net/x',
    42,
    undefined
  ])('refuses the path %j', path => {
    expect(resolveLink(BASE, 'POST', path)).toBeNull()
  })
})
