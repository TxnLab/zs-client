import { describe, expect, it, vi } from 'vitest'

import type { ConnectorsKey } from '../codec-store.ts'
import type { DriveToken } from './gis.ts'
import { DRIVE_READ_CHARS, GOOGLE_DOC, GOOGLE_SHEET, GOOGLE_SLIDES } from './read.ts'
import {
  createDriveRuntime,
  DRIVE_TOOLS,
  META_STALE_MS,
  NOT_PICKED_TEXT,
  OTHER_ACCOUNT_TEXT,
  type DriveRuntimeDeps,
} from './runtime.ts'
import type { DriveRecord, PickedFile } from './store.ts'

const KEY = { credentialId: 'cred', codec: {} } as unknown as ConnectorsKey
const NOW = 1_800_000_000_000
const TOKEN = 'ya29.drive-token'
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
// Google's own message: vendor text that must never reach the model.
const GOOGLE_SAYS = 'SENTINEL-google-message-do-not-forward'

function file(id: string, mimeType: string, over: Partial<PickedFile> = {}): PickedFile {
  return {
    id,
    name: `File ${id}`,
    mimeType,
    modifiedTime: '2026-09-24T10:00:00.000Z',
    size: null,
    pickedBy: 'me',
    ...over,
  }
}

function record(over: Partial<DriveRecord> = {}): DriveRecord {
  return {
    vendorId: 'drive',
    accessToken: TOKEN,
    expiresAt: NOW + 30 * 60_000,
    permissionId: 'me',
    picked: [
      file('doc1', GOOGLE_DOC),
      file('sheet1', GOOGLE_SHEET),
      file('slides1', GOOGLE_SLIDES),
      file('pdf1', 'application/pdf', { size: 2048 }),
      file('docx1', DOCX, { size: 4096 }),
      file('png1', 'image/png', { size: 100 }),
    ],
    savedAt: 0,
    ...over,
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function withRetryAfter(res: Response, value: string): Response {
  res.headers.set('Retry-After', value)
  return res
}

function googleError(status: number, reason: string) {
  return json(
    { error: { code: status, message: GOOGLE_SAYS, errors: [{ reason, message: GOOGLE_SAYS }] } },
    status,
  )
}

interface Drive {
  meta: Record<
    string,
    Partial<{ name: string; mimeType: string; modifiedTime: string; size: string }>
  >
  bodies: Record<string, string>
  fail: Record<string, () => Response>
}

function setup(
  opts: {
    record?: DriveRecord | null
    drive?: Partial<Drive>
    deps?: Partial<DriveRuntimeDeps>
  } = {},
) {
  let rec: DriveRecord | null = opts.record === undefined ? record() : opts.record
  let now = NOW
  const drive: Drive = { meta: {}, bodies: {}, fail: {}, ...opts.drive }
  const fetchImpl = vi.fn(async (url: string, _init?: RequestInit) => {
    const u = new URL(url)
    const m = /\/files\/([^/]+)(\/export)?$/.exec(u.pathname)
    if (!m) return json({}, 404)
    const id = decodeURIComponent(m[1])
    const kind = m[2] ? 'export' : u.searchParams.get('alt') === 'media' ? 'media' : 'meta'
    const failure = drive.fail[`${kind}:${id}`] ?? drive.fail[id]
    if (failure) return failure()
    if (kind === 'meta') {
      const f = rec?.picked.find((p) => p.id === id)
      return json({
        id,
        name: f?.name,
        mimeType: f?.mimeType,
        modifiedTime: f?.modifiedTime,
        ...(f?.size != null ? { size: String(f.size) } : {}),
        ...drive.meta[id],
      })
    }
    return new Response(drive.bodies[id] ?? `body of ${id}`)
  })
  const updateMeta = vi.fn(async (_key: ConnectorsKey, _metas: unknown[]) => undefined)
  const extract = vi.fn(async (blob: Blob, _mime: string) => `extracted: ${await blob.text()}`)
  const deps: DriveRuntimeDeps = {
    key: () => KEY,
    configured: () => true,
    load: async () => rec,
    updateMeta,
    pendingToken: () => null,
    extract,
    fetchImpl,
    now: () => now,
    ...opts.deps,
  }
  const runtime = createDriveRuntime(deps)
  return {
    runtime,
    fetchImpl,
    updateMeta,
    extract,
    setRecord: (r: DriveRecord | null) => (rec = r),
    advance: (ms: number) => (now += ms),
    call: (tool: string, args: Record<string, unknown>) =>
      runtime.callTool('drive', tool, args, { timeoutMs: 5_000 }),
  }
}

function textOf(res: Awaited<ReturnType<ReturnType<typeof setup>['call']>>): string {
  if (!res.ok) throw new Error(`failed: ${res.failure}`)
  const block = res.value.content[0] as { text: string }
  return block.text
}

// The refusal leads with our text; the picked ids follow it.
const NOT_PICKED = new RegExp(`^${NOT_PICKED_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)

const urls = (f: ReturnType<typeof setup>['fetchImpl']) => f.mock.calls.map((c) => String(c[0]))

describe('the picked set is the whole readable set', () => {
  it("names the readable picked files' ids in the refusal, so a guessed id can be corrected", async () => {
    const t = setup({
      record: record({
        permissionId: 'me',
        picked: [
          file('d1', GOOGLE_DOC, { name: 'Q4 memo' }),
          file('theirs', GOOGLE_DOC, { name: 'Other account', pickedBy: 'someone' }),
        ],
      }),
    })
    const out = textOf(await t.call('read', { id: 'q4-memo' }))
    expect(out).toMatch(NOT_PICKED)
    const ids = JSON.parse(out.slice(out.indexOf('['))) as Array<{ id: string; name: string }>
    expect(ids).toEqual([{ id: 'd1', name: 'Q4 memo' }])
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('says only the refusal when nothing picked is readable', async () => {
    const t = setup({ record: record({ picked: [] }) })
    expect(textOf(await t.call('read', { id: 'x' }))).toBe(NOT_PICKED_TEXT)
  })

  it('refuses an unpicked id before anything reaches Google', async () => {
    const t = setup()
    const res = await t.call('read', { id: 'someone-elses-file' })
    expect(res.ok && res.value.isError).toBe(true)
    expect(textOf(res)).toMatch(NOT_PICKED)
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('refuses an unpicked id even with no usable token (the gate comes first)', async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }) })
    expect(textOf(await t.call('read', { id: 'nope' }))).toMatch(NOT_PICKED)
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('refuses a file picked with another Google account, without a request', async () => {
    const t = setup({
      record: record({
        permissionId: 'me-now',
        picked: [file('old', GOOGLE_DOC, { pickedBy: 'me-before' })],
      }),
    })
    const res = await t.call('read', { id: 'old' })
    expect(textOf(res)).toBe(OTHER_ACCOUNT_TEXT)
    expect(res.ok && res.value.isError).toBe(true)
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('refuses another account’s file before the token check, even with a renewal under way', async () => {
    const pendingToken = vi.fn(() => Promise.resolve(null))
    const t = setup({
      record: record({
        expiresAt: NOW - 1,
        permissionId: 'me-now',
        picked: [file('old', GOOGLE_DOC, { pickedBy: 'me-before' })],
      }),
      deps: { pendingToken },
    })
    expect(textOf(await t.call('read', { id: 'old' }))).toBe(OTHER_ACCOUNT_TEXT)
    expect(pendingToken).not.toHaveBeenCalled()
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('matches the id exactly: part of a picked id is not picked', async () => {
    const t = setup()
    for (const id of ['doc', 'oc1', 'DOC1']) {
      expect(textOf(await t.call('read', { id }))).toMatch(NOT_PICKED)
    }
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('reads a file whose picker is unknown (picked before the account was)', async () => {
    const t = setup({
      record: record({ permissionId: 'me', picked: [file('d', GOOGLE_DOC, { pickedBy: null })] }),
    })
    expect(textOf(await t.call('read', { id: 'd' }))).toContain('File: File d')
  })

  it('a removed file is no longer readable', async () => {
    const t = setup()
    expect(textOf(await t.call('read', { id: 'doc1' }))).toContain('body of doc1')
    t.setRecord(record({ picked: record().picked.filter((p) => p.id !== 'doc1') }))
    t.fetchImpl.mockClear()
    expect(textOf(await t.call('read', { id: 'doc1' }))).toMatch(NOT_PICKED)
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })
})

describe('reading each kind of file', () => {
  it('exports a Google Doc as plain text', async () => {
    const t = setup({ drive: { bodies: { doc1: 'Q4 plan\nHire two' } } })
    const out = textOf(await t.call('read', { id: 'doc1' }))
    expect(urls(t.fetchImpl)[1]).toBe(
      'https://www.googleapis.com/drive/v3/files/doc1/export?mimeType=text%2Fplain',
    )
    expect(out).toContain('Type: Google Doc')
    expect(out).toContain('Lines: 1–2 of 2')
    expect(out).toContain('Q4 plan\nHire two')
    expect(t.extract).not.toHaveBeenCalled()
  })

  it('exports a Sheet as CSV and says only the first sheet came', async () => {
    const t = setup({ drive: { bodies: { sheet1: 'a,b\n1,2' } } })
    const out = textOf(await t.call('read', { id: 'sheet1' }))
    expect(urls(t.fetchImpl)[1]).toContain('/files/sheet1/export?mimeType=text%2Fcsv')
    expect(out).toContain('first sheet only')
  })

  it('exports Slides as plain text', async () => {
    const t = setup()
    await t.call('read', { id: 'slides1' })
    expect(urls(t.fetchImpl)[1]).toContain('/files/slides1/export?mimeType=text%2Fplain')
  })

  it('downloads a PDF and a Word file and extracts them like attachments', async () => {
    const t = setup()
    expect(textOf(await t.call('read', { id: 'pdf1' }))).toContain('extracted: body of pdf1')
    expect(urls(t.fetchImpl)[1]).toContain('/files/pdf1?alt=media')
    expect(t.extract.mock.calls[0][1]).toBe('application/pdf')
    await t.call('read', { id: 'docx1' })
    expect(t.extract.mock.calls[1][1]).toBe(DOCX)
  })

  it('says a type it cannot read, without downloading it', async () => {
    const t = setup()
    const res = await t.call('read', { id: 'png1' })
    expect(res.ok && res.value.isError).toBe(true)
    expect(textOf(res)).toContain("can't be read as text")
    expect(urls(t.fetchImpl)).toHaveLength(1) // metadata only
  })

  it('refuses a stored file over the size guard before downloading it', async () => {
    const t = setup({ drive: { meta: { pdf1: { size: String(21 * 1024 * 1024) } } } })
    const res = await t.call('read', { id: 'pdf1' })
    expect(textOf(res)).toContain('too large')
    expect(urls(t.fetchImpl).some((u) => u.includes('alt=media'))).toBe(false)
  })

  it('reports a file whose text could not be extracted in its own words', async () => {
    const t = setup({ deps: { extract: async () => Promise.reject(new Error(GOOGLE_SAYS)) } })
    const res = await t.call('read', { id: 'pdf1' })
    expect(textOf(res)).toContain("couldn't be extracted")
    expect(textOf(res)).not.toContain(GOOGLE_SAYS)
  })
})

describe('line ranges and truncation', () => {
  const long = Array.from({ length: 2000 }, (_, i) => `line ${i + 1} of the memo`).join('\n')

  it('reads a range by stable line numbers', async () => {
    const t = setup({ drive: { bodies: { doc1: long } } })
    const out = textOf(await t.call('read', { id: 'doc1', startLine: 100, endLine: 102 }))
    expect(out).toContain('Lines: 100–102 of 2000')
    expect(out).toMatch(/\n\nline 100 of the memo\nline 101 of the memo\nline 102 of the memo$/)
  })

  it('cuts a long file at a line boundary and names the next line', async () => {
    const t = setup({ drive: { bodies: { doc1: long } } })
    const out = textOf(await t.call('read', { id: 'doc1' }))
    const m =
      /\[This is only part of the file: lines 1–(\d+) of 2000\. Call drive__read with startLine (\d+) to read the rest, or say in your answer which lines you read\.\]$/.exec(
        out,
      )
    expect(m).not.toBeNull()
    expect(Number(m![2])).toBe(Number(m![1]) + 1)
    expect(out.length).toBeLessThanOrEqual(DRIVE_READ_CHARS)
    // The last shown line is whole.
    expect(out).toContain(`line ${m![1]} of the memo\n\n[This is only part`)
  })

  // The turn budget's allowance sets how much one read shows (read-window.ts).
  it('shows as much of a long file as the call is allowed', async () => {
    const t = setup({ drive: { bodies: { doc1: long } } })
    const shown = async (maxChars?: number) => {
      const out = textOf(
        await t.runtime.callTool('drive', 'read', { id: 'doc1' }, { timeoutMs: 5_000, maxChars }),
      )
      expect(out.length).toBeLessThanOrEqual(maxChars ?? DRIVE_READ_CHARS)
      return Number(/\[This is only part of the file: lines 1–(\d+) of 2000/.exec(out)![1])
    }
    const today = await shown()
    expect(await shown(12_000)).toBe(today)
    expect(await shown(40_000)).toBeGreaterThan(today * 3)
  })

  it('reads on from the named line without downloading again', async () => {
    const t = setup({ drive: { bodies: { doc1: long } } })
    const first = textOf(await t.call('read', { id: 'doc1' }))
    const next = Number(/startLine (\d+)/.exec(first)![1])
    const second = textOf(await t.call('read', { id: 'doc1', startLine: next }))
    expect(second).toContain(`Lines: ${next}–`)
    expect(urls(t.fetchImpl).filter((u) => u.includes('/export'))).toHaveLength(1)
  })

  it('says a range outside the file, with its line count', async () => {
    const t = setup({ drive: { bodies: { doc1: 'a\nb\nc' } } })
    const res = await t.call('read', { id: 'doc1', startLine: 9 })
    expect(res.ok && res.value.isError).toBe(true)
    expect(textOf(res)).toContain('which has 3 lines')
  })

  it('refuses a line number that is not a whole number', async () => {
    const t = setup()
    const res = await t.call('read', { id: 'doc1', startLine: 1.5 })
    expect(textOf(res)).toContain('whole line numbers')
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })
})

describe("Google's errors, in our words", () => {
  const cases: Array<[string, () => Response, { failure?: string; text?: RegExp }]> = [
    ['401', () => googleError(401, 'authError'), { failure: 'reauthorize' }],
    [
      '403 insufficientScopes',
      () => googleError(403, 'insufficientScopes'),
      { failure: 'reauthorize' },
    ],
    ['404', () => googleError(404, 'notFound'), { text: /no longer lets this app open/ }],
    [
      '403 appNotAuthorizedToFile',
      () => googleError(403, 'appNotAuthorizedToFile'),
      { text: /no longer lets this app open/ },
    ],
    ['403 domainPolicy', () => googleError(403, 'domainPolicy'), { text: /administrator/ }],
    [
      '403 exportSizeLimitExceeded',
      () => googleError(403, 'exportSizeLimitExceeded'),
      { text: /too large/ },
    ],
    [
      '403 fileNotDownloadable',
      () => googleError(403, 'fileNotDownloadable'),
      { text: /doesn't allow/ },
    ],
    // Retry-After 0: the one retry runs at once, and meets the same answer.
    [
      '403 rateLimitExceeded',
      () => withRetryAfter(googleError(403, 'rateLimitExceeded'), '0'),
      { failure: 'rate-limited' },
    ],
    [
      '403 userRateLimitExceeded',
      () => withRetryAfter(googleError(403, 'userRateLimitExceeded'), '0'),
      { failure: 'rate-limited' },
    ],
    [
      '429',
      () => withRetryAfter(googleError(429, 'rateLimitExceeded'), '0'),
      { failure: 'rate-limited' },
    ],
    ['500', () => new Response(GOOGLE_SAYS, { status: 500 }), { failure: 'vendor-error' }],
  ]
  for (const [name, respond, want] of cases) {
    it(`${name} → ${want.failure ?? 'our text'}, never Google's message`, async () => {
      const t = setup({ drive: { fail: { 'export:doc1': respond } } })
      const res = await t.call('read', { id: 'doc1' })
      expect(JSON.stringify(res)).not.toContain(GOOGLE_SAYS)
      if (want.failure === 'rate-limited') {
        expect(res).toEqual({ ok: false, failure: 'rate-limited', retryAfterSec: 0 })
      } else if (want.failure) expect(res).toEqual({ ok: false, failure: want.failure })
      else {
        expect(res.ok && res.value.isError).toBe(true)
        expect(textOf(res)).toMatch(want.text!)
      }
    })
  }

  // One retry after a rate limit, never a loop.
  it('retries a rate-limited export once, and reads it when the retry succeeds', async () => {
    let limited = 1
    const t = setup({
      drive: {
        fail: {
          'export:doc1': () => {
            if (limited-- > 0) return withRetryAfter(googleError(429, 'rateLimitExceeded'), '0')
            return new Response('the memo')
          },
        },
      },
    })
    const res = await t.call('read', { id: 'doc1' })
    expect(res.ok && !res.value.isError).toBe(true)
    expect(textOf(res)).toContain('the memo')
    const exports = t.fetchImpl.mock.calls.filter(([url]) => String(url).includes('/export'))
    expect(exports).toHaveLength(2)
  })

  it('a rate limit that stays is one failure after one retry', async () => {
    const t = setup({
      drive: {
        fail: { 'export:doc1': () => withRetryAfter(googleError(429, 'rateLimitExceeded'), '0') },
      },
    })
    await t.call('read', { id: 'doc1' })
    const exports = t.fetchImpl.mock.calls.filter(([url]) => String(url).includes('/export'))
    expect(exports).toHaveLength(2)
  })

  // A read makes two requests (metadata, then the export): it still waits once.
  it('a read waits out one rate limit, whichever of its requests meets it', async () => {
    const t = setup({
      drive: {
        fail: {
          'meta:doc1': (() => {
            let n = 1
            return () =>
              n-- > 0
                ? withRetryAfter(googleError(429, 'rateLimitExceeded'), '0')
                : json({ id: 'doc1', name: 'Memo', mimeType: GOOGLE_DOC })
          })(),
          'export:doc1': () => withRetryAfter(googleError(429, 'rateLimitExceeded'), '0'),
        },
      },
    })
    expect(await t.call('read', { id: 'doc1' })).toMatchObject({
      ok: false,
      failure: 'rate-limited',
    })
    const exports = t.fetchImpl.mock.calls.filter(([url]) => String(url).includes('/export'))
    expect(exports).toHaveLength(1)
  })

  it('a list stops refreshing when Drive is limiting, and lists what is stored', async () => {
    const limited = vi.fn(async () => withRetryAfter(googleError(429, 'rateLimitExceeded'), '0'))
    const t = setup({ deps: { fetchImpl: limited } })
    const picked = record().picked.length
    const res = await t.call('list', {})
    expect(res.ok && !res.value.isError).toBe(true)
    expect(textOf(res)).toContain(`The user picked ${picked} Google Drive files`)
    // The requests already in flight (4 at a time) and the call's one retry;
    // after that, no file is asked about again.
    expect(limited.mock.calls.length).toBeLessThanOrEqual(5)
    expect(limited.mock.calls.length).toBeLessThan(picked * 2)
  })

  it('a stop during the wait ends the call as aborted, at once', async () => {
    const t = setup({
      drive: {
        fail: { 'export:doc1': () => withRetryAfter(googleError(429, 'rateLimitExceeded'), '5') },
      },
    })
    const controller = new AbortController()
    const pending = t.runtime.callTool(
      'drive',
      'read',
      { id: 'doc1' },
      { signal: controller.signal, timeoutMs: 60_000 },
    )
    await vi.waitFor(() =>
      expect(t.fetchImpl.mock.calls.some(([url]) => String(url).includes('/export'))).toBe(true),
    )
    const started = Date.now()
    controller.abort()
    expect(await pending).toEqual({ ok: false, failure: 'aborted' })
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('a server error is not retried', async () => {
    const t = setup({
      drive: { fail: { 'export:doc1': () => new Response('x', { status: 500 }) } },
    })
    expect(await t.call('read', { id: 'doc1' })).toEqual({ ok: false, failure: 'vendor-error' })
    const exports = t.fetchImpl.mock.calls.filter(([url]) => String(url).includes('/export'))
    expect(exports).toHaveLength(1)
  })

  it('a long Retry-After is not waited out', async () => {
    const t = setup({
      drive: {
        fail: { 'export:doc1': () => withRetryAfter(googleError(429, 'rateLimitExceeded'), '120') },
      },
    })
    expect(await t.call('read', { id: 'doc1' })).toEqual({
      ok: false,
      failure: 'rate-limited',
      retryAfterSec: 120,
    })
    const exports = t.fetchImpl.mock.calls.filter(([url]) => String(url).includes('/export'))
    expect(exports).toHaveLength(1)
  })

  it('a network failure is `network`', async () => {
    const t = setup({
      deps: { fetchImpl: vi.fn(async () => Promise.reject(new TypeError('offline'))) },
    })
    expect(await t.call('read', { id: 'doc1' })).toEqual({ ok: false, failure: 'network' })
  })

  it('an export past the byte cap is refused mid-stream', async () => {
    const big = 'x'.repeat(11 * 1024 * 1024)
    const t = setup({ drive: { bodies: { doc1: big } } })
    const res = await t.call('read', { id: 'doc1' })
    expect(textOf(res)).toContain('too large')
  })
})

describe('the token', () => {
  it('an expired token with no renewal under way → reauthorize, and nothing is sent', async () => {
    const t = setup({ record: record({ expiresAt: NOW + 30_000 }) })
    expect(await t.call('read', { id: 'doc1' })).toEqual({ ok: false, failure: 'reauthorize' })
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('waits for a renewal under way and reads with the new token', async () => {
    let resolve!: (t: DriveToken | null) => void
    const pending = new Promise<DriveToken | null>((r) => (resolve = r))
    const t = setup({
      record: record({ accessToken: 'stale', expiresAt: NOW - 1 }),
      deps: { pendingToken: () => pending },
    })
    const reading = t.call('read', { id: 'doc1' })
    await Promise.resolve()
    expect(t.fetchImpl).not.toHaveBeenCalled()
    t.setRecord(record({ accessToken: 'renewed', expiresAt: NOW + 3_600_000 }))
    resolve({ accessToken: 'renewed', expiresAt: NOW + 3_600_000 })
    expect(textOf(await reading)).toContain('body of doc1')
    const auth = new Headers(t.fetchImpl.mock.calls[0][1]?.headers).get('Authorization')
    expect(auth).toBe('Bearer renewed')
  })

  it('a token with exactly a minute left is not presented', async () => {
    const t = setup({ record: record({ expiresAt: NOW + 60_000 }) })
    expect(await t.call('read', { id: 'doc1' })).toEqual({ ok: false, failure: 'reauthorize' })
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('an expiry with no token is not a token', async () => {
    const t = setup({ record: record({ accessToken: null }) })
    expect(await t.call('read', { id: 'doc1' })).toEqual({ ok: false, failure: 'reauthorize' })
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('reads the record again only once the renewal settles', async () => {
    let resolve!: (t: DriveToken | null) => void
    const pending = new Promise<DriveToken | null>((r) => (resolve = r))
    const t = setup({
      record: record({ accessToken: 'stale', expiresAt: NOW - 1 }),
      deps: { pendingToken: () => pending },
    })
    let settled = false
    const reading = t.call('read', { id: 'doc1' }).finally(() => (settled = true))
    await new Promise((r) => setTimeout(r, 0))
    expect(settled).toBe(false)
    t.setRecord(record({ accessToken: 'renewed', expiresAt: NOW + 3_600_000 }))
    resolve({ accessToken: 'renewed', expiresAt: NOW + 3_600_000 })
    expect(textOf(await reading)).toContain('body of doc1')
  })

  it('a renewal that never settles is bounded by the call: timeout, or aborted', async () => {
    const never = new Promise<DriveToken | null>(() => {})
    const t = setup({
      record: record({ expiresAt: NOW - 1 }),
      deps: { pendingToken: () => never },
    })
    expect(await t.runtime.callTool('drive', 'read', { id: 'doc1' }, { timeoutMs: 5 })).toEqual({
      ok: false,
      failure: 'timeout',
    })
    const ctl = new AbortController()
    const aborted = t.runtime.callTool('drive', 'read', { id: 'doc1' }, { signal: ctl.signal })
    await new Promise((r) => setTimeout(r, 0))
    ctl.abort()
    expect(await aborted).toEqual({ ok: false, failure: 'aborted' })
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('a renewal that fails → reauthorize', async () => {
    const t = setup({
      record: record({ expiresAt: NOW - 1 }),
      deps: { pendingToken: () => Promise.resolve(null) },
    })
    expect(await t.call('read', { id: 'doc1' })).toEqual({ ok: false, failure: 'reauthorize' })
  })

  it('offers its tools with an expired token (Send may be renewing it)', async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }) })
    const res = await t.runtime.listTools('drive')
    expect(res).toEqual({ ok: true, value: [...DRIVE_TOOLS] })
  })

  it('offers nothing when not connected or not configured', async () => {
    expect(await setup({ record: null }).runtime.listTools('drive')).toEqual({
      ok: false,
      failure: 'disconnected',
    })
    expect(await setup({ deps: { configured: () => false } }).runtime.listTools('drive')).toEqual({
      ok: false,
      failure: 'disconnected',
    })
  })
})

describe('drive__list', () => {
  it('lists the picked files with our fields and constructed links', async () => {
    const t = setup()
    const out = textOf(await t.call('list', {}))
    expect(out).toContain('The user picked 6 Google Drive files')
    const entries = JSON.parse(out.slice(out.indexOf('\n') + 1)) as Array<Record<string, unknown>>
    expect(entries[0]).toMatchObject({
      id: 'doc1',
      name: 'File doc1',
      type: 'Google Doc',
      url: 'https://docs.google.com/document/d/doc1/edit',
    })
    expect(entries[3]).toMatchObject({
      type: 'PDF',
      size: 2048,
      url: 'https://drive.google.com/file/d/pdf1/view',
    })
  })

  it('filters by name, case-insensitively', async () => {
    const t = setup({
      record: record({
        picked: [
          file('a', GOOGLE_DOC, { name: 'Q4 Planning' }),
          file('b', GOOGLE_DOC, { name: 'Hiring' }),
        ],
      }),
    })
    const out = textOf(await t.call('list', { query: 'planning' }))
    expect(out).toContain('"Q4 Planning"')
    expect(out).not.toContain('Hiring"')
  })

  it('refreshes metadata only when older than five minutes', async () => {
    const t = setup()
    await t.call('list', {})
    expect(t.fetchImpl).toHaveBeenCalledTimes(6)
    t.fetchImpl.mockClear()
    t.advance(META_STALE_MS - 1)
    await t.call('list', {})
    expect(t.fetchImpl).not.toHaveBeenCalled()
    t.advance(2)
    await t.call('list', {})
    expect(t.fetchImpl).toHaveBeenCalledTimes(6)
  })

  it("a read's metadata counts: only the other files go stale together", async () => {
    const t = setup()
    await t.call('list', {})
    t.advance(META_STALE_MS - 1_000)
    await t.call('read', { id: 'doc1' })
    t.fetchImpl.mockClear()
    t.advance(2_000)
    await t.call('list', {})
    expect(urls(t.fetchImpl).some((u) => u.includes('/files/doc1?'))).toBe(false)
    expect(t.fetchImpl).toHaveBeenCalledTimes(5)
  })

  it('writes back only metadata that changed', async () => {
    const t = setup({ drive: { meta: { doc1: { name: 'Renamed memo' } } } })
    await t.call('list', {})
    expect(t.updateMeta).toHaveBeenCalledTimes(1)
    expect(t.updateMeta.mock.calls[0][1]).toEqual([
      expect.objectContaining({ id: 'doc1', name: 'Renamed memo' }),
    ])
  })

  it('marks a file Google no longer serves, and one picked with another account', async () => {
    const t = setup({
      record: record({
        permissionId: 'me',
        picked: [file('gone', GOOGLE_DOC), file('theirs', GOOGLE_DOC, { pickedBy: 'other' })],
      }),
      drive: { fail: { gone: () => googleError(404, 'notFound') } },
    })
    const out = textOf(await t.call('list', {}))
    expect(out).toContain('"status": "no longer accessible"')
    expect(out).toContain('"status": "picked with a different Google account"')
    // The other account's file isn't even asked about.
    expect(urls(t.fetchImpl).some((u) => u.includes('theirs'))).toBe(false)
  })

  it('an auth failure while refreshing → reauthorize', async () => {
    const t = setup({ drive: { fail: { doc1: () => googleError(401, 'authError') } } })
    expect(await t.call('list', {})).toEqual({ ok: false, failure: 'reauthorize' })
  })

  it('an empty picked set says so without asking Google', async () => {
    const t = setup({ record: record({ picked: [] }) })
    expect(textOf(await t.call('list', {}))).toContain("hasn't picked any Google Drive files")
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })

  it('a fresh list makes no request even with an expired token', async () => {
    const t = setup()
    await t.call('list', {})
    t.setRecord(record({ expiresAt: NOW - 1 }))
    t.fetchImpl.mockClear()
    expect(textOf(await t.call('list', {}))).toContain('File doc1')
    expect(t.fetchImpl).not.toHaveBeenCalled()
  })
})

it('reset forgets refresh times and cached text', async () => {
  const t = setup()
  await t.call('list', {})
  await t.call('read', { id: 'doc1' })
  t.runtime.reset('drive')
  t.fetchImpl.mockClear()
  await t.call('read', { id: 'doc1' })
  expect(urls(t.fetchImpl).some((u) => u.includes('/export'))).toBe(true)
})
