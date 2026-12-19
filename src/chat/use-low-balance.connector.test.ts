// The hook, not just the pure estimator: useLowBalance must feed the live
// connector definition bytes into the estimate and re-derive when they change.

import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const { bytes } = vi.hoisted(() => ({ bytes: { value: 0 } }))
vi.mock('../connectors/use-connector-tools', () => ({
  useConnectorToolDefinitionBytes: () => bytes.value,
}))
vi.mock('../funding/use-account-balance', () => ({
  useAccountBalance: () => ({ usdcBaseUnits: null }),
}))
vi.mock('../algorand/use-settlement-fee', () => ({ useProtocolFeeBps: () => ({ feeBps: 200 }) }))

import type { ModelInfo } from '../stream/operator-details'
import { estimateTurnMaxSpendMicroUsdc, useLowBalance } from './use-low-balance'

const model: ModelInfo = {
  inputModalities: ['text'],
  outputModalities: ['text'],
  inputUsdPer1m: 1,
  outputUsdPer1m: 5,
  contextWindow: 128_000,
  maxOutputTokens: 4096,
}

describe('useLowBalance with connector tools', () => {
  it('prices the live connector bytes into the estimate and follows them', () => {
    const params = {
      address: 'ADDR',
      modelInfo: model,
      builtinTools: [],
      inputTokens: 10_000,
      maxOutputTokens: 4096,
    }
    const expected = (n: number) =>
      estimateTurnMaxSpendMicroUsdc({
        modelInfo: model,
        builtinTools: [],
        maxImages: 0,
        webSearchEnabled: true,
        docsToolEnabled: true,
        inputTokens: 10_000 + Math.ceil(n / 2),
        maxOutputTokens: 4096,
        feeBps: 200,
      })
    bytes.value = 0
    const { result, rerender } = renderHook(() => useLowBalance(params))
    const without = result.current.estimatedMaxSpendMicroUsdc
    expect(without).toBe(expected(0))
    bytes.value = 30_000
    rerender()
    expect(result.current.estimatedMaxSpendMicroUsdc).toBe(expected(30_000))
    expect(result.current.estimatedMaxSpendMicroUsdc).toBeGreaterThan(without)
  })

  // The guardrails (connectors/guardrails.ts) decide what the wire carries, so
  // the estimate follows them: refused connector tools don't ride, and the
  // exfiltration rule drops the web tools and with them the tool-loop headroom.
  it('follows the connector guardrails', () => {
    const webOnly = [{ type: 'zs_web_search' }] as never
    const withHeadroom: ModelInfo = {
      ...model,
      maxToolIterations: 5,
      toolHeadroomPerIteration: 4000,
    }
    const base = {
      address: 'ADDR',
      modelInfo: withHeadroom,
      builtinTools: webOnly,
      inputTokens: 10_000,
      maxOutputTokens: 4096,
    }
    const expected = (n: number, connectorSuppressed: boolean) =>
      estimateTurnMaxSpendMicroUsdc({
        modelInfo: withHeadroom,
        builtinTools: webOnly,
        maxImages: 0,
        webSearchEnabled: true,
        docsToolEnabled: true,
        connectorSuppressed,
        inputTokens: 10_000 + Math.ceil(n / 2),
        maxOutputTokens: 4096,
        feeBps: 200,
      })
    bytes.value = 30_000
    const hook = (connectorGuard: { gatesPass: boolean; webToolsSuppressed: boolean }) =>
      renderHook(() => useLowBalance({ ...base, connectorGuard })).result.current
        .estimatedMaxSpendMicroUsdc

    expect(hook({ gatesPass: true, webToolsSuppressed: true })).toBe(expected(30_000, true))
    expect(hook({ gatesPass: false, webToolsSuppressed: false })).toBe(expected(0, false))
    expect(hook({ gatesPass: false, webToolsSuppressed: true })).toBe(expected(0, true))
    // The web tools carried the only headroom term here, so suppressing them
    // must lower the estimate — or the case above proves nothing.
    expect(expected(0, true)).toBeLessThan(expected(0, false))
  })
})
