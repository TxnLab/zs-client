import {
  TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  closeAccount,
  compileMessage,
  createAssociatedTokenAccountIdempotent,
  encodeBase58,
  encodeMessage,
  parseTransaction,
  publicKeyBytes,
  systemTransfer,
  transferChecked,
  verifySignatures,
} from '@txnlab/zs-proto/solana'
import { TOKEN_FROZEN, TOKEN_INITIALIZED } from '@txnlab/zs-proto/solana/zsescrow'
import { solanaKeyFromEntropy, solanaSigner } from '@txnlab/zerosignal/accounts/solana'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const PROGRAM = '2sXCgAPUVAFvmDhXG1pLGA6mjnWpqR521MZTfMnyc9h1'
const MINT = 'HKNGJUohn4zfSUbgD2HAiBKASxjMFVegnfrC49vSEYRM'
const SOURCE = solanaKeyFromEntropy(new Uint8Array(32).fill(7))
const DEST = solanaKeyFromEntropy(new Uint8Array(32).fill(9)).address
const OTHER = solanaKeyFromEntropy(new Uint8Array(32).fill(11)).address
const ATA_RENT = 2_039_280n
const ACCOUNT_RENT = 890_880n
const FEE = 5_000n
const BLOCKHASH = encodeBase58(new Uint8Array(32).fill(3))
const ata = (owner: string) => associatedTokenAddress(owner, MINT)[0]

type Verdict = 'wait' | 'refundInactive' | 'settleLapsed' | 'arbitrate'

const chain = vi.hoisted(() => ({
  balances: new Map<string, bigint>(),
  usdc: null as null | { amount: bigint; frozen: boolean; closeAuthority?: string },
  destToken: false,
  pool: { exists: false, lamports: 0n, openTickets: 0n },
  tickets: [] as { id: number; verdict: string; deadlineMs?: number }[],
  sent: [] as Uint8Array[],
  log: [] as string[],
  landedErr: null as unknown,
  confirmThrows: false,
  sendThrows: false,
  walletSigner: '' as string,
}))

// The SPL token account layout: mint, owner, amount, delegate, state, then
// is_native, delegated_amount and the close authority's COption at 129.
function tokenData(amount: bigint, frozen: boolean, closeAuthority?: string): Uint8Array {
  const b = new Uint8Array(165)
  b.set(publicKeyBytes(MINT), 0)
  b.set(publicKeyBytes(SOURCE.address), 32)
  new DataView(b.buffer).setBigUint64(64, amount, true)
  b[108] = frozen ? TOKEN_FROZEN : TOKEN_INITIALIZED
  if (closeAuthority) {
    b[129] = 1
    b.set(publicKeyBytes(closeAuthority), 133)
  }
  return b
}

const rpc = {
  getBalance: vi.fn(async (k: string) => chain.balances.get(k) ?? 0n),
  getAccountInfo: vi.fn(async (k: string) => {
    if (k === ata(SOURCE.address) && chain.usdc) {
      const u = chain.usdc
      return {
        owner: TOKEN_PROGRAM_ID,
        data: tokenData(u.amount, u.frozen, u.closeAuthority),
        lamports: ATA_RENT,
      }
    }
    if (k === ata(DEST) && chain.destToken) {
      return { owner: TOKEN_PROGRAM_ID, data: tokenData(0n, false), lamports: ATA_RENT }
    }
    return null
  }),
  getMinimumBalanceForRentExemption: vi.fn(async (n: number) =>
    n === 0 ? ACCOUNT_RENT : ATA_RENT,
  ),
  getLatestBlockhash: vi.fn(async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 100n })),
  sendTransaction: vi.fn(async (tx: Uint8Array) => {
    if (chain.sendThrows) throw new Error('rpc down')
    chain.sent.push(tx)
    chain.log.push('send')
    return `sig${chain.sent.length}`
  }),
}

