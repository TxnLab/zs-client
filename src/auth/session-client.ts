/**
 * Client-side API to the session-key vault worker.
 *
 * Feature-detects SharedWorker support and falls back to a per-tab dedicated
 * Worker when unavailable. In fallback mode a BroadcastChannel is used to
 * propagate `cleared` and `loaded` events across tabs (each tab still holds
 * its own copy of sk_session, keyed on IDB ciphertext).
 */

import type {
  ConnectSignKey,
  SignSlot,
  VaultBroadcast,
  VaultErrorKind,
  VaultPortMessage,
  VaultRequest,
  VaultRequestMessage,
  VaultResponseByType,
} from './worker-protocol'

export type { SignSlot } from './worker-protocol'

export type TransportMode = 'shared' | 'fallback'

export interface SessionStatus {
  hasKey: boolean
  loadedAt: number | null
  publicKey: Uint8Array | null
  hasAuxiliaryKey: boolean
  auxiliaryLoadedAt: number | null
  auxiliaryPublicKey: Uint8Array | null
}

export interface SessionEvents {
  onCleared: () => void
  onLoaded: (publicKey: Uint8Array, loadedAt: number) => void
  onTransport: (mode: TransportMode) => void
}

export class VaultRequestError extends Error {
  readonly kind: VaultErrorKind
  constructor(kind: VaultErrorKind, message: string) {
    super(message)
    this.name = 'VaultRequestError'
    this.kind = kind
  }
}

export interface Logger {
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

const NOOP_LOGGER: Logger = {
  warn: () => {},
  error: () => {},
}

type PortLike = MessagePort | Worker

interface PendingCall<K extends VaultRequest['type'] = VaultRequest['type']> {
  resolve: (value: VaultResponseByType[K]) => void
  reject: (err: Error) => void
}

// Vite's static worker detection requires `new URL(..., import.meta.url)` to
// appear inline inside the Worker/SharedWorker constructor. Don't factor
// these into variables — it breaks the production build (worker chunk won't
// be emitted, probe times out on load).
const BROADCAST_CHANNEL = 'prf-session-key-events'

export class SessionClient {
  private mode!: TransportMode
  private port!: PortLike
  private pending = new Map<number, PendingCall>()
  private nextId = 1
  private bc: BroadcastChannel | null = null

  private events: Partial<SessionEvents>
  private logger: Logger

  constructor(events: Partial<SessionEvents> = {}, logger: Logger = NOOP_LOGGER) {
    this.events = events
    this.logger = logger
  }

  async connect(): Promise<TransportMode> {
    const hasShared = typeof SharedWorker !== 'undefined'
    if (hasShared) {
      try {
        const worker = new SharedWorker(new URL('./session-worker.ts', import.meta.url), {
          type: 'module',
          name: 'prf-session-key-worker',
        })
        worker.port.start()
        await this.probe(worker.port)
        this.port = worker.port
        this.mode = 'shared'
        this.wireMessages(this.port)
        this.events.onTransport?.('shared')
        return 'shared'
      } catch (err) {
        this.logger.warn('SharedWorker probe failed, falling back', err)
      }
    }

    const worker = new Worker(new URL('./session-worker-dedicated.ts', import.meta.url), {
      type: 'module',
      name: 'prf-session-key-worker-fallback',
    })
    await this.probe(worker)
    this.port = worker
    this.mode = 'fallback'
    this.wireMessages(worker)
    this.bc = new BroadcastChannel(BROADCAST_CHANNEL)
    this.bc.onmessage = (ev: MessageEvent<VaultBroadcast>) => this.handleBroadcast(ev.data)
    this.events.onTransport?.('fallback')
    return 'fallback'
  }

  getMode(): TransportMode {
    return this.mode
  }

