// Per-account "display name" preference — what the user would like to be called
// on THIS profile. Used to personalize the empty-state greeting, e.g.
// "Good evening, Alice." when set.
//
// PRIVACY: the name is the first identifying datum we persist, so it is
// AGE-ENCRYPTED at rest under the same account codec as conversations — never
// stored in plaintext. The ciphertext lives in a credentialId-keyed localStorage
// entry (`hayai:displayNameEnc:<credentialId>`); decrypting it requires the
// account's unlocked codec, so a different profile sharing the same OS user /
// browser profile can't read it (the codec identity is per-account). A blank
// entry is removed outright.

import { base64 } from '@scure/base'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { EncryptionCodec } from '../persistence/codec'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT, getActiveCredentialId } from './active-credential'

const STORAGE_PREFIX = 'hayai:displayNameEnc'
const CHANGE_EVENT = 'zs:displayName-change'
const AAD = new TextEncoder().encode('profile:displayName')

/** Defensive cap so a pasted essay can't bloat the greeting or storage. */
export const DISPLAY_NAME_MAX = 40

function storageKeyFor(credentialId: string | null): string | null {
  return credentialId ? `${STORAGE_PREFIX}:${credentialId}` : null
}

function readCiphertext(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const key = storageKeyFor(getActiveCredentialId())
    return key ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}

/**
 * Encrypt + persist the active profile's name (capped). A blank entry clears it.
 * Without a codec we refuse to write — the privacy posture is encrypted-or-not-
 * at-all, never plaintext. `token`/`current` give last-write-wins so out-of-order
 * encrypt completions from rapid typing can't commit a stale value.
 */
async function persistDisplayName(
  value: string,
  codec: EncryptionCodec | null,
  token: number,
  current: () => number,
): Promise<void> {
  const key = storageKeyFor(getActiveCredentialId())
  if (!key || typeof localStorage === 'undefined') return
  try {
    if (value.trim().length === 0) {
      if (token !== current()) return
      localStorage.removeItem(key)
    } else if (codec) {
      const ciphertext = await codec.encrypt(value, AAD)
      if (token !== current()) return // a newer keystroke superseded this write
      // localStorage holds strings; base64 here keeps the stored value
      // byte-identical to what string-era builds wrote, so a profile switch or
      // a rollback reads the same entry.
      localStorage.setItem(key, base64.encode(ciphertext))
    } else {
      return // no codec → cannot encrypt; never fall back to plaintext
    }
  } catch {
    // Quota / private-mode — best effort; still broadcast so the tab re-reads.
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGE_EVENT))
}

export interface DisplayNameState {
  /** Decrypted name (raw, untrimmed); '' when unset or not yet loaded. */
  name: string
  /** True once a load attempt resolves (decrypt done, or nothing to decrypt). */
  loaded: boolean
  /** Encrypt + persist a new name for the active account. */
  setName: (raw: string) => void
}

/**
 * Reactive, encrypted accessor for the active profile's display name. Pass the
 * account codec (`useCodec()` where it's guaranteed, or `useContext(CodecContext)`
 * where it may be null pre-unlock / in tests). Re-decrypts on same-tab edits,
 * profile switches, cross-tab writes, and when the codec becomes available.
 */
export function useDisplayName(codec: EncryptionCodec | null): DisplayNameState {
  const [name, setNameValue] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const bump = () => setReloadTick((t) => t + 1)
    window.addEventListener(CHANGE_EVENT, bump)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, bump)
    window.addEventListener('storage', bump)
    return () => {
      window.removeEventListener(CHANGE_EVENT, bump)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, bump)
      window.removeEventListener('storage', bump)
    }
  }, [])

  // Load + decrypt. Nothing stored → resolve to unset immediately (no codec
  // needed, which keeps tests with a null codec working). A foreign/corrupt
  // blob (e.g. another profile's) fails decryption and reads as unset.
  useEffect(() => {
    let cancelled = false
    const ciphertext = readCiphertext()
    if (!ciphertext) {
      setNameValue('')
      setLoaded(true)
      return
    }
    if (!codec) {
      setNameValue('')
      setLoaded(false)
      return
    }
    void codec.decrypt(ciphertext, AAD).then(
      (plaintext) => {
        if (!cancelled) {
          setNameValue(plaintext)
          setLoaded(true)
        }
      },
      () => {
        if (!cancelled) {
          setNameValue('')
          setLoaded(true)
        }
      },
    )
    return () => {
      cancelled = true
    }
  }, [codec, reloadTick])

  const writeTokenRef = useRef(0)
  const setName = useCallback(
    (raw: string) => {
      const token = ++writeTokenRef.current
      void persistDisplayName(
        raw.slice(0, DISPLAY_NAME_MAX),
        codec,
        token,
        () => writeTokenRef.current,
      )
    },
    [codec],
  )

  return { name, loaded, setName }
}
