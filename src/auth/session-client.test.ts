import { describe, expect, it, vi } from 'vitest'
import { SessionClient } from './session-client'
import type { VaultBroadcast } from './worker-protocol'

interface SessionClientInternals {
  mode: 'fallback'
  bc: { postMessage: (message: VaultBroadcast) => void }
  events: { onCleared?: () => void }
  wireMessages(port: EventTarget): void
  handleBroadcast(data: VaultBroadcast): void
}

describe('SessionClient fallback clear propagation', () => {
  it('publishes a local clear once but does not republish a broadcast-origin clear', () => {
    const client = new SessionClient()
    const internals = client as unknown as SessionClientInternals
    const postMessage = vi.fn()
    const onCleared = vi.fn()
    const worker = new EventTarget()
    internals.mode = 'fallback'
    internals.bc = { postMessage }
    internals.events = { onCleared }
    internals.wireMessages(worker)

    worker.dispatchEvent(
      new MessageEvent('message', { data: { type: 'cleared', fromBroadcast: false } }),
    )
    expect(onCleared).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledWith({ type: 'cleared', fromBroadcast: true })

    postMessage.mockClear()
    worker.dispatchEvent(
      new MessageEvent('message', { data: { type: 'cleared', fromBroadcast: true } }),
    )
    expect(onCleared).toHaveBeenCalledTimes(2)
    expect(postMessage).not.toHaveBeenCalled()
  })

  // A tab in fallback mode can show as signed in while its own dedicated worker
  // holds nothing: `publicKey` arrives on the peer's `loaded` broadcast, the root
  // key does not. A logout there must still reach the tab that does hold the key,
  // so republish is gated on origin alone — never on "did this worker hold a key".
  it('republishes a local clear from a worker that held no key material', () => {
    const client = new SessionClient()
    const internals = client as unknown as SessionClientInternals
    const postMessage = vi.fn()
    const worker = new EventTarget()
    internals.mode = 'fallback'
    internals.bc = { postMessage }
    internals.events = {}
    internals.wireMessages(worker)

    worker.dispatchEvent(
      new MessageEvent('message', { data: { type: 'cleared', fromBroadcast: false } }),
    )
    expect(postMessage).toHaveBeenCalledWith({ type: 'cleared', fromBroadcast: true })
  })

  it('marks the worker clear triggered by another tab', () => {
    const client = new SessionClient()
    const clear = vi.spyOn(client, 'clear').mockResolvedValue()
    const internals = client as unknown as SessionClientInternals

    internals.handleBroadcast({ type: 'cleared', fromBroadcast: true })

    expect(clear).toHaveBeenCalledWith(true)
  })
})
