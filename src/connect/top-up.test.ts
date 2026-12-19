import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import algosdk from 'algosdk'
import ts from 'typescript'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import { FIXED_MIN_USDC_RESERVE_MICROUSDC } from '../funding/convert'
import type { AccountSnapshot } from './chain'
import type { CardFundingPlan } from './fund-plan'
import {
  PinnedCardError,
  SwapFailedError,
  type FundCeiling,
  type FundDeps,
  type FundSnapshot,
  type PinRefusal,
} from './fund'
import { ConnectLockError } from './op-lock'
import { convertedBeforeThrow, runTopUp, type RunTopUpArgs } from './top-up'
import type { StartTopUpArgs, TopUpClient } from './top-up-store'

const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))
const ORIGIN = 'https://app.example.com'
const ROUND = 50_000n

const card: AccountSnapshot = {
  address: CARD,
  balance: 481_000n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 250_000n,
  escrowOptedIn: true,
  round: ROUND,
}

function snapshot(mainBalance = 3_000_000n): FundSnapshot {
  return {
    network: 'mainnet',
    generation: 1,
    main: {
      address: MAIN,
      balance: mainBalance,
      minBalance: 471_000n,
      authAddress: null,
      usdc: FIXED_MIN_USDC_RESERVE_MICROUSDC + 1_000_000n,
      escrowOptedIn: true,
      round: ROUND,
    },
    card,
    cardClass: 'live',
    deposit: { algoBalance: 483_700n, openTickets: 0n },
    ticketMbr: 115_300n,
    quotaDue: 0n,
    minFee: 1_000n,
    algoUsdPrice: null,
  }
}

const CEILING: FundCeiling = { algoFromMain: 2_000n, usdcToCard: 50_000n, swapUsdc: 0n }

// `reads`: what each read answers, the last one again for any after it.
function harness(over: Partial<Omit<FundDeps, 'onStage'>> = {}, reads = [snapshot()]) {
  const log: string[] = []
  let held = false
  let read = 0
  const inLock = (name: string) => log.push(held ? name : `${name} OUTSIDE THE LOCK`)
  const fund = {
    readSnapshot: vi.fn(async () => {
      inLock('read')
      return reads[Math.min(read++, reads.length - 1)]
    }),
    quoteSwap: vi.fn(async () => 152_255n),
    record: vi.fn(async () => {
      inLock('record')
      return { note: new Uint8Array([1]) }
    }),
    swap: vi.fn(async () => {
      inLock('swap')
      return { confirmedRound: ROUND }
    }),
    watchSwap: vi.fn(async () => ({ kind: 'unknown' as const })),
    send: vi.fn(async () => {
      inLock('send')
    }),
    pause: vi.fn(async () => {}),
    ...over,
  } satisfies Omit<FundDeps, 'onStage'>
  // A generic mock loses its type parameter; cast back to the lock's shape.
  const withLock = vi.fn(async (fn: () => Promise<unknown>) => {
    log.push('lock')
    held = true
    try {
      return await fn()
    } finally {
      held = false
      log.push('unlock')
    }
  })
  const lock = withLock as unknown as RunTopUpArgs['withLock']
  const args = (more: Partial<RunTopUpArgs> = {}): RunTopUpArgs => ({
    origin: ORIGIN,
    network: 'mainnet',
    rail: 'algorand',
    credentialId: 'c0ffee',
    addUsdc: 50_000n,
    ceiling: CEILING,
    policy: { kind: 'list', origins: new Set([ORIGIN]) },
    withLock: lock,
    fund,
    ...more,
  })
  return { log, fund, withLock, args }
}

describe('runTopUp, before the lock', () => {
  it.each<[string, Partial<RunTopUpArgs>, string]>([
    [
      'an origin off the list',
      { policy: { kind: 'list', origins: new Set(['https://other.example']) } },
      'origin-not-allowed',
    ],
    ['an origin when the list is unset', { policy: { kind: 'none' } }, 'origin-not-allowed'],
    // Local origins are one key for every app on the port.
    [
      'a local origin on mainnet',
      { origin: 'http://localhost:5173', policy: { kind: 'any' } },
      'origin-not-allowed',
    ],
    ['a Solana passkey', { rail: 'solana' }, 'not-algorand'],
    ['no credential', { credentialId: null }, 'no-credential'],
    ['an empty credential', { credentialId: '' }, 'no-credential'],
  ])('does nothing for %s: no lock, no read', async (_name, over, reason) => {
    const { fund, withLock, args } = harness()
    expect(await runTopUp(args(over))).toEqual({ kind: 'refused', reason, converted: false })
    expect(withLock).not.toHaveBeenCalled()
    expect(fund.readSnapshot).not.toHaveBeenCalled()
    expect(fund.record).not.toHaveBeenCalled()
    expect(fund.send).not.toHaveBeenCalled()
  })

  it('judges the origin for the row’s network', async () => {
    const { withLock, args } = harness()
    const local = { origin: 'http://localhost:5173', policy: { kind: 'any' as const } }
    expect(await runTopUp(args({ ...local, network: 'testnet' }))).toMatchObject({
      kind: 'added',
    })
    expect(withLock).toHaveBeenCalledTimes(1)
  })

  it('refuses a top-up of nothing before anything else', async () => {
    const { withLock, args } = harness()
    await expect(runTopUp(args({ addUsdc: 0n }))).rejects.toBeInstanceOf(RangeError)
    expect(withLock).not.toHaveBeenCalled()
  })
})

