import { base64 } from '@scure/base'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createAgeCodec } from '../persistence/age-codec'
import type { EncryptionCodec } from '../persistence/codec'
import { deriveAgeIdentityFromRootKey } from './age-identity'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT, setActiveCredentialId } from './active-credential'
import { DISPLAY_NAME_MAX, useDisplayName } from './display-name'

const ROOT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 7 + 0x11) & 0xff))
const CRED = 'display-name-cred'
const KEY = `hayai:displayNameEnc:${CRED}`
const AAD = new TextEncoder().encode('profile:displayName')

async function codec() {
  return createAgeCodec(deriveAgeIdentityFromRootKey(ROOT_KEY, 'dek.content'))
}

beforeEach(() => {
  localStorage.clear()
  setActiveCredentialId(CRED)
})

// localStorage is one of the external formats held fixed at base64 through the
// at-rest bytes migration: the
// codec returns bytes, and the hook encodes at the boundary so the stored entry
// is the same string a string-era build wrote and reads back on either.
describe('useDisplayName — at-rest shape', () => {
  it('stores the name as base64 text that the codec opens', async () => {
    const c = await codec()
    const { result } = renderHook(() => useDisplayName(c))
    await waitFor(() => expect(result.current.loaded).toBe(true))

    act(() => result.current.setName('Alice'))
    await waitFor(() => expect(localStorage.getItem(KEY)).not.toBeNull())

    const stored = localStorage.getItem(KEY)!
    expect(typeof stored).toBe('string')
    // Canonical base64 of real AGE bytes, not a stringified byte object.
    expect(base64.encode(base64.decode(stored))).toBe(stored)
    expect(new TextDecoder().decode(base64.decode(stored).subarray(0, 22))).toBe(
      'age-encryption.org/v1\n',
    )
    await expect(c.decrypt(stored, AAD)).resolves.toBe('Alice')
    await waitFor(() => expect(result.current.name).toBe('Alice'))
  })

  it('reads back an entry a string-era build wrote', async () => {
    const c = await codec()
    localStorage.setItem(KEY, base64.encode(await c.encrypt('Bob', AAD)))
    const { result } = renderHook(() => useDisplayName(c))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.name).toBe('Bob')
  })

  // The token check sits between the encrypt and the (now base64) write, and
  // it has to stay there: with two keystrokes in flight, the older encrypt
  // resolving LAST must not overwrite the newer name. Pinned with a codec whose
  // encrypts are released by hand, in the wrong order.
  it('never commits a superseded keystroke, even when its encrypt resolves last', async () => {
    const c = await codec()
    const gates = new Map<string, () => void>()
    const gated: EncryptionCodec = {
      encrypt: async (plaintext, aad) => {
        const ct = await c.encrypt(plaintext, aad)
        await new Promise<void>((resolve) => gates.set(plaintext, resolve))
        return ct
      },
      decrypt: (ct, aad) => c.decrypt(ct, aad),
    }
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    try {
      const { result } = renderHook(() => useDisplayName(gated))
      await waitFor(() => expect(result.current.loaded).toBe(true))

      act(() => {
        result.current.setName('a')
        result.current.setName('ab')
      })
      await waitFor(() => expect(gates.size).toBe(2))
      gates.get('ab')!()
      await waitFor(() => expect(localStorage.getItem(KEY)).not.toBeNull())
      gates.get('a')!()
      await new Promise((r) => setTimeout(r, 20))

      await expect(c.decrypt(localStorage.getItem(KEY)!, AAD)).resolves.toBe('ab')
      expect(setItem.mock.calls.filter(([k]) => k === KEY)).toHaveLength(1)
      await waitFor(() => expect(result.current.name).toBe('ab'))
    } finally {
      setItem.mockRestore()
    }
  })
})

