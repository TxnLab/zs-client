import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'
import { afterEach, describe, expect, it } from 'vitest'

import { createAgeCodec } from '../../persistence/age-codec.ts'
import { deriveAgeIdentityFromRootKey } from '../../auth/age-identity.ts'
import type { EncryptionCodec } from '../../persistence/codec.ts'
import {
  dropUserPromptCodec,
  getGlobalUserPromptSync,
  installUserPromptCodec,
  loadGlobalUserPrompt,
  saveGlobalUserPrompt,
} from './store.ts'

let credSeq = 0
function freshCredentialId(): string {
  credSeq += 1
  return `cred-${credSeq}`
}

function rootKey(fill: number): Uint8Array {
  return new Uint8Array(32).fill(fill)
}

// The global prompt reuses the dek.content codec; distinct root keys stand in
// for distinct profiles (independent DEKs, so a cross-profile record can't
// decrypt).
async function codecFor(seed: number): Promise<EncryptionCodec> {
  const identity = deriveAgeIdentityFromRootKey(rootKey(seed), 'dek.content')
  return createAgeCodec(identity)
}

afterEach(() => {
  dropUserPromptCodec()
})

describe('global user-prompt store', () => {
  it('round-trips an encrypted prompt and warms the sync cache', async () => {
    const cid = freshCredentialId()
    installUserPromptCodec(await codecFor(1), cid)
    await saveGlobalUserPrompt('I am a physician in Boston.')

    // The save updates the in-memory cache directly.
    expect(getGlobalUserPromptSync()).toBe('I am a physician in Boston.')

    // Cold reload: module state reset (drop), then re-install for the same
    // profile. The sync cache starts empty and the warm read repopulates it.
    dropUserPromptCodec()
    installUserPromptCodec(await codecFor(1), cid)
    expect(getGlobalUserPromptSync()).toBe('')
    expect(await loadGlobalUserPrompt()).toBe('I am a physician in Boston.')
    expect(getGlobalUserPromptSync()).toBe('I am a physician in Boston.')
  })

  it('retains the warm cache across a same-profile codec re-install (effect re-run)', async () => {
    const cid = freshCredentialId()
    installUserPromptCodec(await codecFor(1), cid)
    await saveGlobalUserPrompt('kept warm')
    // A React-effect re-derivation re-installs the same profile's codec; the
    // valid warm cache must survive (no needless IDB round-trip on every render).
    installUserPromptCodec(await codecFor(1), cid)
    expect(getGlobalUserPromptSync()).toBe('kept warm')
  })

  it('returns "" for a profile that never set a prompt (opt-in, no default)', async () => {
    installUserPromptCodec(await codecFor(1), freshCredentialId())
    expect(await loadGlobalUserPrompt()).toBe('')
    expect(getGlobalUserPromptSync()).toBe('')
  })

  it('loadGlobalUserPrompt is "" when no codec is installed', async () => {
    dropUserPromptCodec()
    expect(await loadGlobalUserPrompt()).toBe('')
  })

  it('saveGlobalUserPrompt throws when no profile is active', async () => {
    dropUserPromptCodec()
    await expect(saveGlobalUserPrompt('x')).rejects.toThrow()
  })

  it('getGlobalUserPromptSync is "" after the codec is dropped (logout)', async () => {
    const cid = freshCredentialId()
    installUserPromptCodec(await codecFor(1), cid)
    await saveGlobalUserPrompt('remembered')
    expect(getGlobalUserPromptSync()).toBe('remembered')
    dropUserPromptCodec()
    expect(getGlobalUserPromptSync()).toBe('')
  })

  describe('profile isolation', () => {
    it("profile A's prompt never renders for profile B (fails closed under B's DEK)", async () => {
      const cidA = freshCredentialId()
      installUserPromptCodec(await codecFor(1), cidA)
      await saveGlobalUserPrompt("profile A's private prompt")

      // Profile B: different DEK, different per-profile DB. B sees nothing.
      const cidB = freshCredentialId()
      installUserPromptCodec(await codecFor(2), cidB)
      expect(getGlobalUserPromptSync()).toBe('')
      expect(await loadGlobalUserPrompt()).toBe('')
    })

    it('a record sealed under one DEK does not decrypt under a sibling DEK on the same DB name', async () => {
      // Same credentialId (same DB name) but a different root key — a cross-DEK
      // read must fail closed to '' rather than throw or leak.
      const cid = freshCredentialId()
      installUserPromptCodec(await codecFor(1), cid)
      await saveGlobalUserPrompt('sealed under DEK 1')

      installUserPromptCodec(await codecFor(2), cid)
      expect(await loadGlobalUserPrompt()).toBe('')
    })
  })
})

// `loadGlobalUserPrompt` returns
// '' on any decrypt failure, so byte-intolerance here reads as "the user
// cleared their system prompt" — and the next save overwrites it for good.
describe('legacy string-shaped ciphertext', () => {
  // No exported ciphertext writer, so the record is rewritten in place through
  // raw IDB — the same bytes the write flip would have stored.
  function rewriteAsLegacyString(cid: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(`hayai-userprompt-${cid}`, 1)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction('prompt', 'readwrite')
        const store = tx.objectStore('prompt')
        const get = store.get('global')
        get.onsuccess = () => {
          // The write flip: what a fresh save stores is the ciphertext itself.
          // Without these assertions the helper can be neutered to put the
          // bytes back unchanged and the whole legacy-shape suite stays green.
          expect(ArrayBuffer.isView(get.result)).toBe(true)
          const text = base64.encode(get.result as Uint8Array)
          expect(typeof text).toBe('string')
          store.put(text, 'global')
        }
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error)
      }
    })
  }

  it('loads a string-shaped prompt record', async () => {
    const cid = freshCredentialId()
    installUserPromptCodec(await codecFor(7), cid)
    await saveGlobalUserPrompt('I am a physician in Boston.')
    await rewriteAsLegacyString(cid)

    dropUserPromptCodec()
    installUserPromptCodec(await codecFor(7), cid)
    expect(await loadGlobalUserPrompt()).toBe('I am a physician in Boston.')
    expect(getGlobalUserPromptSync()).toBe('I am a physician in Boston.')
  })

  it('still fails closed on a string-shaped record from another profile', async () => {
    const cid = freshCredentialId()
    installUserPromptCodec(await codecFor(7), cid)
    await saveGlobalUserPrompt('profile seven')
    await rewriteAsLegacyString(cid)

    dropUserPromptCodec()
    installUserPromptCodec(await codecFor(8), cid)
    expect(await loadGlobalUserPrompt()).toBe('')
  })
})
