import { beforeEach, describe, expect, it } from 'vitest'

import {
  getActiveSessionTxContext,
  setActiveSessionTxContext,
  type SessionTxContext,
} from './session-tx-context'

const stubCtx = (): SessionTxContext => ({
  payerAddress: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
  signer: { sign: async () => new Uint8Array(64) },
})

describe('session-tx-context', () => {
  beforeEach(() => {
    setActiveSessionTxContext(null)
  })

  it('starts unset', () => {
    expect(getActiveSessionTxContext()).toBeNull()
  })

  it('round-trips a set value', () => {
    const ctx = stubCtx()
    setActiveSessionTxContext(ctx)
    expect(getActiveSessionTxContext()).toBe(ctx)
  })

  it('clears via null', () => {
    setActiveSessionTxContext(stubCtx())
    setActiveSessionTxContext(null)
    expect(getActiveSessionTxContext()).toBeNull()
  })

  it('replaces the active context idempotently', () => {
    const a = stubCtx()
    const b = stubCtx()
    setActiveSessionTxContext(a)
    setActiveSessionTxContext(b)
    expect(getActiveSessionTxContext()).toBe(b)
  })
})
