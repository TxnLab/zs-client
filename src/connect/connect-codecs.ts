/**
 * The two codecs ZeroSignal Connect seals with: `store` for what the popup
 * keeps on this device, `note` for the funding note it writes on chain
 * (./fund-note). Separate keys, so a note lifted off the chain can never be
 * fed to a reader of the device's store, or the other way round.
 */
import algosdk from 'algosdk'

import { createAgeCodec } from '../persistence/age-codec'
import type { EncryptionCodec } from '../persistence/codec'
import { AccountChangedError } from './fund'

export interface ConnectCodecClient {
  derive(info: string): Promise<string>
  status(): Promise<{ publicKey: Uint8Array | null }>
}

// Not the default tag, which every at-rest chat record carries: each note
// puts its tag on a public chain for good.
const CODEC_OPTIONS = { aadTag: 'aad:zs' }

export async function connectCodecs(
  client: ConnectCodecClient,
  mainAddress: string,
): Promise<{ store: EncryptionCodec; note: EncryptionCodec }> {
  // The worker derives for whichever account is loaded when it is asked, and
  // another tab can load a different one: checked on both sides of the
  // derives, a switch between them cannot hand back another account's keys.
  async function assertSameAccount(): Promise<void> {
    const { publicKey } = await client.status()
    if (publicKey === null || algosdk.encodeAddress(publicKey) !== mainAddress) {
      throw new AccountChangedError()
    }
  }

  await assertSameAccount()
  const storeIdentity = await client.derive('dek.connect')
  const noteIdentity = await client.derive('dek.connect.note')
  await assertSameAccount()
  const [store, note] = await Promise.all([
    createAgeCodec(storeIdentity, CODEC_OPTIONS),
    createAgeCodec(noteIdentity, CODEC_OPTIONS),
  ])
  return { store, note }
}

export interface AuxiliaryCodecClient {
  derive(info: string, slot: 'auxiliary'): Promise<string>
  status(): Promise<{ auxiliaryPublicKey: Uint8Array | null }>
}

/**
 * The `store` codec of the account an account move is leaving, whose key the
 * worker holds in its auxiliary slot while the primary slot is empty. Checked
 * around the derive as `connectCodecs` checks the primary: another tab can
 * load a different account into that slot.
 */
export async function auxiliaryStoreCodec(
  client: AuxiliaryCodecClient,
  sourceAddress: string,
): Promise<EncryptionCodec> {
  async function assertSameAccount(): Promise<void> {
    const { auxiliaryPublicKey } = await client.status()
    if (
      auxiliaryPublicKey === null ||
      algosdk.encodeAddress(auxiliaryPublicKey) !== sourceAddress
    ) {
      throw new AccountChangedError()
    }
  }

  await assertSameAccount()
  const identity = await client.derive('dek.connect', 'auxiliary')
  await assertSameAccount()
  return createAgeCodec(identity, CODEC_OPTIONS)
}
