/**
 * The app origin a Connect key is derived for. It is part of the key's HKDF
 * input, so two spellings of one origin must canonicalize to the same bytes,
 * or the same app would get two keys and the second would strand the first's
 * funds. And it is the `targetOrigin` of the handoff, so anything the browser
 * would not match exactly against a real opener must be refused, not fixed up.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The longest origin an app may connect from, in bytes: `https://`, a host at
 * DNS's 253-character limit, and `:65535`. The funding note (./fund-note) has
 * fixed room for the origin, sized by this.
 */
export const MAX_CONNECT_ORIGIN_BYTES = 8 + 253 + 6

/**
 * The canonical origin for `input`, or null when it is not one an app may
 * connect from. Strict: `input` must already BE an origin (scheme, host,
 * optional port; no path, query, fragment or credentials). An app passes
 * `window.location.origin`, which always is; anything else is a bug or a
 * forgery, and silently trimming it would derive a key for a string the app
 * never sent.
 *
 * https only, except loopback over http, which a local dev server needs.
 */
export function canonicalConnectOrigin(input: string): string | null {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return null
  }
  const origin = url.origin
  // URL lowercases the scheme and host and drops a default port, so a
  // case-only difference is the one fix-up allowed: it names the same origin.
  if (origin.toLowerCase() !== input.toLowerCase()) return null
  if (url.protocol === 'https:') return origin
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return origin
  return null
}

/**
 * Whether a canonical origin names a machine rather than a site: `localhost`
 * and its subdomains, or any IP address. Such an origin is whatever happens to
 * be listening there, so every app that picks the same port shares its key.
 *
 * Every IP literal, not only 127.0.0.0/8: loopback has too many spellings to
 * list (`0.0.0.0`, `[::]`, `[::ffff:7f00:1]`), and a LAN address is no more a
 * site than loopback is. Best effort all the same: a DNS name that resolves to
 * this machine looks like any other site from here.
 */
export function isLocalConnectOrigin(canonicalOrigin: string): boolean {
  // A fully-qualified `localhost.` is the same host.
  const hostname = new URL(canonicalOrigin).hostname.replace(/\.$/, '')
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.startsWith('[') ||
    // URL has already rewritten every IPv4 spelling (hex, octal, a bare
    // integer) to dotted decimal.
    /^\d+(\.\d+){3}$/.test(hostname)
  )
}
