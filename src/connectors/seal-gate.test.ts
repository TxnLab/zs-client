import { describe, expect, it, vi } from 'vitest'

import type { ConnectorVerdict } from '../operators/tee-attestation.ts'
import { fakeTeeStatus } from '../test/fake-discovery.ts'
import { teeVerdict } from '../test/tee-verdict.ts'
import { connectorSealGate } from './seal-gate.ts'

const EXPIRY = Math.floor(Date.now() / 1000) + 1800
const node = { id: 1, nodeId: 2, ephemeralRecipient: 'age1key', ephemeralExpiry: EXPIRY }

const gate = (required: boolean, v: ConnectorVerdict) => {
  const verdict = vi.fn(async () => v)
  return { admit: connectorSealGate({ required: () => required, verdict }), verdict }
}

describe('connectorSealGate', () => {
  // The switch only refuses: off, and with no attested claim made, any node passes.
  it('admits any node, unasked, while the gate is down', async () => {
    const { admit, verdict } = gate(false, 'not-attested')
    expect(await admit(node)).toBe(true)
    expect(await admit({ id: 1, nodeId: 2 })).toBe(true)
    expect(verdict).not.toHaveBeenCalled()
  })

  // Posture rev 3: a passthrough node qualifies as a sealed-local one does.
  it.each(['sealed-local', 'attested-passthrough'] as const)('admits a %s key', async (v) => {
    expect(await gate(true, v).admit(node)).toBe(true)
  })

  it.each(['not-attested', 'missing'] as const)('refuses a %s key', async (v) => {
    expect(await gate(true, v).admit(node)).toBe(false)
  })

  it('judges exactly the key being sealed to, and passes the signal on', async () => {
    const { admit, verdict } = gate(true, 'sealed-local')
    const signal = new AbortController().signal
    await admit(
      { id: 3, nodeId: 4, ephemeralRecipient: 'age1fresh', ephemeralExpiry: EXPIRY },
      signal,
    )
    expect(verdict).toHaveBeenCalledWith(
      { operatorId: 3n, nodeId: 4n, recipient: 'age1fresh' },
      signal,
    )
  })

  // Nothing can be sealed to it: the SDK's reserve fails for want of a key,
  // its self-heal re-probes the node, and the gate is asked about that key.
  it('admits a node with no usable key, unasked', async () => {
    const verdict = vi.fn(async (): Promise<ConnectorVerdict> => 'not-attested')
    const NOW_S = 1_800_000_000
    const admit = connectorSealGate({ required: () => true, verdict }, () => NOW_S * 1000)
    // No key, with or without a live expiry.
    expect(await admit({ id: 1, nodeId: 2, ephemeralExpiry: NOW_S + 60 })).toBe(true)
    expect(
      await admit({ id: 1, nodeId: 2, ephemeralRecipient: '', ephemeralExpiry: NOW_S + 60 }),
    ).toBe(true)
    // No expiry, or one reached, as the SDK's sealRecipientOf reads it.
    expect(await admit({ id: 1, nodeId: 2, ephemeralRecipient: 'age1key' })).toBe(true)
    expect(await admit({ ...node, ephemeralExpiry: NOW_S })).toBe(true)
    expect(verdict).not.toHaveBeenCalled()
    // A second to spare is usable, so it is judged.
    expect(await admit({ ...node, ephemeralExpiry: NOW_S + 1 })).toBe(false)
    expect(verdict).toHaveBeenCalledTimes(1)
  })

  // The key the SDK's heal brings is the one the request is sealed to.
  it('judges the key a heal brought, after admitting the node without one', async () => {
    const { admit } = gate(true, 'not-attested')
    expect(await admit({ id: 1, nodeId: 2 })).toBe(true)
    expect(await admit(node)).toBe(false)
  })

  // The caller words the turn's error from it: a pending key and an
  // unattested one read differently.
  it('reports each refusal with the verdict it rested on, and nothing else', async () => {
    const onRefused = vi.fn()
    const verdicts: ConnectorVerdict[] = ['not-attested', 'missing', 'sealed-local']
    const admit = connectorSealGate({
      required: () => true,
      verdict: async () => verdicts.shift()!,
      onRefused,
    })
    expect(await admit(node)).toBe(false)
    expect(await admit(node)).toBe(false)
    expect(await admit(node)).toBe(true)
    expect(onRefused.mock.calls).toEqual([['not-attested'], ['missing']])
  })

  // A node the SDK re-probed carries a verdict for its new key that no catalog
  // row has yet; waiting on the catalog would time the turn out.
  it('judges a node by the verdict it carries, without asking the catalog', async () => {
    const { admit, verdict } = gate(true, 'missing')
    const sealedLocal = fakeTeeStatus({
      detail: teeVerdict({ posture: { plaintext_terminates: 'in_enclave' } }).detail!,
    })
    expect(await admit({ ...node, tee: sealedLocal })).toBe(true)
    expect(
      await admit({
        ...node,
        tee: fakeTeeStatus({ verified: false, failureTag: 'measurement_mismatch' }),
      }),
    ).toBe(false)
    expect(verdict).not.toHaveBeenCalled()
  })

  // A check that couldn't run is our gap about this key, not a judgement: the
  // caller's read (a re-check this turn made) may have the answer.
  it('asks the caller about a key its own verdict couldn’t check', async () => {
    const { admit, verdict } = gate(true, 'sealed-local')
    const unchecked = fakeTeeStatus({
      verified: false,
      failureTag: 'collateral_unreachable',
      osImageChecked: false,
      composeReleaseChecked: false,
    })
    expect(await admit({ ...node, tee: unchecked })).toBe(true)
    expect(verdict).toHaveBeenCalledWith(
      { operatorId: 1n, nodeId: 2n, recipient: 'age1key' },
      undefined,
    )
  })

  it('reads whether the gate is up at each seal, not once', async () => {
    let up = false
    const admit = connectorSealGate({ required: () => up, verdict: async () => 'missing' })
    expect(await admit(node)).toBe(true)
    up = true
    expect(await admit(node)).toBe(false)
  })
})