describe('useDisplayName — what reaches the codec', () => {
  async function spied() {
    const c = await codec()
    const encrypt = vi.fn(c.encrypt)
    const spy: EncryptionCodec = { encrypt, decrypt: (ct, aad) => c.decrypt(ct, aad) }
    return { c, encrypt, spy }
  }

  it('caps the name at DISPLAY_NAME_MAX before encrypting', async () => {
    const { c, encrypt, spy } = await spied()
    const { result } = renderHook(() => useDisplayName(spy))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setName('x'.repeat(DISPLAY_NAME_MAX + 1)))
    await waitFor(() => expect(localStorage.getItem(KEY)).not.toBeNull())
    expect(DISPLAY_NAME_MAX).toBe(40)
    expect(encrypt).toHaveBeenCalledWith('x'.repeat(40), expect.anything())
    await expect(c.decrypt(localStorage.getItem(KEY)!, AAD)).resolves.toHaveLength(DISPLAY_NAME_MAX)
  })

  it('clears a stored name on whitespace, without encrypting anything', async () => {
    const { c, encrypt, spy } = await spied()
    localStorage.setItem(KEY, base64.encode(await c.encrypt('Alice', AAD)))
    const { result } = renderHook(() => useDisplayName(spy))
    await waitFor(() => expect(result.current.name).toBe('Alice'))
    act(() => result.current.setName('   '))
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull())
    expect(encrypt).not.toHaveBeenCalled()
    await waitFor(() => expect(result.current.name).toBe(''))
  })
})

describe('useDisplayName — a failed write', () => {
  // No codec, non-blank name: encrypted-or-not-at-all means neither a write nor
  // a change broadcast — a listener re-reading on that event would find nothing.
  it('neither writes nor broadcasts when there is no codec', async () => {
    const onChange = vi.fn()
    window.addEventListener('zs:displayName-change', onChange)
    try {
      const { result } = renderHook(() => useDisplayName(null))
      await waitFor(() => expect(result.current.loaded).toBe(true))
      act(() => result.current.setName('Ada'))
      await new Promise((r) => setTimeout(r, 10))
      expect(onChange).not.toHaveBeenCalled()
      expect(localStorage.getItem(KEY)).toBeNull()
    } finally {
      window.removeEventListener('zs:displayName-change', onChange)
    }
  })

  it('still broadcasts the change event, and writes nothing', async () => {
    const c = await codec()
    const failing: EncryptionCodec = {
      encrypt: async () => {
        throw new Error('encrypt failed')
      },
      decrypt: (ct, aad) => c.decrypt(ct, aad),
    }
    const onChange = vi.fn()
    window.addEventListener('zs:displayName-change', onChange)
    try {
      const { result } = renderHook(() => useDisplayName(failing))
      await waitFor(() => expect(result.current.loaded).toBe(true))
      act(() => result.current.setName('Alice'))
      await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
      expect(localStorage.getItem(KEY)).toBeNull()
    } finally {
      window.removeEventListener('zs:displayName-change', onChange)
    }
  })
})

describe('useDisplayName — load sequencing', () => {
  it('stays unloaded while a stored name waits for its codec', async () => {
    const c = await codec()
    localStorage.setItem(KEY, base64.encode(await c.encrypt('Alice', AAD)))
    const { result, rerender } = renderHook(
      ({ codec }: { codec: EncryptionCodec | null }) => useDisplayName(codec),
      { initialProps: { codec: null as EncryptionCodec | null } },
    )
    await new Promise((r) => setTimeout(r, 10))
    expect(result.current.loaded).toBe(false)
    expect(result.current.name).toBe('')
    rerender({ codec: c })
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.name).toBe('Alice')
  })

  // A decrypt that resolves after its effect was torn down (codec swap,
  // profile switch) must not overwrite the newer effect's result.
  it('discards a decrypt that resolves after the codec changed', async () => {
    const c = await codec()
    localStorage.setItem(KEY, base64.encode(await c.encrypt('bob', AAD)))
    let releaseStale: (name: string) => void = () => {}
    const stale: EncryptionCodec = {
      encrypt: (p, aad) => c.encrypt(p, aad),
      decrypt: () => new Promise<string>((resolve) => (releaseStale = resolve)),
    }
    const { result, rerender } = renderHook(
      ({ codec }: { codec: EncryptionCodec }) => useDisplayName(codec),
      { initialProps: { codec: stale } },
    )
    rerender({ codec: c })
    await waitFor(() => expect(result.current.name).toBe('bob'))
    act(() => releaseStale('alice'))
    await new Promise((r) => setTimeout(r, 10))
    expect(result.current.name).toBe('bob')
  })
})

