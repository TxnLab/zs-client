// Google's two scripts, loaded only when the user does something with Drive:
// Connect, Pick files, switching Drive on for a chat, or a Send that needs a
// fresh token. Never at import, boot or route load: both run in this origin,
// so a user who never touches Drive never runs a line of Google's code.
//
// One <script> per URL. A load that fails or times out is forgotten, so the
// next click tries again rather than inheriting a dead promise.

export const GIS_SRC = 'https://accounts.google.com/gsi/client'
export const GAPI_SRC = 'https://apis.google.com/js/api.js'
export const LOAD_TIMEOUT_MS = 15_000

export class LoaderError extends Error {
  constructor(readonly reason: 'timeout' | 'failed') {
    super(`google script ${reason}`)
  }
}

// The slices of Google's globals this connector touches.
export interface GoogleTokenResponse {
  access_token?: string
  expires_in?: number | string
  scope?: string
  error?: string
}
export interface GoogleOAuth2 {
  initTokenClient(config: {
    client_id: string
    scope: string
    include_granted_scopes?: boolean
    prompt?: string
    callback: (response: GoogleTokenResponse) => void
    error_callback?: (error: { type?: string }) => void
  }): { requestAccessToken(overrides?: { prompt?: string }): void }
  hasGrantedAllScopes(response: GoogleTokenResponse, scope: string): boolean
  revoke(token: string, done?: (result: { successful?: boolean }) => void): void
}
interface GoogleGlobal {
  accounts?: { oauth2?: GoogleOAuth2 }
  picker?: unknown
}
interface GapiGlobal {
  load(
    name: string,
    opts: {
      callback: () => void
      onerror: () => void
      timeout: number
      ontimeout: () => void
    },
  ): void
}

type Win = Window & { google?: GoogleGlobal; gapi?: GapiGlobal }

export interface LoaderDeps {
  doc: Document
  win: Win
  timeoutMs: number
}

const defaults = (): LoaderDeps => ({
  doc: document,
  win: window as Win,
  timeoutMs: LOAD_TIMEOUT_MS,
})

export function createGoogleLoader(deps: LoaderDeps = defaults()) {
  const scripts = new Map<string, Promise<void>>()
  let picker: Promise<void> | null = null

  function inject(src: string): Promise<void> {
    const pending = scripts.get(src)
    if (pending) return pending
    const run = new Promise<void>((resolve, reject) => {
      const el = deps.doc.createElement('script')
      el.src = src
      el.async = true
      const timer = setTimeout(() => {
        el.remove()
        reject(new LoaderError('timeout'))
      }, deps.timeoutMs)
      el.onload = () => {
        clearTimeout(timer)
        resolve()
      }
      el.onerror = () => {
        clearTimeout(timer)
        el.remove()
        reject(new LoaderError('failed'))
      }
      deps.doc.head.appendChild(el)
    })
    scripts.set(src, run)
    run.catch(() => {
      if (scripts.get(src) === run) scripts.delete(src)
    })
    return run
  }

  function gisReady(): GoogleOAuth2 | null {
    return deps.win.google?.accounts?.oauth2 ?? null
  }

  async function loadGis(): Promise<GoogleOAuth2> {
    const ready = gisReady()
    if (ready) return ready
    await inject(GIS_SRC)
    const loaded = gisReady()
    if (!loaded) throw new LoaderError('failed')
    return loaded
  }

  function loadPicker(): Promise<void> {
    if (deps.win.google?.picker) return Promise.resolve()
    picker ??= (async () => {
      await inject(GAPI_SRC)
      const gapi = deps.win.gapi
      if (!gapi) throw new LoaderError('failed')
      await new Promise<void>((resolve, reject) =>
        gapi.load('picker', {
          callback: resolve,
          onerror: () => reject(new LoaderError('failed')),
          timeout: deps.timeoutMs,
          ontimeout: () => reject(new LoaderError('timeout')),
        }),
      )
    })()
    const run = picker
    run.catch(() => {
      if (picker === run) picker = null
    })
    return run
  }

  return { loadGis, loadPicker, gisReady }
}

let shared: ReturnType<typeof createGoogleLoader> | null = null
function loader() {
  shared ??= createGoogleLoader()
  return shared
}

export const loadGis = () => loader().loadGis()
export const loadPicker = () => loader().loadPicker()
/** GIS already in the page: a token request can then run inside the click itself. */
export const gisReady = () => loader().gisReady()
