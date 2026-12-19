/**
 * Which chain the payer pays on. Both accounts derive from the one passkey
 * (the worker's Algorand root key and its Solana key share one phrase), so the
 * rail is a choice of wallet, not of identity: conversations and settings are
 * shared, while balances, tickets and the catalog follow the rail, since the
 * SDK keys its journal, spend and saved catalog by deployment.
 *
 * The Solana rail exists only in a build with `VITE_ZS_SOLANA=1`. It pays on
 * Solana devnet beside any Algorand network but localnet, which pairs with a
 * local validator: Solana has no mainnet preset yet, so on a mainnet build it
 * is test money beside real money, and is offered as an opt-in.
 *
 * Algorand is every passkey's rail until it opts into Solana, in Settings or
 * by signing up through an invite link. The choice is per passkey. Discovery runs before
 * login, so the device also keeps the rail last chosen, which it reads until a
 * passkey unlocks. A credential's own choice never falls back to that one: a
 * second person's choice on a shared device must not move an existing account
 * to another chain.
 */

import { useEffect, useState } from 'react'

import { type Network as ZsNetwork, solanaDevnet, solanaLocalnet } from '@txnlab/zerosignal'

import { resolveAlgodConfig } from '../algorand/algod.ts'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT, getActiveCredentialId } from '../auth/active-credential.ts'
import { keyedStorageKey } from '../auth/keyed-localstorage.ts'

export type Rail = 'algorand' | 'solana'

const RAIL_KEY = 'hayai:rail'
const LAST_RAIL_KEY = 'hayai:lastRail'
const INVITE_KEY = 'hayai:railInvite'
export const RAIL_CHANGE_EVENT = 'zs:rail-changed'

/** The query parameter, and its value, that invites a visitor onto Solana. */
export const SOLANA_INVITE_PARAM = 'try'
export const SOLANA_INVITE_VALUE = 'solana-devnet'

// An invite is taken by the first passkey to unlock after it, so one left on a
// shared device must not move whoever unlocks there next week.
const INVITE_TTL_MS = 60 * 60 * 1000

/** Whether this build offers the Solana rail at all. */
export function solanaRailAvailable(): boolean {
  return import.meta.env.VITE_ZS_SOLANA === '1'
}

/** The Solana Network this build pays on; only meaningful when the rail is available. */
export function solanaNetwork(): ZsNetwork {
  const base = resolveAlgodConfig().network === 'localnet' ? solanaLocalnet() : solanaDevnet()
  const rpc = import.meta.env.VITE_ZS_SOLANA_RPC as string | undefined
  return rpc ? { ...base, rpcEndpoint: rpc.replace(/\/+$/, '') } : base
}

function read(key: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
  } catch {
    return null
  }
}

function write(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  } catch {
    // Private mode: the change event still applies it to this tab.
  }
}

function remove(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key)
  } catch {
    // Private mode: nothing was stored.
  }
}

function parse(raw: string | null): Rail | null {
  return raw === 'solana' || raw === 'algorand' ? raw : null
}

// When an invite waiting for a sign-up was taken, or 0 for none or a stale one.
function pendingInviteAt(now: number): number {
  const at = Number(read(INVITE_KEY))
  return at && now >= at && now - at <= INVITE_TTL_MS ? at : 0
}

/**
 * The rail credentialId pays on (the active passkey's when omitted). With no
 * passkey unlocked, Solana while an invite waits, else the device's last
 * choice. Algorand unless chosen.
 */
export function getRail(credentialId?: string | null, now: number = Date.now()): Rail {
  if (!solanaRailAvailable()) return 'algorand'
  const cid = credentialId === undefined ? getActiveCredentialId() : credentialId
  if (cid) return parse(read(keyedStorageKey(RAIL_KEY, cid))) ?? 'algorand'
  // The invite isn't written into the last choice, so one nobody signs up
  // with stops steering this device's discovery once it goes stale.
  if (pendingInviteAt(now)) return 'solana'
  return parse(read(LAST_RAIL_KEY)) ?? 'algorand'
}