  private probe(port: PortLike): Promise<void> {
    return new Promise((resolve, reject) => {
      const target = port as unknown as EventTarget
      const timeout = setTimeout(() => {
        target.removeEventListener('message', onMsg as EventListener)
        reject(new Error('worker probe timeout'))
      }, 2000)

      const onMsg = (ev: Event) => {
        const data = (ev as MessageEvent<VaultPortMessage>).data
        if (!data) return
        const isHello = data.type === 'hello'
        const isPong = data.type === 'ping' && (data as { pong?: boolean }).pong
        if (isHello || isPong) {
          clearTimeout(timeout)
          target.removeEventListener('message', onMsg as EventListener)
          resolve()
        }
      }

      target.addEventListener('message', onMsg as EventListener)
      const ping: VaultRequestMessage = { id: 0, type: 'ping' }
      ;(port as { postMessage: (m: VaultRequestMessage) => void }).postMessage(ping)
    })
  }

  private wireMessages(port: PortLike) {
    const target = port as unknown as EventTarget
    target.addEventListener('message', ((ev: Event) => {
      const data = (ev as MessageEvent<VaultPortMessage>).data
      if (!data || typeof data !== 'object') return

      if (data.type === 'cleared') {
        this.events.onCleared?.()
        if (this.mode === 'fallback' && !data.fromBroadcast) {
          // Mark the channel copy so the receiving tab's worker broadcast is
          // handled locally but never published back across the channel.
          this.bc?.postMessage({ type: 'cleared', fromBroadcast: true } satisfies VaultBroadcast)
        }
        return
      }
      if (data.type === 'loaded') {
        const pk = new Uint8Array(data.publicKey)
        this.events.onLoaded?.(pk, data.loadedAt)
        if (this.mode === 'fallback') {
          this.bc?.postMessage({
            type: 'loaded',
            publicKey: data.publicKey,
            loadedAt: data.loadedAt,
          } satisfies VaultBroadcast)
        }
        return
      }
      if (data.type === 'hello') return

      // Correlated response: must carry `id`.
      const id = (data as { id?: unknown }).id
      if (typeof id !== 'number' || !this.pending.has(id)) return
      const pending = this.pending.get(id)!
      this.pending.delete(id)

      if (data.type === 'error') {
        pending.reject(new VaultRequestError(data.kind, data.message))
        return
      }
      pending.resolve(data as VaultResponseByType[VaultRequest['type']])
    }) as EventListener)
  }

  private handleBroadcast(data: VaultBroadcast | undefined) {
    if (!data) return
    if (data.type === 'cleared') {
      // Another tab cleared its local worker; clear ours too so tabs stay in
      // sync when the owner revokes. The marker follows the request into the
      // worker and comes back on its local broadcast, suppressing republish.
      this.clear(true).catch(() => {})
      return
    }
    if (data.type === 'loaded') {
      this.events.onLoaded?.(new Uint8Array(data.publicKey), data.loadedAt)
    }
  }