describe('useDisplayName — lifecycle', () => {
  it('resolves an empty stored entry to unset without a codec', async () => {
    localStorage.setItem(KEY, '')
    const { result } = renderHook(() => useDisplayName(null))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.name).toBe('')
  })

  it('discards a decrypt that fails after the codec changed', async () => {
    const c = await codec()
    localStorage.setItem(KEY, base64.encode(await c.encrypt('Alice', AAD)))
    let failStale: (err: Error) => void = () => {}
    const stale: EncryptionCodec = {
      encrypt: (p, aad) => c.encrypt(p, aad),
      decrypt: () => new Promise<string>((_, reject) => (failStale = reject)),
    }
    const { result, rerender } = renderHook(
      ({ codec }: { codec: EncryptionCodec }) => useDisplayName(codec),
      { initialProps: { codec: stale } },
    )
    rerender({ codec: c })
    await waitFor(() => expect(result.current.name).toBe('Alice'))
    act(() => failStale(new Error('stale')))
    await new Promise((r) => setTimeout(r, 10))
    expect(result.current.name).toBe('Alice')
  })

  it('re-reads the entry when the active profile changes', async () => {
    const c = await codec()
    localStorage.setItem(KEY, base64.encode(await c.encrypt('Alice', AAD)))
    localStorage.setItem(`hayai:displayNameEnc:other`, base64.encode(await c.encrypt('Bob', AAD)))
    const { result } = renderHook(() => useDisplayName(c))
    await waitFor(() => expect(result.current.name).toBe('Alice'))
    act(() => setActiveCredentialId('other'))
    await waitFor(() => expect(result.current.name).toBe('Bob'))
    // The setter already broadcasts; a bare event on the same key must also
    // re-read, since another tab's setter is not this module's.
    localStorage.setItem(`hayai:displayNameEnc:other`, base64.encode(await c.encrypt('Bobby', AAD)))
    act(() => window.dispatchEvent(new Event(ACTIVE_CREDENTIAL_CHANGE_EVENT)))
    await waitFor(() => expect(result.current.name).toBe('Bobby'))
  })

  it('re-reads the entry on a cross-tab storage event', async () => {
    const c = await codec()
    const { result } = renderHook(() => useDisplayName(c))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    localStorage.setItem(KEY, base64.encode(await c.encrypt('Carol', AAD)))
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: KEY })))
    await waitFor(() => expect(result.current.name).toBe('Carol'))
  })

  it('writes with the codec that arrived after mount', async () => {
    const c = await codec()
    const { result, rerender } = renderHook(
      ({ codec }: { codec: EncryptionCodec | null }) => useDisplayName(codec),
      { initialProps: { codec: null as EncryptionCodec | null } },
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))
    rerender({ codec: c })
    act(() => result.current.setName('Dana'))
    await waitFor(() => expect(localStorage.getItem(KEY)).not.toBeNull())
    await expect(c.decrypt(localStorage.getItem(KEY)!, AAD)).resolves.toBe('Dana')
  })
})