/**
 * One T per rail, made on first use, for the tab's routing stores. Operator
 * and node ids are counters on both chains, so Solana's node (2, 1) and
 * Algorand's are different machines; a store keyed by the pair must not carry
 * one's backoff or exclusion to the other. The current one follows getRail().
 */
export function perRail<T>(make: () => T): { current(): T; all(): T[] } {
  const made = new Map<Rail, T>()
  return {
    current() {
      const rail = getRail()
      let t = made.get(rail)
      if (t === undefined) {
        t = make()
        made.set(rail, t)
      }
      return t
    },
    all: () => [...made.values()],
  }
}

/** Whether credentialId has chosen a rail itself, in Settings or by an invite. */
export function hasChosenRail(credentialId: string): boolean {
  return parse(read(keyedStorageKey(RAIL_KEY, credentialId))) !== null
}

/**
 * Whether credentialId's Algorand account is the one it pays from, and so the
 * one an unlock provisions. Only a passkey that opted into Solana skips it: a
 * key unlocked with no passkey matched can't have opted in.
 */
export function paysOnAlgorand(credentialId: string | null): boolean {
  return credentialId === null || getRail(credentialId) === 'algorand'
}

export function setRail(rail: Rail, credentialId?: string | null): void {
  const cid = credentialId === undefined ? getActiveCredentialId() : credentialId
  if (cid) write(keyedStorageKey(RAIL_KEY, cid), rail)
  write(LAST_RAIL_KEY, rail)
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(RAIL_CHANGE_EVENT))
}

/**
 * Takes an invite onto Solana from a page's query string: the catalog shown
 * before login turns to Solana's, and the passkey the next sign-up creates
 * adopts it (adoptRailInvite). Nothing in a build without the rail, or without
 * the parameter. The change event fires only when this tab's rail moves, since
 * the paying Client restarts on it.
 */
export function captureRailInvite(search: string, now: number = Date.now()): void {
  if (!solanaRailAvailable()) return
  if (new URLSearchParams(search).get(SOLANA_INVITE_PARAM) !== SOLANA_INVITE_VALUE) return
  const before = getRail(undefined, now)
  write(INVITE_KEY, String(now))
  if (getRail(undefined, now) !== before && typeof window !== 'undefined') {
    window.dispatchEvent(new Event(RAIL_CHANGE_EVENT))
  }
}

/**
 * Spends a waiting invite at an unlock, before it decides whether to provision
 * the Algorand account. Only a passkey this sign-up created takes it: on a
 * mainnet build no existing passkey has chosen a rail, so "hasn't chosen" alone
 * would move an account holding real USDC onto test money, for whoever unlocks
 * next on a device where someone opened the link.
 */
export function adoptRailInvite(
  credentialId: string | null,
  signUp: boolean,
  now: number = Date.now(),
): void {
  if (credentialId === null || !read(INVITE_KEY)) return
  const live = pendingInviteAt(now) !== 0
  remove(INVITE_KEY)
  if (live && signUp && solanaRailAvailable() && !hasChosenRail(credentialId)) {
    setRail('solana', credentialId)
  }
}

/** Whether another tab's storage write may have changed this tab's rail. */
export function isRailStorageEvent(e: StorageEvent): boolean {
  return (
    e.key === null ||
    e.key === LAST_RAIL_KEY ||
    e.key === INVITE_KEY ||
    e.key.startsWith(`${RAIL_KEY}:`)
  )
}

/** The rail the active passkey pays on, following every change to it. */
export function useRail(): Rail {
  const [rail, setRailState] = useState<Rail>(() => getRail())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setRailState(getRail())
    const onStorage = (e: StorageEvent) => {
      if (isRailStorageEvent(e)) apply()
    }
    // A change between the first render and this effect.
    apply()
    window.addEventListener('storage', onStorage)
    window.addEventListener(RAIL_CHANGE_EVENT, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(RAIL_CHANGE_EVENT, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
  }, [])
  return rail
}
