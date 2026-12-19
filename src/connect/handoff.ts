/**
 * The ZeroSignal Connect handoff, version 1: the query an app opens
 * `/connect` with, and the one message the popup posts back to it.
 *
 * The popup cannot read its opener's origin (cross-origin `location` is
 * opaque, and `document.referrer` can be stripped), so the app names it in
 * the query and the popup posts to it as `targetOrigin`. If the name is false,
 * the browser drops the message: the origin is checked by delivery, not by
 * anything this page reads. That is the whole binding, so the reply must never
 * go out with `'*'`.
 *
 * `rail` is in v1 so a Solana rail is a new value rather than a new version;
 * this build accepts only `algorand`.
 *
 * The wire itself (the version, the message type, the reply's shape and the
 * query's patterns) is the SDK's, which the app's side of the handoff
 * (`connect()` in `@txnlab/zerosignal/connect`) reads too. What is this
 * site's stays here: the origin rules, the funding note's limit on an origin,
 * and what a request is refused for.
 */
import { base64urlnopad } from '@scure/base'
import {
  CONNECT_APP_NAME_MAX,
  CONNECT_CAP_PATTERN,
  CONNECT_MESSAGE_TYPE,
  CONNECT_NONCE_PATTERN,
  CONNECT_VERSION,
  type ConnectRail,
  type ConnectReply,
} from '@txnlab/zerosignal/connect'

import type { Network } from '../algorand/network'
import { fundNoteCarries } from './fund-note'
import { canonicalConnectOrigin } from './origin'

export type { ConnectRail, ConnectReply }

export interface ConnectRequest {
  origin: string
  nonce: string
  rail: ConnectRail
  /** The app's own word for itself: shown, never trusted. */
  appName: string | null
  /**
   * The USDC balance (base units) the app asks for on its card. A suggestion:
   * it pre-fills the amount, and the user decides.
   */
  cap: bigint | null
}

export type ConnectRequestRefusal =
  | 'unsupported-version'
  | 'unsupported-rail'
  | 'wrong-network'
  | 'bad-origin'
  | 'bad-nonce'
  | 'bad-cap'

export type ConnectRequestResult =
  | { ok: true; request: ConnectRequest }
  | {
      ok: false
      refusal: ConnectRequestRefusal
      /**
       * On `wrong-network`, the network the app asked for when it is one this
       * site could be built for; absent for a name it does not know. Only ever
       * one of the three names, so it can be shown as it is.
       */
      asked?: Network
    }

function knownNetwork(name: string): Network | undefined {
  return name === 'mainnet' || name === 'testnet' || name === 'localnet' ? name : undefined
}

/**
 * `network` is the one this build is on. A request may name the network the
 * app expects, and one that names another is refused here, before anything is
 * funded: the app's `connect()` refuses an account on the wrong network too,
 * but only once it has the reply, which is after the user paid for the
 * account. A request that names none gets this build's.
 */
export function parseConnectRequest(search: string, network: Network): ConnectRequestResult {
  const q = new URLSearchParams(search)
  if (q.get('v') !== String(CONNECT_VERSION)) return { ok: false, refusal: 'unsupported-version' }
  if (q.get('rail') !== 'algorand') return { ok: false, refusal: 'unsupported-rail' }
  const asked = q.get('network')
  if (asked !== null && asked !== network) {
    const known = knownNetwork(asked)
    return { ok: false, refusal: 'wrong-network', ...(known ? { asked: known } : {}) }
  }
  const origin = canonicalConnectOrigin(q.get('origin') ?? '')
  if (origin === null) return { ok: false, refusal: 'bad-origin' }
  // The funding note seals the origin into fixed room, unescaped. The URL
  // parser enforces neither DNS's 253-character host limit nor a ban on `"` in
  // a host, which JSON would have to escape; no real site has either, and an
  // app that did must be refused here, not when Approve sends the group.
  if (!fundNoteCarries(origin)) return { ok: false, refusal: 'bad-origin' }
  const nonce = q.get('nonce') ?? ''
  if (!CONNECT_NONCE_PATTERN.test(nonce)) return { ok: false, refusal: 'bad-nonce' }
  // Control and format characters out: a bidi override in the name would
  // reorder the sentence it is shown in, origin included.
  const rawName = (q.get('name') ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
  // Cut by code point, as the SDK cuts it before sending: a cut through a
  // surrogate pair would leave half an emoji, shown as U+FFFD.
  const appName = rawName ? Array.from(rawName).slice(0, CONNECT_APP_NAME_MAX).join('') : null
  // A cap that does not parse is refused, not dropped: an app that asked for
  // an amount should hear that it was not understood.
  const rawCap = q.get('cap')
  if (rawCap !== null && !CONNECT_CAP_PATTERN.test(rawCap)) return { ok: false, refusal: 'bad-cap' }
  const cap = rawCap === null ? null : BigInt(rawCap)
  return { ok: true, request: { origin, nonce, rail: 'algorand', appName, cap } }
}

export function approvedReply(args: {
  request: ConnectRequest
  /** One of the SDK's network names: `connect()` refuses any other as invalid. */
  network: Network
  generation: number
  address: string
  seed: Uint8Array
}): ConnectReply {
  return {
    type: CONNECT_MESSAGE_TYPE,
    v: CONNECT_VERSION,
    nonce: args.request.nonce,
    status: 'approved',
    rail: args.request.rail,
    network: args.network,
    generation: args.generation,
    address: args.address,
    seed: base64urlnopad.encode(args.seed),
  }
}

export function deniedReply(request: ConnectRequest): ConnectReply {
  return { type: CONNECT_MESSAGE_TYPE, v: CONNECT_VERSION, nonce: request.nonce, status: 'denied' }
}

/**
 * Post `reply` to the opener at the requested origin. False when there is no
 * opener to post to (opened directly, or severed by a Cross-Origin-Opener-Policy
 * on either side); the browser gives no signal when the origin is wrong.
 */
export function postToOpener(request: ConnectRequest, reply: ConnectReply): boolean {
  if (!openerPresent()) return false
  ;(window.opener as Window).postMessage(reply, request.origin)
  return true
}

/**
 * Whether the app's window is still there to be answered. Asked before an
 * approval moves any money: funding a card whose key then has nowhere to go
 * helps nobody.
 */
export function openerPresent(): boolean {
  const opener = window.opener as Window | null
  return opener !== null && opener !== undefined && !opener.closed
}

/**
 * Whether this page is inside a frame. An opener can aim `window.open` at a
 * named iframe of its own, which keeps `window.opener` and lets the page that
 * holds the frame cover it: Approve would then be clicked through someone
 * else's button.
 */
export function isFramed(win: { self: unknown; top: unknown } = window): boolean {
  return win.self !== win.top
}
