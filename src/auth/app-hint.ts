// The returning-user hint: a non-secret `zs:app` localStorage key the
// marketing site (zerosignal-website, on the same origin)
// reads before paint to swap its CTA and bounce a returning user from `/` to
// `/chat`. Marketing may not open our IndexedDB (opening creates an empty DB)
// or connect to the SharedWorker, so the app publishes the one fact it can act
// on. This module is the ONLY code that touches the key — the value shape is a
// cross-repo contract, and a second writer is how it would drift.
//
// The value carries nothing else — no credentialId, no timestamp, no profile
// count — so it tells a local reader nothing the origin's IDB database names
// don't already. Keep it that way: anything added here is readable by every
// script on the marketing site.

const KEY = 'zs:app'
const VERSION = 1

export type AppHintState = 'session' | 'signed-out'

// Every access is wrapped: private-mode Safari and storage-disabled browsers
// throw on localStorage, and a hint that fails to write must never fail the
// login or logout it rides on. The reader then falls back to the new-visitor
// default, which is always safe.

export function writeAppHint(state: AppHintState): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ v: VERSION, state }))
  } catch {
    // ignore — see above.
  }
}

export function clearAppHint(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // ignore — see above.
  }
}

// Mirrors the marketing reader's tolerance: anything unrecognised reads as
// absent. Additive fields within v:1 are allowed by the contract, so extra keys
// are ignored rather than rejected.
export function readAppHint(): AppHintState | null {
  let raw: string | null
  try {
    raw = localStorage.getItem(KEY)
  } catch {
    return null
  }
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { v, state } = parsed as { v?: unknown; state?: unknown }
  if (v !== VERSION) return null
  return state === 'session' || state === 'signed-out' ? state : null
}

/**
 * Boot-time correction, run once the provider knows what is on disk. It only
 * ever DOWNGRADES: an upgrade to `session` needs proof (an unlock, or a worker
 * already holding a key), and a warm record on disk is not proof — after
 * logging out of profile A, profile B's surviving record must not flip the hint
 * back to `session` on the next page load, or the marketing landing that
 * logout just navigated to would bounce the user into a lock panel.
 *
 * `resumable`: a warm record survives on disk, or the worker holds a key.
 * `hasDeviceAccount`: the device shows account history (see the provider).
 */
export function reconcileAppHint({
  resumable,
  hasDeviceAccount,
}: {
  resumable: boolean
  hasDeviceAccount: boolean
}): void {
  const hint = readAppHint()
  if (hint === 'session' && !resumable) {
    if (hasDeviceAccount) writeAppHint('signed-out')
    else clearAppHint()
  } else if (hint === null && hasDeviceAccount) {
    writeAppHint('signed-out')
  }
}