describe('useDisplayName — profile and teardown edges', () => {
  it('writes under the profile that was being edited, even if the profile switches mid-encrypt', async () => {
    const c = await codec()
    let release: () => void = () => {}
    const gated: EncryptionCodec = {
      encrypt: async (p, aad) => {
        const ct = await c.encrypt(p, aad)
        await new Promise<void>((resolve) => (release = resolve))
        return ct
      },
      decrypt: (ct, aad) => c.decrypt(ct, aad),
    }
    const { result } = renderHook(() => useDisplayName(gated))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setName('Zed'))
    await new Promise((r) => setTimeout(r, 10))
    act(() => setActiveCredentialId('other-profile'))
    release()
    await waitFor(() => expect(localStorage.getItem(KEY)).not.toBeNull())
    expect(localStorage.getItem('hayai:displayNameEnc:other-profile')).toBeNull()
    await expect(c.decrypt(localStorage.getItem(KEY)!, AAD)).resolves.toBe('Zed')
  })

  it('broadcasts the change synchronously at the end of the write, not on a timer', async () => {
    vi.useFakeTimers()
    const onChange = vi.fn()
    window.addEventListener('zs:displayName-change', onChange)
    try {
      const immediate: EncryptionCodec = {
        encrypt: async () => new Uint8Array([1, 2, 3]),
        decrypt: async () => 'x',
      }
      const { result } = renderHook(() => useDisplayName(immediate))
      act(() => result.current.setName('Ada'))
      await act(async () => {
        for (let i = 0; i < 10; i++) await Promise.resolve()
      })
      // Timers are frozen, so a deferred dispatch could not have fired yet.
      expect(onChange).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('zs:displayName-change', onChange)
      vi.useRealTimers()
    }
  })

  it('removes every listener on unmount', async () => {
    const c = await codec()
    const removed = vi.spyOn(window, 'removeEventListener')
    try {
      const { unmount } = renderHook(() => useDisplayName(c))
      unmount()
      const names = removed.mock.calls.map(([name]) => name)
      expect(names).toEqual(
        expect.arrayContaining([
          'zs:displayName-change',
          ACTIVE_CREDENTIAL_CHANGE_EVENT,
          'storage',
        ]),
      )
    } finally {
      removed.mockRestore()
    }
  })

  it('refuses to write with no active profile', async () => {
    const c = await codec()
    const encrypt = vi.fn(c.encrypt)
    const { result } = renderHook(() => useDisplayName({ encrypt, decrypt: c.decrypt }))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => setActiveCredentialId(null))
    act(() => result.current.setName('Nobody'))
    await new Promise((r) => setTimeout(r, 10))
    expect(encrypt).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
  })
})

describe('useDisplayName — storage that throws', () => {
  it('reads as unset when localStorage itself throws', async () => {
    const c = await codec()
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    try {
      const { result } = renderHook(() => useDisplayName(c))
      await waitFor(() => expect(result.current.loaded).toBe(true))
      expect(result.current.name).toBe('')
    } finally {
      getItem.mockRestore()
    }
  })
})

describe('useDisplayName — cap and write ordering', () => {
  // The cap counts UTF-16 code units, the same unit `maxLength` on an input
  // counts. Pinned as the contract so a switch to code points is deliberate.
  it('stores the name raw, trailing whitespace included', async () => {
    const c = await codec()
    const { result } = renderHook(() => useDisplayName(c))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setName('Ada '))
    await waitFor(() => expect(result.current.name).toBe('Ada '))
    await expect(c.decrypt(localStorage.getItem(KEY)!, AAD)).resolves.toBe('Ada ')
  })

  it('caps at 40 code units, so 40 emoji store as 20', async () => {
    const c = await codec()
    const { result } = renderHook(() => useDisplayName(c))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setName('\u{1F389}'.repeat(40)))
    await waitFor(() => expect(localStorage.getItem(KEY)).not.toBeNull())
    await expect(c.decrypt(localStorage.getItem(KEY)!, AAD)).resolves.toBe('\u{1F389}'.repeat(20))
  })

  it('still broadcasts when clearing throws', async () => {
    const c = await codec()
    localStorage.setItem(KEY, base64.encode(await c.encrypt('Alice', AAD)))
    const onChange = vi.fn()
    window.addEventListener('zs:displayName-change', onChange)
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    try {
      const { result } = renderHook(() => useDisplayName(c))
      await waitFor(() => expect(result.current.name).toBe('Alice'))
      act(() => result.current.setName(''))
      await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    } finally {
      removeItem.mockRestore()
      window.removeEventListener('zs:displayName-change', onChange)
    }
  })

  it('has landed the write by the time the change event fires', async () => {
    const c = await codec()
    let seenAtEvent: string | null = 'unset'
    const onChange = () => {
      seenAtEvent = localStorage.getItem(KEY)
    }
    window.addEventListener('zs:displayName-change', onChange)
    try {
      const { result } = renderHook(() => useDisplayName(c))
      await waitFor(() => expect(result.current.loaded).toBe(true))
      act(() => result.current.setName('Ada'))
      await waitFor(() => expect(seenAtEvent).not.toBe('unset'))
      expect(seenAtEvent).not.toBeNull()
      await expect(c.decrypt(seenAtEvent!, AAD)).resolves.toBe('Ada')
    } finally {
      window.removeEventListener('zs:displayName-change', onChange)
    }
  })
})
