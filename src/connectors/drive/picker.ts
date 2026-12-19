// Google's Picker, the only way a file enters the readable set. It renders in
// an iframe on docs.google.com over our page (no popup, so no user gesture is
// needed once a token is in hand), and with drive.file each file the user
// picks there is granted to this Cloud project — which is why `setAppId` is
// not optional: without it the Picker still returns ids, no grant is recorded,
// and every later read 404s.

import type { DriveConfig } from './config.ts'
import { PICKABLE_MIME_TYPES } from './read.ts'

export interface PickedDoc {
  id: string
  name: string
  mimeType: string
  modifiedTime: string | null
  size: number | null
}

// The slice of `google.picker` used here.
interface PickerBuilderLike {
  addView(view: unknown): PickerBuilderLike
  enableFeature(feature: unknown): PickerBuilderLike
  setOAuthToken(token: string): PickerBuilderLike
  setDeveloperKey(key: string): PickerBuilderLike
  setAppId(id: string): PickerBuilderLike
  setOrigin(origin: string): PickerBuilderLike
  setTitle(title: string): PickerBuilderLike
  setCallback(cb: (data: Record<string, unknown>) => void): PickerBuilderLike
  build(): { setVisible(on: boolean): void; dispose(): void }
}
export interface PickerApi {
  PickerBuilder: new () => PickerBuilderLike
  DocsView: new (viewId?: unknown) => {
    setIncludeFolders(on: boolean): unknown
    setSelectFolderEnabled(on: boolean): unknown
    setMimeTypes(types: string): unknown
    setMode(mode: unknown): unknown
  }
  ViewId: { DOCS: unknown }
  DocsViewMode?: { LIST: unknown }
  Feature: { MULTISELECT_ENABLED: unknown }
  Action: { PICKED: string; CANCEL: string; LOADED?: string }
}

// Google draws the Picker's backdrop in our document (the white panel is its
// iframe, out of reach), as a light wash that reads as a glare over the dark
// UI. Ours instead, with the 4px blur. At 60%, the search modal's scrim, not
// our dialogs' 80%: around a bright white panel, 80% reads as a black void, as
// if the page had been left. Google's class names are undocumented; if they
// change, the backdrop falls back to Google's own and nothing breaks.
//
// `pointer-events: auto` because Google appends both to <body>, which an open
// Radix modal makes inert: without it they inherit `none`, and every click
// passes through the Picker to whatever is underneath. Settings steps aside
// before the Picker opens (session.ts); this covers its closing moment.
//
// Injected here, not in styles.css, so a build without connectors carries
// none of it.
const OVERLAY_STYLE_ID = 'zs-drive-picker-overlay'
export const CLOSE_ID = 'zs-drive-picker-close'
export const HELP_ID = 'zs-drive-picker-help'
export const OVERLAY_CSS = `.picker-dialog-bg {
  background-color: rgb(0 0 0 / 0.6) !important;
  opacity: 1 !important;
  pointer-events: auto !important;
}
.picker-dialog {
  pointer-events: auto !important;
}
@supports (backdrop-filter: blur(4px)) {
  .picker-dialog-bg {
    backdrop-filter: blur(4px);
  }
}
#${CLOSE_ID} {
  position: fixed;
  top: max(16px, env(safe-area-inset-top));
  right: max(16px, env(safe-area-inset-right));
  z-index: 2147483000;
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding: 0 14px 0 10px;
  border: 1px solid var(--border);
  border-radius: 9999px;
  background: var(--popover);
  color: var(--popover-foreground);
  font: 500 14px/1 var(--font-sans);
  cursor: pointer;
}
#${CLOSE_ID}:hover {
  background: var(--accent);
}
#${CLOSE_ID}:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
#${HELP_ID} {
  position: fixed;
  top: calc(max(16px, env(safe-area-inset-top)) + 52px);
  right: max(16px, env(safe-area-inset-right));
  z-index: 2147483000;
  pointer-events: auto;
  box-sizing: border-box;
  display: flex;
  gap: 12px;
  width: min(380px, calc(100vw - 32px));
  padding: 16px 20px 16px 16px;
  border: 1px solid var(--border);
  border-radius: 20px;
  background: var(--popover);
  color: var(--muted-foreground);
  font: 400 13.5px/1.55 var(--font-sans);
  box-shadow: 0 10px 30px rgb(0 0 0 / 0.3);
  animation: zs-help-in 200ms cubic-bezier(0.215, 0.61, 0.355, 1) both;
}
/* In from just under Close, as the app's menus open off their trigger. */
@keyframes zs-help-in {
  from {
    opacity: 0;
    transform: translateY(-8px);
  }
}
@media (prefers-reduced-motion: reduce) {
  #${HELP_ID} {
    animation-name: zs-help-fade;
  }
  @keyframes zs-help-fade {
    from {
      opacity: 0;
    }
  }
}
#${HELP_ID} > svg {
  flex-shrink: 0;
  margin-top: 2px;
}
#${HELP_ID} > div {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
}
#${HELP_ID} p {
  margin: 0;
}
#${HELP_ID} .zs-help-title {
  color: var(--popover-foreground);
  font-size: 14.5px;
  font-weight: 500;
}
#${HELP_ID} .zs-help-path {
  color: var(--popover-foreground);
}
}`

