// Per-profile localStorage mirror of the warm-session record's pub-side
// selection state — selectedOperatorId / selectedModelId / autoMode /
// selectedRequireTee.
//
// Why a mirror at all: the warm record (src/auth/idb.ts) holds the live
// selection during an unlocked session, but is deleted on every logout
// (explicit or watchdog-'logout' posture). Without a mirror, the next
// warmStart cold-fallback path rebuilds with cold-start defaults
// (autoMode: true, null selection), so a profile's selection does not
// survive its own logout. That is a
// preferences axis: how the user drives that profile should follow the
// profile, not the device. We mirror on every updateSelectedModel write
// and restore on coldStart / warmStart cold-fallback before falling back
// to defaults.
//
// Storage layout: `hayai:pubSideSelection:<credentialId>` is a JSON blob
// `{ operatorId: string|null, modelId: string|null, autoMode: boolean,
// requireTee: boolean }`.
// `operatorId` is the bigint serialised to base-10 string (JSON cannot
// carry bigints natively). Parsing failures, missing fields, and absent
// records all fall back to defaults — same safe-default posture as the
// settings modules.
//
// The mirror is preserved across logout (the IDB warm record is the
// thing that gets deleted; the localStorage entry survives so the
// selection comes back on next login). Per the partitioning decision,
// the unkeyed legacy fallback used by the other per-profile settings
// does NOT apply here — this state has never lived in unkeyed
// localStorage; the IDB warm record is the only legacy source, and it
// is gone by the time this restore path runs.

export interface PubSideSelection {
  operatorId: bigint | null
  modelId: string | null
  autoMode: boolean
  /** The attested-node pin for this selection (the picker's badged row). Absent
   *  or malformed reads as `false`, matching this module's safe-default posture
   *  — and the safe default for a routing constraint is the unpinned one, since
   *  a pin the user never chose strands them on an empty candidate list. */
  requireTee: boolean
}

const STORAGE_KEY_PREFIX = 'hayai:pubSideSelection'

function key(credentialId: string): string {
  return `${STORAGE_KEY_PREFIX}:${credentialId}`
}

export function writePubSideSelection(credentialId: string, selection: PubSideSelection): void {
  if (typeof localStorage === 'undefined') return
  try {
    const payload = {
      operatorId: selection.operatorId === null ? null : selection.operatorId.toString(),
      modelId: selection.modelId,
      autoMode: selection.autoMode,
      requireTee: selection.requireTee,
    }
    localStorage.setItem(key(credentialId), JSON.stringify(payload))
  } catch {
    // Private-mode browsers throw on writes; quota errors also surface
    // here. The IDB warm record is still the authoritative live store,
    // so a mirror failure only costs the next-logout survival — not
    // mid-session correctness.
  }
}

export function readPubSideSelection(credentialId: string): PubSideSelection | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(key(credentialId))
    if (raw === null) return null
    const parsed = JSON.parse(raw) as {
      operatorId?: string | null
      modelId?: string | null
      autoMode?: boolean
      requireTee?: boolean
    }
    let operatorId: bigint | null = null
    if (typeof parsed.operatorId === 'string' && parsed.operatorId.length > 0) {
      try {
        operatorId = BigInt(parsed.operatorId)
      } catch {
        operatorId = null
      }
    }
    const modelId =
      typeof parsed.modelId === 'string' && parsed.modelId.length > 0 ? parsed.modelId : null
    const autoMode = typeof parsed.autoMode === 'boolean' ? parsed.autoMode : false
    const requireTee = typeof parsed.requireTee === 'boolean' ? parsed.requireTee : false
    return { operatorId, modelId, autoMode, requireTee }
  } catch {
    return null
  }
}
