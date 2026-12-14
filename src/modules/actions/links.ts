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