describe('runTopUp, under the lock', () => {
  it('takes the lock before the first read, and reads, records and sends inside it', async () => {
    const { log, args } = harness()
    expect(await runTopUp(args())).toEqual({ kind: 'added', usdc: 50_000n, converted: false })
    expect(log).toEqual(['lock', 'read', 'record', 'send', 'unlock'])
  })

  it('swaps inside the lock too, and says a conversion ran', async () => {
    const { log, args } = harness({}, [snapshot(501_000n), snapshot(1_002_000n)])
    const out = await runTopUp(args({ ceiling: { ...CEILING, swapUsdc: 152_255n } }))
    expect(out).toEqual({ kind: 'added', usdc: 50_000n, converted: true })
    expect(log).toEqual(['lock', 'read', 'record', 'swap', 'read', 'send', 'unlock'])
  })

  it('sends nothing when the lock is busy', async () => {
    const { fund, args } = harness()
    const busy = new ConnectLockError('busy')
    await expect(runTopUp(args({ withLock: () => Promise.reject(busy) }))).rejects.toBe(busy)
    expect(fund.readSnapshot).not.toHaveBeenCalled()
    expect(fund.send).not.toHaveBeenCalled()
  })

  it('passes stages on as they come', async () => {
    const { args } = harness()
    const onStage = vi.fn()
    await runTopUp(args({ onStage }))
    expect(onStage.mock.calls.map((c) => c[0])).toEqual(['checking', 'funding'])
  })

  it.each<PinRefusal>(['network', 'switched-off', 'other-card', 'held', 'foreign', 'closed'])(
    'turns a pinned read’s %s into a refusal, with nothing sent',
    async (reason) => {
      const { fund, args } = harness({
        readSnapshot: vi.fn(async () => Promise.reject(new PinnedCardError(reason))),
      })
      expect(await runTopUp(args())).toEqual({ kind: 'refused', reason, converted: false })
      expect(fund.record).not.toHaveBeenCalled()
      expect(fund.send).not.toHaveBeenCalled()
    },
  )

  it('says a conversion ran when the pinned read refuses after the swap', async () => {
    let reads = 0
    const { fund, args } = harness({
      readSnapshot: vi.fn(async () => {
        reads += 1
        if (reads === 1) return snapshot(501_000n)
        throw new PinnedCardError('switched-off')
      }),
    })
    const out = await runTopUp(args({ ceiling: { ...CEILING, swapUsdc: 152_255n } }))
    expect(out).toEqual({ kind: 'refused', reason: 'switched-off', converted: true })
    expect(fund.swap).toHaveBeenCalledTimes(1)
    expect(fund.send).not.toHaveBeenCalled()
  })

  it('returns the engine’s refusals', async () => {
    const { args } = harness()
    expect(await runTopUp(args({ ceiling: { ...CEILING, algoFromMain: 1_999n } }))).toEqual({
      kind: 'refused',
      reason: 'costs-more',
      converted: false,
    })
  })

  it('passes any other throw through', async () => {
    const lost = new Error('send lost')
    const { args } = harness({ send: vi.fn(async () => Promise.reject(lost)) })
    await expect(runTopUp(args())).rejects.toBe(lost)
  })
})