vi.mock('../rail/solana-reader.ts', () => ({
  solanaReader: () => ({ rpc, program: PROGRAM }),
  solanaProgramConfig: async () => ({ usdcMint: MINT, usdcDecimals: 6 }),
}))
vi.mock('@txnlab/zs-proto/solana/zsescrow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@txnlab/zs-proto/solana/zsescrow')>()),
  // Each fake ticket carries the verdict the real classify would give it, or
  // a deadline, which this compares with the time it is asked about.
  classify: (t: { verdict: Verdict | 'byTime'; deadlineMs?: number }, at: Date) =>
    t.verdict === 'byTime'
      ? at.getTime() >= t.deadlineMs!
        ? 'refundInactive'
        : 'wait'
      : t.verdict,
}))
vi.mock('@txnlab/zerosignal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@txnlab/zerosignal')>()),
  readSolanaRentPool: async () => ({ ...chain.pool, ticketRent: 1n, poolRent: 1n }),
  fetchSolanaPayerTickets: async () => ({
    tickets: chain.tickets.map((t) => ({
      address: `T${t.id}`,
      operatorId: 1n,
      nodeId: 2n,
      ticket: {
        verdict: t.verdict,
        deadlineMs: t.deadlineMs,
        ticketId: new Uint8Array(16).fill(t.id),
      },
    })),
    unreadable: [],
  }),
  SolanaWallet: {
    create: async (o: { signer: { address: string } }) => {
      chain.walletSigner = o.signer.address
      return {
        recoverTicket: async (_op: bigint, _node: bigint, id: Uint8Array) => {
          chain.log.push(`end-ticket-${id[0]}`)
          chain.tickets = chain.tickets.filter((t) => t.id !== id[0])
          chain.pool = { ...chain.pool, openTickets: chain.pool.openTickets - 1n }
          const b = chain.balances.get(SOURCE.address) ?? 0n
          chain.balances.set(SOURCE.address, b - FEE)
          // The refund lands in the source's token account.
          if (chain.usdc) chain.usdc = { ...chain.usdc, amount: chain.usdc.amount + 1_000_000n }
          return { verdict: 'refundInactive', signature: `end${id[0]}` }
        },
      }
    },
  },
  SolanaRentPool: class {
    constructor(readonly o: { signer: { address: string } }) {}
    async close() {
      chain.log.push(
        `close-pool-as-${this.o.signer.address === SOURCE.address ? 'source' : 'other'}`,
      )
      const b = chain.balances.get(SOURCE.address) ?? 0n
      chain.balances.set(SOURCE.address, b + chain.pool.lamports - FEE)
      chain.pool = { exists: false, lamports: 0n, openTickets: 0n }
      return { signature: 'pool-close', returned: 0n }
    }
  },
  confirmSignature: async () => {
    if (chain.confirmThrows) throw new Error('blockhash expired while polling')
    return { slot: 1n, err: chain.landedErr }
  },
}))

// setup-env imported the SDK, through discovery.ts, before the mocks above
// existed; a fresh module graph is the one that sees them.
vi.resetModules()
const {
  SolanaSweepBlockedError,
  SolanaSweepIncompleteError,
  planSolanaMove,
  readSolanaAccount,
  solanaAccountEmpty,
  solanaSweepBlocker,
  sweepSolanaAccount,
} = await import('./solana-account-sweep.ts')

const signer = vi.fn(solanaSigner(SOURCE).signTransactionMessage)
const sourceSigner = { ...solanaSigner(SOURCE), signTransactionMessage: signer }
const sweep = () => sweepSolanaAccount({ source: SOURCE.address, sourceSigner, destination: DEST })

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(chain, {
    balances: new Map([[SOURCE.address, 3_000_000n]]),
    usdc: null,
    destToken: false,
    pool: { exists: false, lamports: 0n, openTickets: 0n },
    tickets: [],
    sent: [],
    log: [],
    landedErr: null,
    confirmThrows: false,
    sendThrows: false,
    walletSigner: '',
  })
})

