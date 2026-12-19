// @vitest-environment node

import { beforeEach, describe, expect, it } from 'vitest'
import { handleMessage, registerPort } from './worker-protocol'
import type {
  MessagePortLike,
  VaultPortMessage,
  VaultRequest,
  VaultRequestMessage,
} from './worker-protocol'

class CapturePort implements MessagePortLike {
  messages: VaultPortMessage[] = []

  postMessage(msg: VaultPortMessage): void {
    this.messages.push(msg)
  }

  reset() {
    this.messages = []
  }
}

let port: CapturePort
let nextId = 1

function send(req: VaultRequest) {
  const msg: VaultRequestMessage = { id: nextId++, ...req } as VaultRequestMessage
  handleMessage(port, msg)
}

beforeEach(() => {
  port = new CapturePort()
  registerPort(port)
  send({ type: 'clear' })
  port.reset()
})

describe('worker clear broadcasts', () => {
  it('notifies on every clear, whether or not a key was held', () => {
    send({
      type: 'load',
      rootKey: [1, 2, 3],
      publicKey: [4, 5, 6],
      prfBytes: [7, 8, 9],
      loadedAt: 123,
    })
    port.reset()

    send({ type: 'clear' })
    expect(port.messages).toContainEqual({ type: 'cleared', fromBroadcast: false })

    // Already empty — the notification is unconditional, so a tab whose worker
    // never held the key still tells its peers to drop theirs.
    port.reset()
    send({ type: 'clear' })
    expect(port.messages).toContainEqual({ type: 'cleared', fromBroadcast: false })
  })

  it('preserves the cross-tab origin marker', () => {
    send({ type: 'loadAuxiliary', rootKey: [1, 2, 3], publicKey: [4, 5, 6] })
    port.reset()

    send({ type: 'clear', fromBroadcast: true })
    expect(port.messages).toContainEqual({ type: 'cleared', fromBroadcast: true })
  })
})