export function styleBackdrop(doc: Document = document): void {
  if (doc.getElementById(OVERLAY_STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = OVERLAY_STYLE_ID
  style.textContent = OVERLAY_CSS
  doc.head.appendChild(style)
}

export function pickerApi(): PickerApi | null {
  return (window as Window & { google?: { picker?: PickerApi } }).google?.picker ?? null
}

function docOf(raw: unknown): PickedDoc | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Record<string, unknown>
  if (typeof d.id !== 'string' || typeof d.mimeType !== 'string') return null
  const edited = Number(d.lastEditedUtc)
  const size = Number(d.sizeBytes)
  return {
    id: d.id,
    name: typeof d.name === 'string' && d.name !== '' ? d.name : d.id,
    mimeType: d.mimeType,
    modifiedTime: Number.isFinite(edited) && edited > 0 ? new Date(edited).toISOString() : null,
    size: d.sizeBytes !== undefined && Number.isFinite(size) ? size : null,
  }
}

export type PickerOutcome =
  | { kind: 'picked'; docs: PickedDoc[] }
  /** Google's own Cancel. */
  | { kind: 'cancelled' }
  /** Our Close or Esc. `loaded`: Google's iframe had said it loaded. */
  | { kind: 'closed'; loaded: boolean }

export interface OpenPickerOptions {
  origin?: string
  doc?: Document
  /** Brave gets its Shields setting named in the stalled-Picker help. */
  brave?: boolean
  stallMs?: number
}

/**
 * The Picker says `loaded` within about half a second where its iframe can
 * use Google's cookies (Chrome, Safari, Brave with cookies allowed: 300–500 ms
 * in testing), and not at all where it can't: Brave Shields' signed-out
 * screen never sends it, and Firefox sends it only after the user clicks
 * Google's own "Allow cookies". So no `loaded` by now is the stalled case.
 */
export const PICKER_STALL_MS = 5_000

export const PICKER_STALLED_COPY = {
  title: 'Google’s file picker hasn’t loaded.',
  body: 'If it asks you to sign in again or to allow cookies, your browser is blocking Google’s cookies on this site.',
  bravePrefix: 'In Brave: ',
  bravePath: 'Shields → Advanced options → Allow all cookies',
}

// Lucide's clock: the help is there because the Picker ran out of time.
const CLOCK_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" ' +
  'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ' +
  'aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>'

const X_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" ' +
  'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ' +
  'aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>'

// Our own way out, whatever Google's iframe shows. Where the iframe can't see
// the user's Google session (third-party cookies blocked: Brave Shields,
// Incognito), it asks them to sign in, its sign-in popup never hands a pick
// back, and it has no Cancel of its own; without this the page stays covered
// until a reload. A plain button beside Google's nodes, for as long as they
// are up, like the backdrop rule above.
function closeButton(doc: Document, onClose: () => void): HTMLButtonElement {
  const button = doc.createElement('button')
  button.type = 'button'
  button.id = CLOSE_ID
  button.setAttribute('aria-label', 'Close Google Drive')
  button.innerHTML = `${X_ICON}<span>Close</span>`
  button.addEventListener('click', onClose)
  doc.body.appendChild(button)
  return button
}

// Said over the Picker, beside Close, while it hasn't loaded; gone the moment
// it does (Firefox, once the user allows cookies).
function stallHelp(doc: Document, brave: boolean): HTMLElement {
  const help = doc.createElement('div')
  help.id = HELP_ID
  help.setAttribute('role', 'status')
  help.innerHTML = CLOCK_ICON
  const body = doc.createElement('div')
  const line = (className?: string) => {
    const p = doc.createElement('p')
    if (className) p.className = className
    body.appendChild(p)
    return p
  }
  line('zs-help-title').textContent = PICKER_STALLED_COPY.title
  line().textContent = PICKER_STALLED_COPY.body
  if (brave) {
    const p = line()
    const path = doc.createElement('span')
    path.className = 'zs-help-path'
    path.textContent = PICKER_STALLED_COPY.bravePath
    p.append(PICKER_STALLED_COPY.bravePrefix, path, '.')
  }
  help.appendChild(body)
  doc.body.appendChild(help)
  return help
}

/** Resolves with what the user picked, or how the Picker was closed without a pick. */
export function openPicker(
  api: PickerApi,
  config: DriveConfig,
  token: string,
  opts: OpenPickerOptions = {},
): Promise<PickerOutcome> {
  const doc = opts.doc ?? document
  const origin = opts.origin ?? window.location.origin
  styleBackdrop(doc)
  return new Promise((resolve) => {
    let done = false
    let loaded = false
    let picker: { setVisible(on: boolean): void; dispose(): void } | null = null
    let button: HTMLButtonElement | null = null
    let help: HTMLElement | null = null
    let stall: ReturnType<typeof setTimeout> | undefined
    // Esc reaches us only while focus is in this document: keys typed inside
    // Google's cross-origin iframe never do. The button always works.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      finish({ kind: 'closed', loaded })
    }
    // One way out for every ending. A late answer after our Close (the iframe
    // waking up, or Google's popup relaying) is ignored: closed means nothing
    // was picked.
    function finish(outcome: PickerOutcome) {
      if (done) return
      done = true
      clearTimeout(stall)
      doc.removeEventListener('keydown', onKey, true)
      button?.remove()
      help?.remove()
      // A closed Picker only hides its nodes; the backdrop rule above would
      // show every old one again, stacked. Remove them instead.
      picker?.dispose()
      resolve(outcome)
    }
    const view = new api.DocsView(api.ViewId.DOCS)
    view.setIncludeFolders(true)
    view.setSelectFolderEnabled(false)
    view.setMimeTypes(PICKABLE_MIME_TYPES.join(','))
    if (api.DocsViewMode) view.setMode(api.DocsViewMode.LIST)
    picker = new api.PickerBuilder()
      .addView(view)
      .enableFeature(api.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(token)
      .setDeveloperKey(config.apiKey)
      .setAppId(config.appId)
      .setOrigin(origin)
      .setTitle('Pick files the model can read')
      .setCallback((data) => {
        if (data.action === api.Action.PICKED) {
          const docs = Array.isArray(data.docs) ? data.docs : []
          finish({
            kind: 'picked',
            docs: docs.map(docOf).filter((d): d is PickedDoc => d !== null),
          })
        } else if (data.action === api.Action.CANCEL) {
          finish({ kind: 'cancelled' })
        } else if (data.action === (api.Action.LOADED ?? 'loaded')) {
          loaded = true
          clearTimeout(stall)
          help?.remove()
          help = null
        }
      })
      .build()
    picker.setVisible(true)
    // After Google's nodes, so its pass that hides the page from assistive
    // tech doesn't hide ours; and not at all if it already answered.
    if (done) return
    button = closeButton(doc, () => finish({ kind: 'closed', loaded }))
    doc.addEventListener('keydown', onKey, true)
    if (!loaded) {
      stall = setTimeout(() => {
        if (!done && !loaded) help = stallHelp(doc, opts.brave === true)
      }, opts.stallMs ?? PICKER_STALL_MS)
    }
  })
}
