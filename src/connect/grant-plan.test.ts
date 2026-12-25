import { describe, expect, it } from 'vitest'

import { NO_LIMIT, ownedGrant, testAddress } from '../test/grants'
import {
  paysOperators,
  planGrantFunding,
  withOperators,
  type GrantFundingInputs,
} from './grant-plan'

const AGENT = testAddress(55)
const TICKET_MBR = 115_300n
const SLOTS = 4n * TICKET_MBR

const plan = (over: Partial<GrantFundingInputs> = {}) =>
  planGrantFunding({
    grant: { id: '12', agent: AGENT, held: null },
    operators: [9n, 3n],
    ticketMbr: TICKET_MBR,
    minFee: 1_000n,
    targetUsdc: 250_000n,
    ...over,
  })
const held = (over: Parameters<typeof ownedGrant>[0] = {}) => ({
  id: '7',
  agent: AGENT,
  held: ownedGrant(over),
})
const methods = (p: ReturnType<typeof plan>) => p.calls.map((c) => c.method)

describe('planGrantFunding, a site with no grant', () => {
  it('makes one and puts the site’s key on it, in one group', () => {
    const p = plan()
    expect(methods(p)).toEqual(['createGrant', 'addGrantKey'])
    expect(p.creates).toBe(true)
    // 83,700 for the grant's box and 61,300 for the key's.
    expect(p.deposit).toBe(83_700n + 61_300n + SLOTS)
    expect(p.fee).toBe(5_000n)
    expect(p.algoFromMain).toBe(611_200n)
    expect(p.usdcFromMain).toBe(250_000n)
  })

  it('names the operators in the grant’s terms, sorted, with no other limit', () => {
    const [create] = plan().calls
    expect(create.args).toEqual([
      { algoIn: 83_700n + SLOTS },
      { usdcIn: 250_000n },
      NO_LIMIT,
      NO_LIMIT,
      [3n, 9n, 0n, 0n, 0n, 0n, 0n, 0n],
    ])
  })

  it('limits the key only by how many tickets the deposit backs', () => {
    const [, key] = plan().calls
    expect(key.args).toEqual([
      12n,
      AGENT,
      { algoIn: 61_300n },
      NO_LIMIT,
      NO_LIMIT,
      NO_LIMIT,
      NO_LIMIT,
      4n,
    ])
  })

  // An empty list reads as "any operator" on chain, and the site holds the key.
  it.each([
    ['none', []],
    ['null', null],
    ['only the empty slot', [0n]],
  ])('refuses to make a grant that names no operator: %s', (_name, operators) => {
    expect(() => plan({ operators })).toThrow('must name the operators')
  })

  it('refuses more operators than a grant can name, rather than drop one', () => {
    const operators = Array.from({ length: 9 }, (_, i) => BigInt(i + 1))
    expect(() => plan({ operators })).toThrow('at most 8')
    expect(plan({ operators: operators.slice(0, 8) }).calls).toHaveLength(2)
  })
})

describe('planGrantFunding, a site with a grant', () => {
  it('plans nothing when it lacks nothing', () => {
    const p = plan({ grant: held() })
    expect(p).toEqual({
      calls: [],
      creates: false,
      deposit: 0n,
      fee: 0n,
      algoFromMain: 0n,
      usdcFromMain: 0n,
    })
  })

  it('takes nothing out when the grant holds more than the target', () => {
    expect(plan({ grant: held(), targetUsdc: 1n }).calls).toEqual([])
  })

  it('sends only the USDC missing', () => {
    const p = plan({ grant: held({ usdcBalance: 100_000n }) })
    expect(methods(p)).toEqual(['fundGrant'])
    expect(p.calls[0].args).toEqual([7n, { algoIn: 0n }, { usdcIn: 150_000n }])
    expect(p.usdcFromMain).toBe(150_000n)
    expect(p.algoFromMain).toBe(3_000n)
  })

  // The deposit an open ticket holds is still in algoBalance: counting it out
  // would put money in at every reconnect made while one is open.
  it('refills a short deposit, and does not count an open ticket’s part as gone', () => {
    const short = plan({ grant: held({ algoBalance: SLOTS - 1n }) })
    expect(short.calls[0].args).toEqual([7n, { algoIn: 1n }, { usdcIn: 0n }])
    expect(short.deposit).toBe(1n)
    expect(plan({ grant: held({ openTickets: 4n }) }).calls).toEqual([])
  })

  it('changes the operators, and leaves its other terms as they are', () => {
    const p = plan({
      grant: held({ expiresAt: 99n, dailyLimit: 5n }),
      operators: [4n],
    })
    expect(methods(p)).toEqual(['updateGrant'])
    expect(p.calls[0].args).toEqual([7n, 99n, 5n, [4n, 0n, 0n, 0n, 0n, 0n, 0n, 0n]])
    expect(p.algoFromMain).toBe(1_000n)
  })

  it('funds and changes the operators in one group', () => {
    const p = plan({ grant: held({ usdcBalance: 0n }), operators: [4n] })
    expect(methods(p)).toEqual(['fundGrant', 'updateGrant'])
    expect(p.fee).toBe(4_000n)
  })

  it.each([
    ['the same ones in another order', [9n, 3n]],
    ['the same ones, one twice', [3n, 9n, 9n]],
    ['null: leave them', null],
  ])('does not touch the operators for %s', (_name, operators) => {
    expect(plan({ grant: held(), operators }).calls).toEqual([])
  })

  it('sees a dropped operator and an added one', () => {
    expect(methods(plan({ grant: held(), operators: [3n] }))).toEqual(['updateGrant'])
    expect(methods(plan({ grant: held(), operators: [3n, 9n, 10n] }))).toEqual(['updateGrant'])
  })

  it('refuses to open an existing grant to every operator', () => {
    expect(() => plan({ grant: held(), operators: [] })).toThrow('must name the operators')
  })
})

describe('paysOperators and withOperators', () => {
  it('compares against the slots that are filled', () => {
    expect(paysOperators(ownedGrant(), [9n, 3n])).toBe(true)
    expect(paysOperators(ownedGrant(), [9n])).toBe(false)
    expect(paysOperators(ownedGrant({ operators: [] }), [3n])).toBe(false)
  })

  it('keeps the expiry and the daily limit', () => {
    const grant = ownedGrant({ expiresAt: 99n, dailyLimit: 5n })
    expect(withOperators(grant, [4n, 4n])).toEqual({
      expiresAt: 99n,
      dailyLimit: 5n,
      operators: [4n],
    })
  })
})
