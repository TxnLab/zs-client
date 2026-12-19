import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createGoogleLoader,
  GAPI_SRC,
  GIS_SRC,
  LoaderError,
  type LoaderDeps,
} from './google-loader.ts'

type Win = LoaderDeps['win']

function scripts(src?: string): HTMLScriptElement[] {
  return [...document.querySelectorAll('script')].filter((s) => !src || s.src === src)
}

afterEach(() => {
  for (const s of scripts()) s.remove()
  vi.useRealTimers()
})

describe('loading Google only on a user action', () => {
  it('importing the loader adds no script', async () => {
    await import('./google-loader.ts')
    await import('./session.ts')
    expect(scripts(GIS_SRC)).toHaveLength(0)
    expect(scripts(GAPI_SRC)).toHaveLength(0)
  })

  it('loadGis adds one script tag, once, and resolves when GIS is there', async () => {
    const win = {} as Win
    const loader = createGoogleLoader({ doc: document, win, timeoutMs: 1_000 })
    const a = loader.loadGis()
    const b = loader.loadGis()
    expect(scripts(GIS_SRC)).toHaveLength(1)
    const oauth2 = { revoke: vi.fn() }
    ;(win as { google?: unknown }).google = { accounts: { oauth2 } }
    scripts(GIS_SRC)[0].onload!(new Event('load'))
    expect(await a).toBe(oauth2)
    expect(await b).toBe(oauth2)
    expect(loader.gisReady()).toBe(oauth2)
  })

  it('a script that fails is forgotten, so the next click tries again', async () => {
    const loader = createGoogleLoader({ doc: document, win: {} as Win, timeoutMs: 1_000 })
    const first = loader.loadGis()
    scripts(GIS_SRC)[0].onerror!(new Event('error'))
    await expect(first).rejects.toEqual(new LoaderError('failed'))
    expect(scripts(GIS_SRC)).toHaveLength(0)
    void loader.loadGis().catch(() => {})
    expect(scripts(GIS_SRC)).toHaveLength(1)
  })

  it('times out, and the next click tries again', async () => {
    vi.useFakeTimers()
    const loader = createGoogleLoader({ doc: document, win: {} as Win, timeoutMs: 1_000 })
    const first = loader.loadGis()
    const done = expect(first).rejects.toEqual(new LoaderError('timeout'))
    vi.advanceTimersByTime(1_000)
    await done
    void loader.loadGis().catch(() => {})
    expect(scripts(GIS_SRC)).toHaveLength(1)
  })

  it('loadPicker loads api.js, then the picker module through gapi', async () => {
    const win = {} as Win
    const loader = createGoogleLoader({ doc: document, win, timeoutMs: 1_000 })
    const p = loader.loadPicker()
    const load = vi.fn((_n: string, o: { callback: () => void }) => o.callback())
    ;(win as { gapi?: unknown }).gapi = { load }
    scripts(GAPI_SRC)[0].onload!(new Event('load'))
    await p
    expect(load).toHaveBeenCalledWith('picker', expect.anything())
  })
})
