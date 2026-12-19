import { afterEach, describe, expect, it, vi } from 'vitest'

const { readConfig } = vi.hoisted(() => ({ readConfig: vi.fn() }))
vi.mock('@txnlab/zerosignal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@txnlab/zerosignal')>()),
  readSolanaConfig: readConfig,
}))

// setup-env imported this module, through discovery.ts, with the real SDK
// before the mock above existed; a fresh module graph is the one that sees it.
vi.resetModules()
const { resolveNetwork, solanaDevnet, solanaLocalnet } = await import('@txnlab/zerosignal')
const DEVNET_PROGRAM = resolveNetwork(solanaDevnet()).program
const { __resetSolanaReaderForTests, readSolanaProgramConfig, solanaProgramConfig, solanaReader } =
  await import('./solana-reader.ts')

afterEach(() => {
  __resetSolanaReaderForTests()
  readConfig.mockReset()
})

describe('solanaProgramConfig', () => {
  it('reads the program’s Config once per network', async () => {
    readConfig.mockResolvedValue({ feeBps: 1000 })
    const devnet = solanaDevnet()
    expect(await solanaProgramConfig(devnet)).toEqual({ feeBps: 1000 })
    await solanaProgramConfig(devnet)
    expect(readConfig).toHaveBeenCalledTimes(1)
    const [, deployment] = readConfig.mock.calls[0]!
    expect(deployment.program).toBe(DEVNET_PROGRAM)

    await solanaProgramConfig(solanaLocalnet())
    expect(readConfig).toHaveBeenCalledTimes(2)
  })

  it('reads again after a failed read', async () => {
    readConfig.mockRejectedValueOnce(new Error('rpc down'))
    readConfig.mockResolvedValue({ feeBps: 1000 })
    const devnet = solanaDevnet()
    await expect(solanaProgramConfig(devnet)).rejects.toThrow('rpc down')
    expect(await solanaProgramConfig(devnet)).toEqual({ feeBps: 1000 })
    expect(readConfig).toHaveBeenCalledTimes(2)
  })
})

describe('readSolanaProgramConfig', () => {
  // The funding panel bounds this read; a hung RPC would otherwise stall
  // every later poll behind it.
  it('reads every time, under the caller’s signal', async () => {
    readConfig.mockResolvedValue({ paused: false })
    const signal = new AbortController().signal
    await readSolanaProgramConfig(solanaDevnet(), signal)
    await readSolanaProgramConfig(solanaDevnet(), signal)
    expect(readConfig).toHaveBeenCalledTimes(2)
    expect(readConfig.mock.calls[0]![2]).toBe(signal)
  })
})

describe('solanaReader', () => {
  it('keeps one client per network, at the network’s RPC endpoint', () => {
    const a = solanaReader(solanaDevnet())
    expect(solanaReader(solanaDevnet())).toBe(a)
    expect(a.program).toBe(DEVNET_PROGRAM)
    const b = solanaReader({ ...solanaDevnet(), rpcEndpoint: 'https://rpc.example' })
    expect(b).not.toBe(a)
  })
})
