import { describe, expect, it } from 'vitest'
import { pathMatches, resolveLink } from './links.ts'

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

describe('pathMatches', () => {
  it('matches the literals and takes one segment for each {param}', () => {
    expect(pathMatches('/tasks/{id}/accept', '/tasks/t1/accept')).toBe(true)
    expect(pathMatches('/a/{x}/b/{y}', '/a/1/b/2')).toBe(true)
    expect(pathMatches('/ping', '/ping')).toBe(true)
  })

  it.each([
    '/tasks/t1/decline',
    '/tasks/t1',
    '/tasks/t1/accept/more',
    '/tasks//accept',
    '/tasks/a/b/accept',
    '/tasks/../accept',
    '/tasks/./accept',
    '/tasks/%2e%2E/accept',
    '/tasks/a%2fb/accept',
    '/tasks/a%5Cb/accept',
    '/tasks/a\\b/accept',
    '/tasks/a b/accept',
    '/tasks/a#b/accept',
    'tasks/t1/accept'
  ])('refuses %j against /tasks/{id}/accept', path => {
    expect(pathMatches('/tasks/{id}/accept', path)).toBe(false)
  })

  it('refuses a query the declared path does not have', () => {
    expect(pathMatches('/tasks/{id}/accept', '/tasks/t1/accept?x=1')).toBe(
      false
    )
    expect(pathMatches('/tasks/{id}/accept', '/tasks/t1/accept?')).toBe(false)
  })

  it('wants the declared query, as written', () => {
    expect(pathMatches('/go/{id}?via=bell', '/go/t1?via=bell')).toBe(true)
    expect(pathMatches('/go/{id}?via=bell', '/go/t1?via=mail')).toBe(false)
    expect(pathMatches('/go/{id}?via=bell', '/go/t1')).toBe(false)
  })
})