function sentMessage(i = 0): Uint8Array {
  const tx = parseTransaction(chain.sent[i]!)
  verifySignatures(tx)
  return encodeMessage(tx.message)
}

const expected = (ixs: Parameters<typeof compileMessage>[2]) =>
  encodeMessage(compileMessage(SOURCE.address, BLOCKHASH, ixs, 'legacy'))

describe('sweepSolanaAccount', () => {
  it('closes the pool, then moves the USDC, closes the token account and sends every lamport', async () => {
    chain.usdc = { amount: 5_000_000n, frozen: false }
    chain.pool = { exists: true, lamports: 20_000_000n, openTickets: 0n }
    const r = await sweep()

    expect(chain.log).toEqual(['close-pool-as-source', 'send'])
    // 3_000_000 + 20_000_000 − the pool's fee, less this fee and the new
    // token account's rent, plus the old one's.
    const sol = 3_000_000n + 20_000_000n - FEE - FEE - ATA_RENT + ATA_RENT
    expect(sentMessage()).toEqual(
      expected([
        createAssociatedTokenAccountIdempotent(SOURCE.address, DEST, MINT),
        transferChecked(ata(SOURCE.address), MINT, ata(DEST), SOURCE.address, 5_000_000n, 6),
        closeAccount(ata(SOURCE.address), SOURCE.address, SOURCE.address),
        systemTransfer(SOURCE.address, DEST, sol),
      ]),
    )
    expect(r).toEqual({
      usdcMoved: 5_000_000n,
      solSent: sol,
      ticketsEnded: 0,
      poolClosed: true,
      signatures: ['pool-close', 'sig1'],
    })
  })

  it('sends only the SOL when there is no token account', async () => {
    await sweep()
    expect(sentMessage()).toEqual(
      expected([systemTransfer(SOURCE.address, DEST, 3_000_000n - FEE)]),
    )
  })

  it('doesn’t charge for the destination’s token account when it already exists', async () => {
    chain.usdc = { amount: 1n, frozen: false }
    chain.destToken = true
    const r = await sweep()
    expect(r.solSent).toBe(3_000_000n - FEE + ATA_RENT)
  })

  it('ends the tickets whose time is up, as the source, before closing the pool', async () => {
    chain.usdc = { amount: 5_000_000n, frozen: false }
    chain.pool = { exists: true, lamports: 20_000_000n, openTickets: 2n }
    chain.tickets = [
      { id: 1, verdict: 'refundInactive' },
      { id: 2, verdict: 'settleLapsed' },
    ]
    const r = await sweep()
    expect(chain.log).toEqual(['end-ticket-1', 'end-ticket-2', 'close-pool-as-source', 'send'])
    expect(chain.walletSigner).toBe(SOURCE.address)
    expect(r.ticketsEnded).toBe(2)
    expect(r.signatures).toEqual(['end1', 'end2', 'pool-close', 'sig1'])
    // Each ending refunded 1 USDC, and the move carries those too.
    expect(r.usdcMoved).toBe(7_000_000n)
    expect(sentMessage()).toEqual(
      expected([
        createAssociatedTokenAccountIdempotent(SOURCE.address, DEST, MINT),
        transferChecked(ata(SOURCE.address), MINT, ata(DEST), SOURCE.address, 7_000_000n, 6),
        closeAccount(ata(SOURCE.address), SOURCE.address, SOURCE.address),
        systemTransfer(SOURCE.address, DEST, 3_000_000n + 20_000_000n - 4n * FEE),
      ]),
    )
  })

  it('returns an account holding only dust as moved, without sending anything', async () => {
    chain.balances.set(SOURCE.address, 3_000n)
    const r = await sweep()
    expect(r).toEqual({
      usdcMoved: 0n,
      solSent: 0n,
      ticketsEnded: 0,
      poolClosed: false,
      signatures: [],
    })
    expect(chain.sent).toEqual([])
  })

  it('leaves a token account another key may close open, and keeps its rent there', async () => {
    chain.usdc = { amount: 5_000_000n, frozen: false, closeAuthority: OTHER }
    await sweep()
    expect(sentMessage()).toEqual(
      expected([
        createAssociatedTokenAccountIdempotent(SOURCE.address, DEST, MINT),
        transferChecked(ata(SOURCE.address), MINT, ata(DEST), SOURCE.address, 5_000_000n, 6),
        systemTransfer(SOURCE.address, DEST, 3_000_000n - FEE - ATA_RENT),
      ]),
    )
  })

  it.each<[string, Partial<typeof chain>, string]>([
    ['a ticket still running', { tickets: [{ id: 1, verdict: 'wait' }] }, 'tickets-running'],
    [
      'a ticket frozen for the admin',
      { tickets: [{ id: 1, verdict: 'arbitrate' }] },
      'tickets-frozen',
    ],
    ['a ticket it couldn’t read', { tickets: [] }, 'tickets-running'],
  ])('refuses before signing anything with %s', async (_label, over, blocker) => {
    chain.usdc = { amount: 5_000_000n, frozen: false }
    chain.pool = { exists: true, lamports: 20_000_000n, openTickets: 1n }
    Object.assign(chain, over)
    const err = await sweep().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SolanaSweepBlockedError)
    expect((err as InstanceType<typeof SolanaSweepBlockedError>).blocker).toBe(blocker)
    expect(chain.log).toEqual([])
    expect(signer).not.toHaveBeenCalled()
  })

  it('refuses a frozen token account before signing anything', async () => {
    chain.usdc = { amount: 5_000_000n, frozen: true }
    await expect(sweep()).rejects.toMatchObject({ blocker: 'frozen' })
    expect(chain.sent).toEqual([])
  })

  it('reports a move that landed and failed as not moved', async () => {
    chain.pool = { exists: true, lamports: 20_000_000n, openTickets: 0n }
    chain.landedErr = { InstructionError: [1, { Custom: 1 }] }
    const err = await sweep().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SolanaSweepIncompleteError)
    expect(err).toMatchObject({ final: false, signatures: ['pool-close', 'sig1'] })
    expect((err as Error).message).toMatch(/sig1 failed/)
  })

  it('reports a sent move it couldn’t confirm as one that may have landed', async () => {
    chain.confirmThrows = true
    await expect(sweep()).rejects.toMatchObject({ final: true, signatures: ['sig1'] })
  })

  it('reports a pool closed before a move that never went out', async () => {
    chain.pool = { exists: true, lamports: 20_000_000n, openTickets: 0n }
    chain.sendThrows = true
    await expect(sweep()).rejects.toMatchObject({ final: false, signatures: ['pool-close'] })
  })

  it('throws the plain error when nothing was sent', async () => {
    chain.sendThrows = true
    const err = await sweep().catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(SolanaSweepIncompleteError)
    expect((err as Error).message).toBe('rpc down')
  })
})