// The pool a card funded for two slots holds, its quota box paid for: the
// planner asks for two more slots on its next top-up, and the dialog's
// ceiling must have shown that ALGO for the top-up to go through.
describe('runTopUp, a card funded for two slots', () => {
  const twoSlots = (): FundSnapshot => ({
    ...snapshot(),
    deposit: { algoBalance: 2n * 115_300n, openTickets: 0n },
  })

  it('adds the USDC and the two slots’ ALGO when the ceiling shown includes it', async () => {
    const sent: CardFundingPlan[] = []
    const { fund, args } = harness(
      {
        send: vi.fn(async (plan: CardFundingPlan) => {
          sent.push(plan)
        }),
      },
      [twoSlots()],
    )
    // 230,600 to the card and four fees: the pay-card, the pool's two, the USDC.
    const ceiling: FundCeiling = { algoFromMain: 234_600n, usdcToCard: 50_000n, swapUsdc: 0n }
    expect(await runTopUp(args({ ceiling }))).toEqual({
      kind: 'added',
      usdc: 50_000n,
      converted: false,
    })
    expect(fund.send).toHaveBeenCalledTimes(1)
    expect(sent[0].legs).toEqual([
      { kind: 'pay-card', amount: 230_600n },
      { kind: 'pool-deposit', amount: 230_600n, optIn: false },
      { kind: 'send-usdc', amount: 50_000n },
    ])
    expect(sent[0].algoFromMain).toBe(234_600n)
  })

  it('refuses as costing more, with nothing signed or sent, when the ceiling shown is fees only', async () => {
    const { fund, args } = harness({}, [twoSlots()])
    expect(await runTopUp(args({ ceiling: CEILING }))).toEqual({
      kind: 'refused',
      reason: 'costs-more',
      converted: false,
    })
    expect(fund.quoteSwap).not.toHaveBeenCalled()
    expect(fund.swap).not.toHaveBeenCalled()
    expect(fund.send).not.toHaveBeenCalled()
  })
})

describe('convertedBeforeThrow', () => {
  it('rules a conversion out only for a swap that never started or never landed', () => {
    expect(convertedBeforeThrow(false, new Error('x'))).toBe(false)
    expect(convertedBeforeThrow(true, new SwapFailedError(new Error('x')))).toBe(false)
    expect(convertedBeforeThrow(true, new Error('x'))).toBe(true)
  })
})

// The popup hands a card's key to the app. A top-up hands nothing out: none
// of its files may reach the popup's approval or handoff, or name the call
// that derives the key.
describe('what a top-up can reach', () => {
  const files = ['top-up.ts', 'top-up-store.ts', 'top-up-copy.ts']
  const source = (file: string) => readFileSync(resolve(__dirname, file), 'utf8')

  // Everything the Settings section loads, through any chain of static
  // imports: a direct-import scan misses ./approve reached through a helper.
  // Type-only imports are erased and dynamic ones are a separate chunk loaded
  // on demand, so neither counts. An import whose specifiers are all inline
  // `type`s is kept: under verbatimModuleSyntax it still loads the module.
  function staticClosure(entry: string): Set<string> {
    const SRC = resolve(__dirname, '..')
    const seen = new Set<string>()
    const resolveSpec = (from: string, spec: string): string | null => {
      const bare = spec.replace(/\?.*$/, '')
      let base: string
      if (bare.startsWith('.')) base = resolve(dirname(from), bare)
      else if (bare.startsWith('@/') || bare.startsWith('#/')) base = resolve(SRC, bare.slice(2))
      else return null
      for (const candidate of [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        join(base, 'index.ts'),
        join(base, 'index.tsx'),
      ]) {
        if (/\.tsx?$/.test(candidate) && existsSync(candidate)) return candidate
      }
      return null
    }
    const visit = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
      for (const node of sf.statements) {
        let spec: ts.Expression | undefined
        if (ts.isImportDeclaration(node)) {
          if (node.importClause?.isTypeOnly) continue
          spec = node.moduleSpecifier
        } else if (ts.isExportDeclaration(node)) {
          if (node.isTypeOnly) continue
          spec = node.moduleSpecifier
        }
        if (!spec || !ts.isStringLiteral(spec)) continue
        const target = resolveSpec(file, spec.text)
        if (target) visit(target)
      }
    }
    visit(entry)
    return seen
  }

  it('loads neither the popup’s approval nor its handoff from the Settings section', () => {
    const closure = staticClosure(resolve(__dirname, 'ui/app-accounts-section.tsx'))
    // The walk reached the top-up files, so a miss below is not an empty walk.
    expect(closure).toContain(resolve(__dirname, 'top-up.ts'))
    expect(closure).toContain(resolve(__dirname, 'ui/top-up-dialog.tsx'))
    expect(closure).not.toContain(resolve(__dirname, 'approve.ts'))
    expect(closure).not.toContain(resolve(__dirname, 'handoff.ts'))
  })

  it.each(files)('%s never names connectSeed', (file) => {
    expect(source(file)).not.toContain('connectSeed')
  })

  // The dialog and the section that opens it sit one directory down.
  it.each(['ui/top-up-dialog.tsx', 'ui/app-accounts-section.tsx'])(
    '%s names neither connectSeed nor a passkey prompt',
    (file) => {
      expect(source(file)).not.toContain('connectSeed')
      expect(source(file)).not.toContain('assertUserVerification')
    },
  )

  it('takes no client that can hand out a key', () => {
    expectTypeOf<TopUpClient>().not.toHaveProperty('connectSeed')
    // What startTopUp is handed, should its client type ever be widened apart
    // from TopUpClient's.
    expectTypeOf<StartTopUpArgs['client']>().not.toHaveProperty('connectSeed')
  })
})
