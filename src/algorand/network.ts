/**
 * Which Algorand network this build targets. Apart from ./algod so the session
 * worker can read it without the algod client's imports.
 */
export type Network = 'localnet' | 'testnet' | 'mainnet'

export function resolveNetwork(): Network {
  const rawNetwork = (import.meta.env.VITE_ALGOD_NETWORK ?? 'testnet').toLowerCase()
  if (rawNetwork !== 'localnet' && rawNetwork !== 'testnet' && rawNetwork !== 'mainnet') {
    throw new Error(
      `VITE_ALGOD_NETWORK must be localnet|testnet|mainnet (case-insensitive), got ${JSON.stringify(rawNetwork)}`,
    )
  }
  return rawNetwork as Network
}

/**
 * The genesis hash every transaction on `network` must carry, base64 as algod
 * reports it; null for localnet, whose genesis is made fresh by each reset.
 */
export function genesisHashBase64Of(network: Network): string | null {
  switch (network) {
    case 'mainnet':
      return 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='
    case 'testnet':
      return 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='
    case 'localnet':
      return null
  }
}

/**
 * {@link genesisHashBase64Of} as its 32 bytes. Decoded per call: the session
 * worker imports this file, and a module-scope decode would ship in it.
 */
export function genesisHashOf(network: Network): Uint8Array | null {
  const base64 = genesisHashBase64Of(network)
  if (base64 === null) return null
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
}