  private call<K extends VaultRequest['type']>(
    request: Extract<VaultRequest, { type: K }>,
  ): Promise<VaultResponseByType[K]> {
    const id = this.nextId++
    return new Promise<VaultResponseByType[K]>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as PendingCall['resolve'],
        reject,
      })
      const msg: VaultRequestMessage = { id, ...request }
      ;(this.port as { postMessage: (m: VaultRequestMessage) => void }).postMessage(msg)
    })
  }

  async load(rootKey: Uint8Array, publicKey: Uint8Array, prfBytes: Uint8Array): Promise<void> {
    await this.call({
      type: 'load',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      prfBytes: Array.from(prfBytes),
      loadedAt: Date.now(),
    })
  }

  async exportPhrase(): Promise<string> {
    const r = await this.call({ type: 'exportPhrase' })
    return r.phrase
  }

  /**
   * Recovery: ingest a 24-word BIP-39 phrase into the AUXILIARY slot so the
   * lost account can sign its sweep legs while the primary slot holds the
   * fresh passkey-derived account. Returns the recovered publicKey so the
   * caller can render its Algorand address before any on-chain action.
   * Phrase never crosses the worker port — derivation runs worker-side.
   */
  async loadAuxiliaryFromPhrase(
    phrase: string,
  ): Promise<{ publicKey: Uint8Array; loadedAt: number }> {
    const r = await this.call({ type: 'loadAuxiliaryFromPhrase', phrase })
    return { publicKey: new Uint8Array(r.publicKey), loadedAt: r.loadedAt }
  }

  /**
   * Account-to-account migration (Path 2): load a SOURCE account's
   * pre-derived `rootKey`/`publicKey` into the AUXILIARY slot. The caller
   * (SessionProvider.loadAuxiliaryFromCredential) runs the fresh WebAuthn
   * PRF assertion against the source credential and the canonical
   * `deriveSessionMaterial` pipeline on the main thread, then hands the
   * result here — the worker has no WebAuthn. Symmetric with `load`, but
   * targets the aux slot and retains no `prfBytes` (aux is sign-only).
   */
  async loadAuxiliary(
    rootKey: Uint8Array,
    publicKey: Uint8Array,
    prfBytes?: Uint8Array,
  ): Promise<{ loadedAt: number }> {
    const r = await this.call({
      type: 'loadAuxiliary',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      ...(prfBytes && { prfBytes: Array.from(prfBytes) }),
    })
    return { loadedAt: r.loadedAt }
  }

  async status(): Promise<SessionStatus> {
    const r = await this.call({ type: 'status' })
    return {
      hasKey: r.hasKey,
      loadedAt: r.loadedAt,
      publicKey: r.publicKey ? new Uint8Array(r.publicKey) : null,
      hasAuxiliaryKey: r.hasAuxiliaryKey,
      auxiliaryLoadedAt: r.auxiliaryLoadedAt,
      auxiliaryPublicKey: r.auxiliaryPublicKey ? new Uint8Array(r.auxiliaryPublicKey) : null,
    }
  }

  /**
   * Sign a raw byte message with the requested key slot. Defaults to the
   * primary slot for backwards-compatibility with existing callers; the
   * atomic-sweep flows pass `'auxiliary'` for legs sent from the source
   * account whose rootKey lives in the transient aux slot.
   */
  async sign(message: Uint8Array, signWith: SignSlot = 'primary'): Promise<Uint8Array> {
    const r = await this.call({
      type: 'sign',
      message: Array.from(message),
      signWith,
    })
    return new Uint8Array(r.signature)
  }

  /**
   * The payer's signature over a reserve request's `reserveSigDigest`
   * (SPEC.md §3a), which the node checks with a bare `ed25519.Verify`.
   * `digest` must be the exact bytes to sign; the worker adds no framing.
   */
  async signBytes(digest: Uint8Array): Promise<Uint8Array> {
    const r = await this.call({ type: 'signBytes', digest: Array.from(digest) })
    return new Uint8Array(r.signature)
  }

  /** A slot's Solana account, which the worker derives from that account's entropy. */
  async solanaKey(slot: SignSlot = 'primary'): Promise<{ publicKey: Uint8Array; address: string }> {
    const r = await this.call({ type: 'solanaKey', slot })
    return { publicKey: new Uint8Array(r.publicKey), address: r.address }
  }

  /** Raw Ed25519 with a slot's Solana key, over exactly `message`. */
  async solanaSign(message: Uint8Array, slot: SignSlot = 'primary'): Promise<Uint8Array> {
    const r = await this.call({ type: 'solanaSign', message: Array.from(message), slot })
    return new Uint8Array(r.signature)
  }

  /**
   * Derive a purpose-bound AGE identity (`AGE-SECRET-KEY-1...`) from the
   * requested slot's rootKey. The rootKey never crosses the worker port —
   * only the derived, purpose-bound identity does (the committed
   * dek.content boundary: a tab that gets hold of a derived identity can
   * read/write the records sealed under it, but cannot sign transactions
   * or export the recovery phrase). Default slot is `'primary'`; the
   * /recover path passes `'auxiliary'` to derive the old account's
   * dek.content before re-encrypting under the new primary slot.
   */
  async derive(info: string, slot: SignSlot = 'primary'): Promise<string> {
    const r = await this.call({ type: 'derive', info, slot })
    return r.identity
  }

  /**
   * ZeroSignal Connect: the public key `origin` has on each of `grantIds`,
   * whether or not it was ever put there, in order, and the lease of the
   * groups that pay into its grants (../connect/grant-key).
   */
  async connectGrantKeys(
    origin: string,
    grantIds: readonly string[],
  ): Promise<{ keys: Uint8Array[]; lease: Uint8Array }> {
    const r = await this.call({ type: 'connectGrantKeys', origin, grantIds: [...grantIds] })
    return { keys: r.keys.map((k) => new Uint8Array(k)), lease: new Uint8Array(r.lease) }
  }

  /**
   * ZeroSignal Connect: the seed of `origin`'s key on `grantId`, and its
   * public key. It hands a spending key out of the worker, so its caller runs a
   * fresh UV assertion first.
   */
  async connectGrantSeed(
    origin: string,
    grantId: string,
  ): Promise<{ seed: Uint8Array; publicKey: Uint8Array }> {
    const r = await this.call({ type: 'connectGrantSeed', origin, grantId })
    return { seed: new Uint8Array(r.seed), publicKey: new Uint8Array(r.publicKey) }
  }

  /**
   * The public keys numbered `from` to `from + count - 1` of a spending grant
   * the user made themselves (../connect/agent-key), in order.
   */
  async connectAgentKeys(grantId: string, from: number, count: number): Promise<Uint8Array[]> {
    const r = await this.call({ type: 'connectAgentKeys', grantId, from, count })
    return r.keys.map((k) => new Uint8Array(k))
  }

  /** The seed of one of those keys. As connectGrantSeed: after a fresh UV assertion. */
  async connectAgentSeed(
    grantId: string,
    index: number,
  ): Promise<{ seed: Uint8Array; publicKey: Uint8Array }> {
    const r = await this.call({ type: 'connectAgentSeed', grantId, index })
    return { seed: new Uint8Array(r.seed), publicKey: new Uint8Array(r.publicKey) }
  }

  /**
   * ZeroSignal Connect: the card and tombstone public keys for
   * `origin` at `generation`, for the account in `slot`: the auxiliary slot
   * holds the account an account move is leaving.
   */
  async connectKeys(
    origin: string,
    generation: number,
    slot: SignSlot = 'primary',
  ): Promise<{ card: Uint8Array; tombstone: Uint8Array }> {
    const r = await this.call({ type: 'connectKeys', origin, generation, slot })
    return { card: new Uint8Array(r.card), tombstone: new Uint8Array(r.tombstone) }
  }

  /**
   * ZeroSignal Connect: sign a transaction's bytes as `origin`'s card at
   * `generation`, or with `key: 'tombstone'` as its tombstone key. The worker
   * refuses anything but a transaction for the card, and anything but the
   * `setTombstone` call writing the key's own box, on this build's escrow app
   * and network, for the tombstone key.
   */
  async connectSign(
    origin: string,
    generation: number,
    message: Uint8Array,
    key: ConnectSignKey = 'card',
  ): Promise<Uint8Array> {
    const r = await this.call({
      type: 'connectSign',
      origin,
      generation,
      key,
      message: Array.from(message),
    })
    return new Uint8Array(r.signature)
  }

  async clear(fromBroadcast = false): Promise<void> {
    await this.call({ type: 'clear', fromBroadcast })
  }

  /**
   * Zero the auxiliary rootKey slot without touching the primary session.
   * Called after a dual-signer flow (e.g. the atomic account sweep) commits
   * so the second key only lives in memory for the duration of the group.
   */
  async clearAuxiliary(): Promise<void> {
    await this.call({ type: 'clearAuxiliary' })
  }
}

// Re-export error kinds for consumers.
export type { VaultErrorKind } from './worker-protocol'