describe('planSolanaMove', () => {
  it('sends nothing more when the token account’s close leaves nothing', async () => {
    chain.usdc = { amount: 0n, frozen: false }
    chain.balances.set(SOURCE.address, FEE)
    const s = await readSolanaAccount(SOURCE.address)
    expect(planSolanaMove(s, FEE, DEST, false).instructions).toEqual([
      closeAccount(ata(SOURCE.address), SOURCE.address, SOURCE.address),
      systemTransfer(SOURCE.address, DEST, ATA_RENT),
    ])
  })

  it('sends no zero-lamport transfer when the fee takes everything', async () => {
    chain.balances.set(SOURCE.address, FEE)
    const s = await readSolanaAccount(SOURCE.address)
    expect(planSolanaMove(s, FEE, DEST, false)).toEqual({ instructions: [], solSent: 0n })
  })
})

describe('readSolanaAccount', () => {
  // The chain's clock may run behind this one; a ticket is ended only once
  // its deadline is 15 s past here, so the program won't refuse it as early.
  it('ends a ticket only once its deadline is a skew’s width behind', async () => {
    const deadlineMs = 1_000_000
    chain.pool = { exists: true, lamports: 1n, openTickets: 1n }
    chain.tickets = [{ id: 1, verdict: 'byTime', deadlineMs }]
    const at = async (ms: number) =>
      (await readSolanaAccount(SOURCE.address, undefined, () => ms)).tickets
    expect(await at(deadlineMs + 14_999)).toMatchObject({ endable: [], running: 1 })
    expect((await at(deadlineMs + 15_000)).endable).toHaveLength(1)
  })
})

