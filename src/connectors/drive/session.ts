// Google Drive's state for this tab and the user actions that change it:
// Connect, Pick files, Reconnect, remove a file, Disconnect, and the Send
// click's token re-issue. The Settings row, the + menu and the runtime all
// read it; the sealed record (store.ts) stays the source of truth.
//
// Every action that needs a token is entered synchronously from a click:
// Google's token popup opens only inside a user gesture. With GIS already
// loaded the popup opens in the click itself; otherwise the script loads
// first and the request follows, which Chrome allows within its ~5 s
// activation window and may block after it (then: "Allow popups…", and the
// retry is synchronous because the script is loaded by then).

import { toast } from 'sonner'

import { requestSettingsAside, requestSettingsReturn } from '../../chat/settings-open-signal.ts'
import { detectBrave } from '../../persistence/mirror/capability.ts'

import { connectorsKey, type ConnectorsKey } from '../codec-store.ts'
import { notifyConnectionChanged } from '../connectors-events.ts'
import { getPermissionId } from './api.ts'
import { driveConfig, type DriveConfig } from './config.ts'
import { requestToken, revokeToken, TokenError, type DriveToken } from './gis.ts'
import { gisReady, loadGis, loadPicker, type GoogleOAuth2 } from './google-loader.ts'
import { setPickedNames } from './names.ts'
import { openPicker, pickerApi, type PickerOutcome } from './picker.ts'
import {
  addPicked,
  clearOtherAccountFiles,
  deleteDrive,
  DRIVE_MAX_PICKED,
  DRIVE_VENDOR_ID,
  loadDrive,
  pickedByOtherAccount,
  removePicked,
  saveDriveToken,
  type DriveRecord,
  type PickedFile,
} from './store.ts'

/** Send re-issues a token with less than this left: a turn plus its follow-ups. */
export const REISSUE_WINDOW_MS = 10 * 60_000
/** A token this close to expiry isn't handed to the Picker or a read. */
export const TOKEN_SKEW_MS = 60_000

/** Long enough to read the hint (sonner's default 4 s isn't); hovering holds it. */
export const PICKER_CLOSED_HINT_MS = 12_000

export const PICKER_CLOSED_HINT = {
  title: 'Nothing was picked',
  description:
    "If Google's file picker asked you to sign in again or to allow cookies, your browser may be blocking Google's cookies on this site.",
}

export type DrivePhase = 'idle' | 'waiting' | 'failed' | 'blocked'

export interface DriveView {
  configured: boolean
  /** The sealed record has been read for this profile. */
  loaded: boolean
  connected: boolean
  picked: readonly PickedFile[]
  /** Ids of picked files the current Google account can't read (picked with another). */
  otherAccount: readonly string[]
  expiresAt: number | null
  phase: DrivePhase
}

export interface DriveSessionDeps {
  config: () => DriveConfig | null
  key: () => ConnectorsKey | null
  load: (key: ConnectorsKey) => Promise<DriveRecord | null>
  saveToken: typeof saveDriveToken
  addPicked: typeof addPicked
  removePicked: typeof removePicked
  clearOtherAccount: typeof clearOtherAccountFiles
  deleteDrive: typeof deleteDrive
  permissionId: (token: string) => Promise<string>
  gisReady: () => GoogleOAuth2 | null
  loadGis: () => Promise<GoogleOAuth2>
  loadPicker: () => Promise<void>
  pick: (config: DriveConfig, token: string) => Promise<PickerOutcome>
  /** Settings steps aside while the Picker is up, and comes back after: the
   *  Picker can't work nested in a modal dialog (settings-open-signal.ts). */
  beforePicker: () => void
  afterPicker: () => void
  requestToken: typeof requestToken
  revoke: (oauth2: GoogleOAuth2, token: string) => Promise<void>
  notify: typeof notifyConnectionChanged
  onPickRefused: (refused: number) => void
  /** The user closed, with our Close or Esc, a Picker that never loaded. */
  onPickerClosed: () => void
  now?: () => number
}

type Prompt = '' | 'select_account'

export class DriveSession {
  private state: DriveView
  private readonly listeners = new Set<() => void>()
  private readonly now: () => number
  /** A token request under way: a read with an expired token waits on it. */
  private granting: Promise<DriveToken | null> | null = null
  /** Bumped by Cancel, so a flow finishing afterwards changes nothing visible. */
  private flow = 0
  /** What Try again repeats. */
  private last: (() => void) | null = null

  constructor(private readonly deps: DriveSessionDeps) {
    this.now = deps.now ?? Date.now
    this.state = {
      configured: deps.config() !== null,
      loaded: false,
      connected: false,
      picked: [],
      otherAccount: [],
      expiresAt: null,
      phase: 'idle',
    }
  }

