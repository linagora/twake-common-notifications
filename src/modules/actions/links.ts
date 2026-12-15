const METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

// One leading slash, then no backslash, space, control character or fragment,
// and no `..`: the fact is an app's word, and it must not steer the call out
// of that app's API.
const PATH = /^\/(?!\/)[^\\\s#\p{Cc}]*$/u

// An encoded dot, slash or backslash: a server may decode it into a segment
// the check above never saw.
const ENCODED = /%(2e|2f|5c)/i

export interface Link {
  method: string
  url: URL
}

/** The call a stored link stands for under the app's base URL, or null. */
export function resolveLink(
  base: string,
  method: unknown,
  path: unknown
): Link | null {
  if (typeof method !== 'string' || typeof path !== 'string') return null
  const verb = method.toUpperCase()
  if (
    !METHODS.has(verb) ||
    !PATH.test(path) ||
    path.includes('..') ||
    ENCODED.test(path)
  ) {
    return null
  }
  const root = new URL(base)
  const prefix = root.pathname.replace(/\/$/, '')
  const url = new URL(`${root.origin}${prefix}${path}`)
  // Percent-encoded dots count as dots once parsed.
  const inside =
    url.origin === root.origin &&
    (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))
  return inside ? { method: verb, url } : null
}

const PARAM = /^\{[a-z][A-Za-z0-9_]*\}$/
// What a {param} may be: one segment, which no server reads as another path.
const SEGMENT = /^[^\\\s#\p{Cc}]+$/u

function splitQuery(value: string): [string, string | undefined] {
  const at = value.indexOf('?')
  return at === -1
    ? [value, undefined]
    : [value.slice(0, at), value.slice(at + 1)]
}

/**
 * Whether a path fits the template an app declares in its manifest. A literal
 * segment must be equal, a {param} stands for exactly one non-empty segment,
 * and the query must be the declared one: none when the template has none.
 */
export function pathMatches(template: string, path: string): boolean {
  const [wanted, wantedQuery] = splitQuery(template)
  const [given, givenQuery] = splitQuery(path)
  if (givenQuery !== wantedQuery) return false
  const segments = given.split('/')
  const pattern = wanted.split('/')
  return (
    segments.length === pattern.length &&
    pattern.every((part, index) => {
      const segment = segments[index] ?? ''
      return PARAM.test(part)
        ? SEGMENT.test(segment) &&
            segment !== '.' &&
            segment !== '..' &&
            !ENCODED.test(segment)
        : part === segment
    })
  )
}
