import 'fake-indexeddb/auto'
import algosdk from 'algosdk'
import { expect, it, vi } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'

vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 1001n }))

import { listGrantNames, onGrantNamesChanged } from './agent-names'
import { renameGrant } from './agent-rename'
import { connectCodecs } from './connect-codecs'

const MAIN_KEY = new Uint8Array(32).fill(1)
const MAIN = algosdk.encodeAddress(MAIN_KEY)
const client = {
  status: async () => ({ publicKey: MAIN_KEY }),
  derive: async (info: string) => deriveAgeIdentityFromRootKey(new Uint8Array(32).fill(8), info),
}

it('gives the grant its name here, and has it sent to the user’s other devices', async () => {
  const names = async () =>
    (await listGrantNames('cred', (await connectCodecs(client, MAIN)).store)).map((n) => n.name)
  let atChange: Promise<string[]> | undefined
  onGrantNamesChanged(() => (atChange = names()))
  const args = { client, mainAddress: MAIN, credentialId: 'cred', grantId: '7' }
  await renameGrant({ ...args, network: 'testnet' }, 'Deploys')
  expect(await atChange).toEqual(['Deploys'])
  expect(await listGrantNames('cred', (await connectCodecs(client, MAIN)).store)).toMatchObject([
    { network: 'testnet', escrowAppId: '1001', grantId: '7', name: 'Deploys' },
  ])
  onGrantNamesChanged(null)
})
