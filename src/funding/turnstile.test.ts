import { afterEach, describe, expect, it, vi } from 'vitest'

import { UNKNOWN_IP } from './sponsor-gate'
import { verifyTurnstile } from './turnstile'

function siteverify(answer: unknown, status = 200) {
  const f = vi.fn(async (_url: string, _init: RequestInit) => Response.json(answer, { status }))
  vi.stubGlobal('fetch', f)
  return f
}

const sent = (f: ReturnType<typeof siteverify>) => f.mock.calls[0]![1].body as URLSearchParams

describe('verifyTurnstile', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('sends the caller IP only when it is known', async () => {
    let f = siteverify({ success: true })
    expect(await verifyTurnstile('s', 't', '203.0.113.9')).toBe(true)
    expect(sent(f).get('remoteip')).toBe('203.0.113.9')
    expect(sent(f).get('secret')).toBe('s')
    expect(sent(f).get('response')).toBe('t')
    vi.unstubAllGlobals()
    f = siteverify({ success: true })
    expect(await verifyTurnstile('s', 't', UNKNOWN_IP)).toBe(true)
    expect(sent(f).has('remoteip')).toBe(false)
  })

  it('refuses a failed check or a failed call', async () => {
    siteverify({ success: false })
    expect(await verifyTurnstile('s', 't', UNKNOWN_IP)).toBe(false)
    vi.unstubAllGlobals()
    siteverify({ success: true }, 500)
    expect(await verifyTurnstile('s', 't', UNKNOWN_IP)).toBe(false)
  })

  it('checks the action only when one is expected', async () => {
    siteverify({ success: true, action: 'sponsor' })
    expect(await verifyTurnstile('s', 't', UNKNOWN_IP)).toBe(true)
    expect(await verifyTurnstile('s', 't', UNKNOWN_IP, 'free-credit')).toBe(false)
    expect(await verifyTurnstile('s', 't', UNKNOWN_IP, 'sponsor')).toBe(true)
  })
})
