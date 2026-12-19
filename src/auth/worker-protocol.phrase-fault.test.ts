// @vitest-environment node
/**
 * A derivation failure that is not the SDK refusing the phrase must reach the
 * UI as an internal fault, not as "check your words". Its own file because the
 * SDK subpath is mocked for every test here.
 */
import { describe, it, expect, vi } from 'vitest'
import { handleMessage, registerPort } from './worker-protocol'
import type { MessagePortLike, VaultPortMessage, VaultRequestMessage } from './worker-protocol'

vi.mock('@txnlab/zerosignal/accounts/xhd', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@txnlab/zerosignal/accounts/xhd')>()),
  xhdRootFromPhrase: () => Promise.reject(new Error('wasm failed to load')),
}))

describe('worker-protocol loadAuxiliaryFromPhrase fault', () => {
  it('reports a plain Error from derivation as kind=internal', async () => {
    const messages: VaultPortMessage[] = []
    const port: MessagePortLike = { postMessage: (m) => void messages.push(m) }
    registerPort(port)
    handleMessage(port, {
      id: 1,
      type: 'loadAuxiliaryFromPhrase',
      phrase: 'irrelevant',
    } as VaultRequestMessage)
    await vi.waitFor(() => expect(messages.some((m) => (m as { id?: number }).id === 1)).toBe(true))
    const reply = messages.find((m) => (m as { id?: number }).id === 1) as {
      type: string
      kind: string
    }
    expect(reply.type).toBe('error')
    expect(reply.kind).toBe('internal')
  })
})
