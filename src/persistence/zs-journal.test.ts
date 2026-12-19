// @vitest-environment node
import 'fake-indexeddb/auto'

import { resolveNetwork, type TicketRecord } from '@txnlab/zerosignal'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { idbTicketJournal, journalDbName } from './zs-journal.ts'

const PAYER = 'PAYER'
const APP = 1234n
const D = resolveNetwork({ network: 'testnet', escrowAppId: APP })

function rec(ticketId: string, createdAt: number, over: Partial<TicketRecord> = {}): TicketRecord {
  return {
    ticketId,
    openTxId: `tx-${ticketId}`,
    escrowAppId: APP,
    target: { op: 7, node: 2 },
    payer: PAYER,
    maxPrice: 2n ** 60n,
    expiresAt: createdAt + 60_000,
    status: 'open',
    createdAt,
    updatedAt: createdAt,
    ...over,
  }
}

const used: string[] = []
function journal(cred = `cred-${used.length}`) {
  used.push(cred)
  return idbTicketJournal(cred)
}

// Blocked means a connection was left open, which every operation must close.
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cred of used.splice(0)) {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(journalDbName(cred))
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
      req.onblocked = () => reject(new Error(`a connection to ${cred} was left open`))
    })
  }
})

describe('idbTicketJournal', () => {
  it('keeps a record whole, bigints and receipt bytes included', async () => {
    const j = journal()
    const settled = rec('a', 1, {
      status: 'settle_pending',
      settle: {
        amountCharged: 2n ** 55n + 1n,
        receiptDigest: new Uint8Array(32).fill(9),
        ttftMs: 120n,
        decodeMs: 900n,
        inputTokens: 10n,
        outputTokens: 20n,
        outputUsageType: 1,
        auxOutputUsageType: 0,
        auxOutputCount: 0n,
      },
    })
    await j.put(settled)
    const [back] = await j.list(PAYER, D)
    expect(back).toEqual(settled)
    expect(back.settle?.receiptDigest).toBeInstanceOf(Uint8Array)
    expect(typeof back.maxPrice).toBe('bigint')
  })

  // The SDK's reconciler holds an operator claim against `signed` on an open
  // row, so a journal that dropped it would let an over-claim lapse.
  it('keeps the receipt a node signed on an open row', async () => {
    const j = journal()
    const signed = rec('a', 1, {
      signed: {
        amountCharged: 500n,
        receiptDigest: new Uint8Array(32).fill(7),
        ttftMs: 120n,
        decodeMs: 900n,
        inputTokens: 10n,
        outputTokens: 20n,
        outputUsageType: 1,
        auxOutputUsageType: 0,
        auxOutputCount: 0n,
      },
    })
    await j.put(signed)
    const [back] = await j.list(PAYER, D)
    expect(back).toEqual(signed)
    expect(back.signed?.receiptDigest).toBeInstanceOf(Uint8Array)
  })

  it('replaces by ticket id, and deletes one, an unknown id included', async () => {
    const j = journal()
    await j.put(rec('a', 1))
    await j.put(rec('a', 1, { status: 'settle_pending', updatedAt: 5 }))
    expect(await j.list(PAYER, D)).toEqual([
      rec('a', 1, { status: 'settle_pending', updatedAt: 5 }),
    ])
    await j.delete('nope')
    await j.delete('a')
    expect(await j.list(PAYER, D)).toEqual([])
  })

  // A testnet ticket must never be re-fired against mainnet, and one payer's
  // never under another's sweep.
  // The store reads back in key order, so the ids here disagree with the
  // ages: only the sort puts them right.
  it('lists only the payer’s records under the deployment, oldest first', async () => {
    const j = journal()
    await j.put(rec('c-late', 30, { deployment: D.key }))
    await j.put(rec('other-app', 5, { escrowAppId: APP + 1n }))
    await j.put(rec('b', 10))
    await j.put(rec('z-old', 1, { deployment: D.key }))
    await j.put(rec('other-payer', 5, { payer: 'SOMEONE' }))
    await j.put(rec('a', 10))
    expect((await j.list(PAYER, D)).map((r) => r.ticketId)).toEqual(['z-old', 'a', 'b', 'c-late'])
    const other = resolveNetwork({ network: 'testnet', escrowAppId: APP + 1n })
    expect((await j.list(PAYER, other)).map((r) => r.ticketId)).toEqual(['other-app'])
  })

  // App ids are per network, so a row naming its deployment is never swept
  // under another that shares the app id. A row from before rows named one
  // (an earlier SDK's) still belongs to its app id's deployment.
  it('keeps the same app id on another network apart, and adopts unnamed rows', async () => {
    const j = journal()
    const localnet = resolveNetwork({ network: 'localnet', escrowAppId: APP })
    await j.put(rec('testnet', 1, { deployment: D.key }))
    await j.put(rec('localnet', 2, { deployment: localnet.key }))
    await j.put(rec('unnamed', 3))
    expect((await j.list(PAYER, D)).map((r) => r.ticketId)).toEqual(['testnet', 'unnamed'])
    expect((await j.list(PAYER, localnet)).map((r) => r.ticketId)).toEqual(['localnet', 'unnamed'])
  })

  it('keeps each profile’s journal apart', async () => {
    const a = journal('profile-a')
    const b = journal('profile-b')
    await a.put(rec('t', 1))
    expect(await b.list(PAYER, D)).toEqual([])
    expect(await idbTicketJournal('profile-a').list(PAYER, D)).toHaveLength(1)
  })

  // The SDK refuses a second Client over a journal it already sweeps, and
  // tells them apart by object.
  it('is one object per profile', () => {
    expect(journal('profile-a')).toBe(idbTicketJournal('profile-a'))
    expect(journal('profile-b')).not.toBe(idbTicketJournal('profile-a'))
  })

  it('stores the record as it was when put, not as the caller later changed it', async () => {
    const j = journal()
    const r = rec('a', 1)
    const putting = j.put(r)
    r.status = 'settle_pending'
    await putting
    expect((await j.list(PAYER, D))[0]?.status).toBe('open')
  })

  // A write the browser accepts and then rolls back is not journaled.
  it('rejects a put whose transaction aborts after the write succeeded', async () => {
    const j = journal()
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore['put']>
    ) {
      const req = put.apply(this, args)
      req.addEventListener('success', () => this.transaction.abort())
      return req
    })
    await expect(j.put(rec('a', 1))).rejects.toBeDefined()
    expect(await j.list(PAYER, D)).toEqual([])
  })

  it('keeps every record when many requests write at once', async () => {
    const j = journal()
    await Promise.all(Array.from({ length: 12 }, (_, i) => j.put(rec(`t${i}`, i))))
    expect(await j.list(PAYER, D)).toHaveLength(12)
  })
})
