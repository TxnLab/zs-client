import { describe, expect, it, vi } from 'vitest'

import {
  downloadFile,
  DriveApiError,
  exportFile,
  getMeta,
  getPermissionId,
  type DriveApiDeps,
} from './api.ts'

describe('every Drive request', () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
  const cases: Array<[string, (deps: DriveApiDeps) => Promise<unknown>, () => Response]> = [
    [
      'getMeta',
      (deps) => getMeta(deps, 'doc1'),
      () => json({ id: 'doc1', mimeType: 'text/plain' }),
    ],
    [
      'getPermissionId',
      (deps) => getPermissionId(deps),
      () => json({ user: { permissionId: 'p1' } }),
    ],
    [
      'exportFile',
      (deps) => exportFile(deps, 'doc1', 'text/plain', 1_000),
      () => new Response('hello', { status: 200 }),
    ],
    [
      'downloadFile',
      (deps) => downloadFile(deps, 'doc1', 'text/plain', 1_000),
      () => new Response('hello', { status: 200 }),
    ],
  ]

  it.each(cases)('%s stays out of the HTTP cache', async (_name, call, respond) => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => respond())
    await call({ token: 't', fetchImpl })
    expect(fetchImpl).toHaveBeenCalled()
    for (const [, init] of fetchImpl.mock.calls) expect(init?.cache).toBe('no-store')
  })
})

const limited = () =>
  new Response(JSON.stringify({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }), {
    status: 429,
    headers: { 'retry-after': '5' },
  })

describe('a rate limit in flight', () => {
  it('a stop during the wait ends it as aborted, at once', async () => {
    const fetchImpl = vi.fn(async () => limited())
    const controller = new AbortController()
    const pending = exportFile(
      { token: 't', fetchImpl, signal: controller.signal },
      'doc1',
      'text/plain',
      1_000,
    )
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    const started = Date.now()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' })
    await expect(pending).rejects.toBeInstanceOf(DriveApiError)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})
