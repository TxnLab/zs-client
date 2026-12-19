// @vitest-environment node
import { xhdSigner } from '@txnlab/zerosignal/accounts/xhd'
import algosdk from 'algosdk'
import { expect, it } from 'vitest'

import { deriveSessionMaterial } from './crypto'
import { SessionClient } from './session-client'
import {
  handleMessage,
  registerPort,
  type MessagePortLike,
  type VaultPortMessage,
  type VaultRequestMessage,
} from './worker-protocol'

interface SessionClientInternals {
  port: unknown
  wireMessages(port: EventTarget): void
}

// The client wired to the real worker handler, as the SharedWorker connects
// them, with every request it posts recorded.
function connected() {
  const client = new SessionClient()
  const internals = client as unknown as SessionClientInternals
  const tab = new EventTarget()
  const posted: VaultRequestMessage[] = []
  const worker: MessagePortLike = {
    postMessage: (msg: VaultPortMessage) =>
      tab.dispatchEvent(new MessageEvent('message', { data: msg })),
  }
  registerPort(worker)
  internals.port = {
    postMessage: (msg: VaultRequestMessage) => {
      posted.push(msg)
      handleMessage(worker, msg)
    },
  }
  internals.wireMessages(tab)
  return { client, posted }
}

it('signs a reserve digest as the SDK’s signer does, through the untagged call', async () => {
  const prf = new Uint8Array(32).fill(3)
  const { rootKey, publicKey } = await deriveSessionMaterial(prf)
  const { client, posted } = connected()
  await client.load(rootKey, publicKey, prf)

  const digest = new Uint8Array(32).map((_, i) => i)
  digest.set(new TextEncoder().encode('MX'))
  const sig = await client.signBytes(digest)

  const sdk = xhdSigner({ rootKey, publicKey, address: algosdk.encodeAddress(publicKey) })
  expect(sig).toEqual(await sdk.signBytes(sdk.address, digest))
  expect(posted.at(-1)).toEqual({
    id: expect.any(Number),
    type: 'signBytes',
    digest: Array.from(digest),
  })
})