describe('solanaAccountEmpty', () => {
  it('counts SOL too little to pay the fee and open the destination as nothing', async () => {
    chain.balances.set(SOURCE.address, FEE + ACCOUNT_RENT - 1n)
    expect(solanaAccountEmpty(await readSolanaAccount(SOURCE.address))).toBe(true)
    chain.balances.set(SOURCE.address, FEE + ACCOUNT_RENT)
    expect(solanaAccountEmpty(await readSolanaAccount(SOURCE.address))).toBe(false)
  })
})

describe('solanaSweepBlocker', () => {
  async function blocker(over: Partial<typeof chain>, lamports?: bigint) {
    Object.assign(chain, over)
    if (lamports !== undefined) chain.balances.set(SOURCE.address, lamports)
    return solanaSweepBlocker(await readSolanaAccount(SOURCE.address))
  }
  const pool = { exists: true, lamports: 10_000_000n, openTickets: 0n }
  const usdc = { amount: 5n, frozen: false }

  it('lets a funded account through', async () => {
    expect(await blocker({ usdc })).toBeNull()
  })

  // The preview hides an account holding only dust, so no blocker may stop
  // the move on its account.
  it('holds nothing up for dust', async () => {
    expect(await blocker({}, 3_000n)).toBeNull()
  })

  // The runtime takes the fee first and refuses a payer left neither empty
  // nor rent-exempt, before the pool's close returns anything.
  it('asks for SOL when the pool’s close would leave the source below rent', async () => {
    expect(await blocker({ pool }, ACCOUNT_RENT + FEE - 1n)).toBe('no-sol')
    expect(await blocker({ pool }, ACCOUNT_RENT + FEE)).toBeNull()
    // Paying the fee exactly empties it, which the runtime allows.
    expect(await blocker({ pool }, FEE)).toBeNull()
    expect(await blocker({ pool }, FEE - 1n)).toBe('no-sol')
  })

  it('asks for SOL when an empty token account’s close can’t be paid for', async () => {
    const empty = { amount: 0n, frozen: false }
    expect(await blocker({ usdc: empty }, ACCOUNT_RENT + FEE - 1n)).toBe('no-sol')
    expect(await blocker({ usdc: empty }, FEE)).toBeNull()
  })

  it('asks for SOL when the destination’s token account can’t be paid for', async () => {
    expect(await blocker({ usdc }, FEE + ATA_RENT - 1n)).toBe('no-sol')
    expect(await blocker({ usdc }, FEE + ATA_RENT)).toBeNull()
  })

  it('counts the pool’s SOL toward the move', async () => {
    expect(
      await blocker(
        { usdc, pool: { exists: true, lamports: FEE + ATA_RENT, openTickets: 0n } },
        FEE,
      ),
    ).toBeNull()
  })

  it('pays each ticket’s ending from the source first', async () => {
    const tickets = [
      { id: 1, verdict: 'refundInactive' },
      { id: 2, verdict: 'refundInactive' },
    ]
    const p = { ...pool, openTickets: 2n }
    expect(await blocker({ usdc, pool: p, tickets }, ACCOUNT_RENT + 3n * FEE)).toBeNull()
    expect(await blocker({ usdc, pool: p, tickets }, ACCOUNT_RENT + 3n * FEE - 1n)).toBe('no-sol')
  })
})