  view(): DriveView {
    return this.state
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private set(patch: Partial<DriveView>): void {
    this.state = { ...this.state, ...patch }
    for (const l of this.listeners) l()
  }

  private apply(record: DriveRecord | null): void {
    setPickedNames(record?.picked ?? [])
    this.set({
      loaded: true,
      connected: record !== null,
      picked: record?.picked ?? [],
      otherAccount: record
        ? record.picked.filter((p) => pickedByOtherAccount(record, p)).map((p) => p.id)
        : [],
      expiresAt: record?.expiresAt ?? null,
    })
  }

  /** Re-read the sealed record (after a connection change, or a profile switch). */
  async refresh(): Promise<void> {
    const key = this.deps.key()
    if (!key || !this.state.configured) {
      this.apply(null)
      return
    }
    try {
      this.apply(await this.deps.load(key))
    } catch {
      this.apply(null)
    }
  }

  /** The token request a read may wait for; null when none is under way. */
  pendingToken(): Promise<DriveToken | null> | null {
    return this.granting
  }

  private tokenIsFresh(
    record: DriveRecord | null,
  ): record is DriveRecord & { accessToken: string } {
    return (
      record?.accessToken != null &&
      record.expiresAt !== null &&
      record.expiresAt - TOKEN_SKEW_MS > this.now()
    )
  }

  /**
   * Opens Google's token popup: in this call when GIS is loaded, else once it
   * loads. Then looks up which account it is, and seals both. The account
   * lookup failing doesn't fail the grant.
   */
  private acquire(prompt: Prompt): Promise<DriveToken> {
    const config = this.deps.config()
    const key = this.deps.key()
    if (!config || !key) return Promise.reject(new TokenError('failed'))
    const ask = (oauth2: GoogleOAuth2) =>
      this.deps.requestToken({ oauth2, clientId: config.clientId, prompt, now: this.now })
    const ready = this.deps.gisReady()
    const token = ready ? ask(ready) : this.deps.loadGis().then(ask)
    const run = token.then(async (t) => {
      const permissionId = await this.deps.permissionId(t.accessToken).catch(() => undefined)
      this.apply(await this.deps.saveToken(key, t, permissionId))
      return t
    })
    const settled = run.then(
      (t) => t,
      () => null,
    )
    this.granting = settled
    void settled.then(() => {
      if (this.granting === settled) this.granting = null
    })
    return run
  }

  private async picker(token: string): Promise<void> {
    const config = this.deps.config()
    const key = this.deps.key()
    if (!config || !key) return
    await this.deps.loadPicker()
    this.deps.beforePicker()
    let result: PickerOutcome
    try {
      result = await this.deps.pick(config, token)
    } finally {
      this.deps.afterPicker()
    }
    // Closed by us before Google's iframe ever said it loaded: it was asking
    // to sign in again or to allow cookies (picker.ts PICKER_STALL_MS). Not
    // after Google's Cancel, nor our Close over a Picker that was working.
    if (result.kind === 'closed' && !result.loaded) this.deps.onPickerClosed()
    if (result.kind !== 'picked' || result.docs.length === 0) return
    const outcome = await this.deps.addPicked(key, result.docs)
    this.apply(outcome.record)
    if (outcome.refused > 0) this.deps.onPickRefused(outcome.refused)
    this.deps.notify(DRIVE_VENDOR_ID)
  }

  // Waiting while Google's popup is up, then the row's own answer: blocked
  // popups say so, anything else is "didn't finish connecting".
  private run(work: () => Promise<void>): void {
    const flow = ++this.flow
    this.set({ phase: 'waiting' })
    void work().then(
      () => {
        if (this.flow === flow) this.set({ phase: 'idle' })
      },
      (err: unknown) => {
        if (this.flow !== flow) return
        const blocked = err instanceof TokenError && err.reason === 'popup-blocked'
        this.set({ phase: blocked ? 'blocked' : 'failed' })
      },
    )
  }

  /** Connect: Google's consent, then straight into the Picker. Call inside the click. */
  connect(): void {
    if (!this.state.configured) return
    this.last = () => this.connect()
    this.run(async () => {
      const token = await this.acquire('select_account')
      this.deps.notify(DRIVE_VENDOR_ID)
      // The Picker is an iframe, not a popup: it needs no gesture of its own.
      this.set({ phase: 'idle' })
      await this.picker(token.accessToken)
    })
  }

  /** Reconnect lets the user choose the account: signed out, or switching. */
  reconnect(): void {
    if (!this.state.configured) return
    this.last = () => this.reconnect()
    this.run(async () => {
      await this.acquire('select_account')
      this.deps.notify(DRIVE_VENDOR_ID)
    })
  }

  private snapshotFresh(): boolean {
    return this.state.expiresAt !== null && this.state.expiresAt - TOKEN_SKEW_MS > this.now()
  }

  /**
   * Whether Disconnect will ask Google to revoke the grant: only a token that
   * is still fresh can be revoked. When it can't, Settings sends the user to
   * their Google Account instead. Read from the snapshot, as disconnect()'s
   * own check reads the sealed record it mirrors.
   */
  revokesOnDisconnect(): boolean {
    return this.snapshotFresh()
  }

  /** Pick files: a token first only when the current one is stale. Call inside the click. */
  pickFiles(): void {
    const key = this.deps.key()
    if (!this.state.configured || !key) return
    this.last = () => this.pickFiles()
    // Read synchronously from the snapshot: an IndexedDB await here would
    // spend the click before a token popup needed it.
    if (!this.snapshotFresh()) {
      this.run(async () => {
        const token = await this.acquire('')
        this.set({ phase: 'idle' })
        await this.picker(token.accessToken)
      })
      return
    }
    void (async () => {
      const record = await this.deps.load(key)
      if (this.tokenIsFresh(record)) {
        await this.picker(record.accessToken)
        return
      }
      // The snapshot was fresher than the sealed record (another tab
      // disconnected, or expiry fell in between). It's too late in this click
      // for Google's popup, so Try again, whose click now takes the sign-in path.
      this.apply(record)
      this.set({ phase: 'failed' })
    })().catch(() => this.set({ phase: 'failed' }))
  }

  /** Try again: the flow that failed, again. Call inside the click. */
  retry(): void {
    ;(this.last ?? (() => this.connect()))()
  }

  cancel(): void {
    this.flow++
    this.set({ phase: 'idle' })
  }

  /**
   * The Send click with Drive on in the chat: a token with under ten minutes
   * left is re-issued now, while the click still counts as a gesture. Never
   * holds the turn: it goes at once, and only a Drive call whose token has
   * actually run out waits for this (the runtime's bound), then fails to
   * "needs reconnecting".
   */
  sendGesture(opts: { resetTools?: boolean } = {}): void {
    if (!this.state.configured || !this.state.connected || this.granting) return
    const expiresAt = this.state.expiresAt
    if (expiresAt !== null && expiresAt - REISSUE_WINDOW_MS > this.now()) return
    this.acquire('').then(
      // Other tabs re-read; this tab's tools stay as they are mid-turn unless
      // an earlier failure had marked Drive for reconnecting.
      () => this.deps.notify(DRIVE_VENDOR_ID, { thisTab: opts.resetTools === true }),
      () => {},
    )
  }

  /** Switching Drive on for a chat: load GIS now so Send can ask inside its click. */
  preload(): void {
    if (this.state.configured) void this.deps.loadGis().catch(() => {})
  }

  async removeFile(id: string): Promise<void> {
    const key = this.deps.key()
    if (!key) return
    this.apply(await this.deps.removePicked(key, [id]))
    this.deps.notify(DRIVE_VENDOR_ID)
  }

  async clearOtherAccount(): Promise<void> {
    const key = this.deps.key()
    if (!key) return
    this.apply(await this.deps.clearOtherAccount(key))
    this.deps.notify(DRIVE_VENDOR_ID)
  }

  /**
   * Revokes the grant with Google (best effort: a token that has already
   * expired can't be revoked, and a failure must not keep the record), then
   * deletes the token and the picked set.
   */
  async disconnect(): Promise<void> {
    const key = this.deps.key()
    if (!key) return
    const record = await this.deps.load(key).catch(() => null)
    if (this.tokenIsFresh(record)) {
      try {
        await this.deps.revoke(await this.deps.loadGis(), record.accessToken)
      } catch {
        // Revoke is a courtesy to the user's Google account; the local delete is the promise.
      }
    }
    await this.deps.deleteDrive(key)
    this.apply(null)
    this.deps.notify(DRIVE_VENDOR_ID)
  }
}

let shared: DriveSession | null = null

export function driveSession(): DriveSession {
  shared ??= new DriveSession({
    config: driveConfig,
    key: connectorsKey,
    load: loadDrive,
    saveToken: saveDriveToken,
    addPicked,
    removePicked,
    clearOtherAccount: clearOtherAccountFiles,
    deleteDrive,
    permissionId: (token) => getPermissionId({ token }),
    gisReady,
    loadGis,
    loadPicker,
    // The Picker is an iframe, so the await before it costs no gesture.
    pick: async (config, token) => {
      const api = pickerApi()
      if (!api) return { kind: 'cancelled' }
      return openPicker(api, config, token, { brave: await detectBrave() })
    },
    beforePicker: requestSettingsAside,
    afterPicker: () => requestSettingsReturn('connectors'),
    requestToken,
    revoke: (oauth2, token) => revokeToken(oauth2, token),
    notify: notifyConnectionChanged,
    onPickRefused: (refused) =>
      toast(`${refused} ${refused === 1 ? 'file was' : 'files were'} not added`, {
        description: `Google Drive holds up to ${DRIVE_MAX_PICKED} picked files. Remove some to add more.`,
      }),
    onPickerClosed: () =>
      toast(PICKER_CLOSED_HINT.title, {
        description: PICKER_CLOSED_HINT.description,
        duration: PICKER_CLOSED_HINT_MS,
      }),
  })
  return shared
}
