import { DEPOSIT_OPT_IN_MBR } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { classifyCard } from './card-state'
import type { CardSnapshot, TombstoneSnapshot } from './chain'
import {
  MAX_REVOKE_SENDS,
  RevokeInterruptedError,
  RevokeNotShownError,
  RevokeReadRefusedError,
  runRevoke,
  type RevokeDeps,
  type RevokeStage,
} from './revoke'
import {
  SWEEP_FEE_BUDGET_TRANSACTIONS,
  type KillPlan,
  type RevokeSnapshot,
  type SweepPlan,
} from './revoke-plan'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from './send-group'

const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))
const TOMBSTONE = algosdk.encodeAddress(new Uint8Array(32).fill(101))
const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(2))
const MIN_FEE = 1_000n
const POOL = 253_100n
const SET_UP_MBR = 100_000n + 100_000n + DEPOSIT_OPT_IN_MBR
const TOMBSTONE_MBR = 15_700n

const MAIN_ACCOUNT: CardSnapshot = {
  address: MAIN,
  balance: 1_008_901n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 788_274n,
  escrowOptedIn: true,
  round: 10n,
  escrowLocal: { algoBalance: 0n, openTickets: 0n },
}
const LIVE: CardSnapshot = {
  address: CARD,
  balance: 481_000n,
  minBalance: SET_UP_MBR,
  authAddress: null,
  usdc: 499_818n,
  escrowOptedIn: true,
  round: 10n,
  escrowLocal: { algoBalance: POOL, openTickets: 0n },
}
const UNWRITTEN: TombstoneSnapshot = { address: TOMBSTONE, revoked: false, round: 10n }
const WRITTEN: TombstoneSnapshot = { ...UNWRITTEN, revoked: true }

interface Chain {
  round: bigint
  main: CardSnapshot
  card: CardSnapshot
  tombstone: TombstoneSnapshot
}

// What a send does: land (its legs applied to the chain), or throw. `land`
// with an error applies the legs and still throws, as a group algod refused
// on a retry after an earlier attempt landed. With no error the legs are
// applied after `before`, and the escrow may still refuse them (applyKill).
type Step = 'ok' | { error?: Error; land?: boolean; before?: (c: Chain) => void }

// As the escrow does: a second setTombstone fails the whole group.
function applyKill(c: Chain, plan: KillPlan) {
  const sets = plan.legs.some((leg) => leg.kind === 'set-tombstone')
  if (sets && c.tombstone.revoked) {
    throw new GroupRejectedError(400, 'logic eval error: tombstone exists', ['T9'])
  }
  if (sets) c.tombstone = { ...c.tombstone, revoked: true }
  if (plan.legs.some((leg) => leg.kind === 'rekey-card')) c.card = { ...c.card, authAddress: MAIN }
  c.main = { ...c.main, balance: c.main.balance - plan.algoFromMain }
}

function applySweep(c: Chain, plan: SweepPlan) {
  if (plan.legs.some((l) => l.kind === 'close-algo')) {
    // A closed account forgets its auth-addr: a swept card reads as empty.
    c.card = {
      ...c.card,
      balance: 0n,
      minBalance: 0n,
      authAddress: null,
      usdc: null,
      escrowOptedIn: false,
      escrowLocal: null,
    }
  } else {
    c.card = { ...c.card, usdc: (c.card.usdc ?? 0n) - plan.usdc }
  }
  c.main = {
    ...c.main,
    balance: c.main.balance + plan.algo - plan.fee,
    usdc: (c.main.usdc ?? 0n) + plan.usdc,
  }
}

function harness(start: Partial<Chain> = {}, steps: Step[] = [], over: Partial<RevokeDeps> = {}) {
  const chain: Chain = {
    round: 10n,
    main: MAIN_ACCOUNT,
    card: LIVE,
    tombstone: UNWRITTEN,
    ...start,
  }
  const calls: string[] = []
  const reads: bigint[] = []
  const raises: bigint[] = []
  const stages: RevokeStage[] = []
  const plans: string[][] = []
  let floor = 0n

  const snapshot = (): RevokeSnapshot => {
    const at = <T extends object>(a: T) => ({ ...a, round: chain.round })
    return {
      network: 'mainnet',
      main: at(chain.main),
      card: at(chain.card),
      cardClass: classifyCard(chain.card, MAIN),
      tombstone: at(chain.tombstone),
      tombstoneMbr: TOMBSTONE_MBR,
      minFee: MIN_FEE,
    }
  }

  const step = async (
    kind: 'kill' | 'sweep',
    apply: () => void,
    legs: string[],
    onSend?: (stage: 'sending' | 'confirming') => void,
  ) => {
    calls.push(`${kind}:${legs.join(',')}`)
    plans.push(legs)
    const next = steps.shift() ?? 'ok'
    const o = next === 'ok' ? {} : next
    onSend?.('sending')
    o.before?.(chain)
    onSend?.('confirming')
    if (o.error === undefined || o.land) {
      apply()
      chain.round += 1n
    }
    if (o.error !== undefined) throw o.error
    return { confirmedRound: chain.round }
  }

  const deps: RevokeDeps = {
    readSnapshot: async (minRound) => {
      calls.push('read')
      reads.push(minRound)
      // A node at or past the floor: what readAtOrAfter waits for.
      if (chain.round < minRound) chain.round = minRound
      return snapshot()
    },
    sendKill: (plan, _s, onSend) =>
      step(
        'kill',
        () => applyKill(chain, plan),
        plan.legs.map((l) => l.kind),
        onSend,
      ),
    sendSweep: (plan, _s, onSend) =>
      step(
        'sweep',
        () => applySweep(chain, plan),
        plan.legs.map((l) => l.kind),
        onSend,
      ),
    floor: () => floor,
    raiseFloor: (round) => {
      raises.push(round)
      if (round > floor) floor = round
    },
    onStage: (stage) => stages.push(stage),
    ...over,
  }
  return {
    chain,
    calls,
    reads,
    raises,
    stages,
    plans,
    deps,
    sends: () => calls.filter((c) => c !== 'read'),
  }
}

const rejected = () => new GroupRejectedError(400, 'transaction rejected', ['T1'])
const FULL_KILL = 'kill:pay-tombstone,set-tombstone,rekey-card'
const TOMBSTONE_ONLY = 'kill:pay-tombstone,set-tombstone'
const RESCUE = 'kill:main-fee,rekey-card'
const FULL_SWEEP = 'sweep:main-fee,close-deposit,close-usdc,close-algo'

describe('runRevoke, a live card', () => {
  it('kills, sweeps and ends done, each read at or past the group before it', async () => {
    const h = harness()
    const outcome = await runRevoke(h.deps)

    expect(h.calls).toEqual(['read', FULL_KILL, 'read', FULL_SWEEP, 'read'])
    expect(h.raises).toEqual([11n, 12n])
    expect(h.reads).toEqual([0n, 11n, 12n])
    expect(h.stages).toEqual([
      'checking',
      'switching-off',
      'confirming',
      'checking',
      'returning',
      'confirming',
      'checking',
    ])
    expect(outcome).toEqual({
      kind: 'done',
      state: 'off-empty',
      returned: { usdc: 499_818n, algo: 481_000n + POOL },
    })
  })

  // "Confirming…" claims the group is on the network: shown when a send
  // reports it is waiting on confirmation, and not a moment before.
  it('says confirming when a send reports it, not when the send begins', async () => {
    const h = harness()
    const at: Record<string, RevokeStage | undefined> = {}
    const report = (kind: string, onSend?: (stage: 'sending' | 'confirming') => void) => {
      onSend?.('sending')
      at[`${kind}:sending`] = h.stages.at(-1)
      onSend?.('confirming')
      at[`${kind}:confirming`] = h.stages.at(-1)
    }
    // The real steps without the callback: these stages are this test's.
    const { sendKill, sendSweep } = h.deps
    h.deps.sendKill = async (plan, s, onSend) => {
      report('kill', onSend)
      return sendKill(plan, s)
    }
    h.deps.sendSweep = async (plan, s, onSend) => {
      report('sweep', onSend)
      return sendSweep(plan, s)
    }
    await runRevoke(h.deps)
    expect(at).toEqual({
      'kill:sending': 'switching-off',
      'kill:confirming': 'confirming',
      'sweep:sending': 'returning',
      'sweep:confirming': 'confirming',
    })
  })

  it('starts its first read at the stored floor', async () => {
    const h = harness()
    h.deps.raiseFloor(40n)
    h.raises.length = 0
    await runRevoke(h.deps)
    expect(h.reads[0]).toBe(40n)
    expect(h.raises).toEqual([41n, 42n])
  })

  // A floor store that refuses writes must not let the run read below a
  // round it saw confirmed.
  it('never reads below a confirmed round, even when the floor does not keep it', async () => {
    const h = harness({}, [], { floor: () => 0n, raiseFloor: () => {} })
    await runRevoke(h.deps)
    expect(h.reads).toEqual([0n, 11n, 12n])
  })
})

describe('runRevoke, when the app makes the card’s leg fail', () => {
  it('sends the tombstone alone next, even when the card reads as live again, then the card alone', async () => {
    const h = harness({}, [{ error: rejected() }])
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([FULL_KILL, TOMBSTONE_ONLY, RESCUE, FULL_SWEEP])
    expect(h.calls.filter((c) => c === 'read')).toHaveLength(5)
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })

  // Not the planner's choice: the card is still live when attempt 2 is planned.
  it('leaves the card out of attempt 2 whatever the card does in between', async () => {
    const h = harness({}, [
      {
        error: rejected(),
        before: (c) => {
          c.card = { ...c.card, balance: c.card.balance + 5_000n }
        },
      },
      { error: rejected() },
    ])
    await expect(runRevoke(h.deps)).rejects.toBeInstanceOf(GroupRejectedError)
    expect(h.sends()).toEqual([FULL_KILL, TOMBSTONE_ONLY])
  })

  it('carries on when the re-read shows the first attempt landed after all', async () => {
    const h = harness({}, [{ error: rejected(), land: true }])
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([FULL_KILL, FULL_SWEEP])
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })

  it('raises the floor to an expired attempt’s last valid round before it reads again', async () => {
    const h = harness({}, [{ error: new GroupExpiredError(['T1'], 77n) }])
    await runRevoke(h.deps)
    expect(h.raises[0]).toBe(77n)
    expect(h.reads[1]).toBe(77n)
    expect(h.sends()).toEqual([FULL_KILL, TOMBSTONE_ONLY, RESCUE, FULL_SWEEP])
  })

  it('throws when attempt 2 is refused too, and sends nothing more', async () => {
    const h = harness({}, [{ error: rejected() }, { error: rejected() }])
    await expect(runRevoke(h.deps)).rejects.toBeInstanceOf(GroupRejectedError)
    expect(h.sends()).toEqual([FULL_KILL, TOMBSTONE_ONLY])
  })

  it('ends exposed when the card’s own rescue fails, the record written', async () => {
    const h = harness({}, [{ error: rejected() }, 'ok', { error: rejected() }])
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([FULL_KILL, TOMBSTONE_ONLY, RESCUE])
    expect(h.chain.tombstone.revoked).toBe(true)
    expect(outcome).toEqual({ kind: 'exposed', returned: { usdc: 0n, algo: 0n } })
  })

  it('ends exposed, with the floor raised, when the rescue expires', async () => {
    const h = harness({}, [{ error: rejected() }, 'ok', { error: new GroupExpiredError([], 90n) }])
    expect((await runRevoke(h.deps)).kind).toBe('exposed')
    expect(h.raises).toContain(90n)
    // And the card was read again past the window before "exposed" was said.
    expect(h.reads.at(-1)).toBe(90n)
  })

  // The app can rekey its card to the user's account itself; the rescue then
  // fails, and the card is held all the same.
  it('sweeps after a failed rescue when the card is now held by the account', async () => {
    const h = harness({}, [
      { error: rejected() },
      'ok',
      {
        error: rejected(),
        before: (c) => {
          c.card = { ...c.card, authAddress: MAIN }
        },
      },
    ])
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([FULL_KILL, TOMBSTONE_ONLY, RESCUE, FULL_SWEEP])
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })

  it('sweeps after a rescue reported refused that landed after all', async () => {
    const h = harness({ tombstone: WRITTEN }, [{ error: rejected(), land: true }])
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([RESCUE, FULL_SWEEP])
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })

  it('sweeps after an expired rescue when the card reads as held past its window', async () => {
    const h = harness({ tombstone: WRITTEN }, [
      {
        error: new GroupExpiredError([], 90n),
        before: (c) => {
          c.card = { ...c.card, authAddress: MAIN }
        },
      },
    ])
    const outcome = await runRevoke(h.deps)
    expect(h.reads[1]).toBe(90n)
    expect(h.sends()).toEqual([RESCUE, FULL_SWEEP])
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })

  // The worst path a run can take is exactly its budget.
  it('fits the worst path in the send budget', async () => {
    const h = harness({}, [{ error: rejected() }])
    await runRevoke(h.deps)
    expect(h.sends()).toHaveLength(MAX_REVOKE_SENDS)
    expect(MAX_REVOKE_SENDS).toBe(4)
  })
})

// Another tab's kill lands while this one is in flight: the escrow refuses
// this group's setTombstone (`tombstone exists`), and the run carries on
// from what the read after it shows.
describe('runRevoke, racing another tab’s kill', () => {
  const otherTab = (card: boolean) => (c: Chain) => {
    c.tombstone = { ...c.tombstone, revoked: true }
    if (card) c.card = { ...c.card, authAddress: MAIN }
    c.round += 1n
  }

  it('sweeps when the other tab’s full kill landed first', async () => {
    const h = harness({}, [{ before: otherTab(true) }])
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([FULL_KILL, FULL_SWEEP])
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })

  it('rescues the card, then sweeps, when only the other tab’s record landed', async () => {
    const h = harness({}, [{ before: otherTab(false) }])
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([FULL_KILL, RESCUE, FULL_SWEEP])
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })

  it('is refused by the escrow, not by the harness’s say-so', async () => {
    const h = harness({}, [{ before: otherTab(true) }])
    let refused: unknown
    const sendKill = h.deps.sendKill
    h.deps.sendKill = async (plan, s, onSend) => {
      try {
        return await sendKill(plan, s, onSend)
      } catch (err) {
        refused ??= err
        throw err
      }
    }
    await runRevoke(h.deps)
    expect(refused).toBeInstanceOf(GroupRejectedError)
    expect(String((refused as Error).message)).toMatch(/tombstone exists/)
  })

  // The record-only retry is the run's last kill: refused, it ends the run,
  // and the next run finds the record and finishes.
  it('throws when the record-only retry loses the race, and the next run finishes', async () => {
    const h = harness({}, [{ error: rejected() }, { before: otherTab(false) }])
    await expect(runRevoke(h.deps)).rejects.toBeInstanceOf(GroupRejectedError)
    expect(h.sends()).toEqual([FULL_KILL, TOMBSTONE_ONLY])
    expect(h.chain.tombstone.revoked).toBe(true)
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([FULL_KILL, TOMBSTONE_ONLY, RESCUE, FULL_SWEEP])
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })
})

describe('runRevoke, a send whose fate is unknown', () => {
  it('raises the floor past an undecided kill and stops before the sweep', async () => {
    const h = harness({}, [{ error: new GroupUndecidedError(['T1'], 500n) }])
    await expect(runRevoke(h.deps)).rejects.toBeInstanceOf(GroupUndecidedError)
    expect(h.raises).toEqual([500n])
    expect(h.sends()).toEqual([FULL_KILL])
    expect(h.calls.filter((c) => c === 'read')).toHaveLength(1)
  })

  // After the kill confirmed: interrupted, the undecided sweep its cause.
  it('raises the floor past an undecided sweep and throws', async () => {
    const h = harness({}, ['ok', { error: new GroupUndecidedError(['T2'], 600n) }])
    const err = await runRevoke(h.deps).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect((err as RevokeInterruptedError).cause).toBeInstanceOf(GroupUndecidedError)
    expect(h.raises).toEqual([11n, 600n])
    expect(h.sends()).toEqual([FULL_KILL, FULL_SWEEP])
  })

  it('passes a group never sent straight through, sending nothing else', async () => {
    const h = harness({}, [{ error: new GroupNotSentError(new Error('cancelled')) }])
    await expect(runRevoke(h.deps)).rejects.toBeInstanceOf(GroupNotSentError)
    expect(h.sends()).toEqual([FULL_KILL])
    expect(h.raises).toEqual([])
  })

  it('throws a sweep the chain refused, as interrupted after the kill', async () => {
    const h = harness({}, ['ok', { error: rejected() }])
    const err = await runRevoke(h.deps).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect((err as RevokeInterruptedError).cause).toBeInstanceOf(GroupRejectedError)
    expect(h.sends()).toEqual([FULL_KILL, FULL_SWEEP])
  })

  // A chain that confirms the kill and then reads as if it had not landed is
  // not one to plan a sweep from.
  it('stops when a read past a confirmed kill does not show the tombstone', async () => {
    const h = harness()
    const read = h.deps.readSnapshot
    let n = 0
    h.deps.readSnapshot = async (min) => {
      const s = await read(min)
      return n++ === 0 ? s : { ...s, tombstone: { ...UNWRITTEN, round: s.tombstone.round } }
    }
    const err = await runRevoke(h.deps).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect((err as RevokeInterruptedError).cause).toBeInstanceOf(RevokeNotShownError)
    expect(h.sends()).toEqual([FULL_KILL])
  })
})

describe('runRevoke, an error after a group confirmed', () => {
  it('says the kill confirmed when the sweep is never signed', async () => {
    const cause = new GroupNotSentError(new Error('cancelled'))
    const h = harness({}, ['ok', { error: cause }])
    const err = (await runRevoke(h.deps).catch((e: unknown) => e)) as RevokeInterruptedError
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect(err.cause).toBe(cause)
    expect(err.confirmed).toBe(1)
    expect(err.returned).toEqual({ usdc: 0n, algo: 0n })
  })

  it('keeps what a confirmed sweep brought back when the read after it fails', async () => {
    const h = harness()
    const read = h.deps.readSnapshot
    let n = 0
    const cause = new Error('algod down')
    h.deps.readSnapshot = async (min) => {
      if (n++ === 2) throw cause
      return read(min)
    }
    const err = (await runRevoke(h.deps).catch((e: unknown) => e)) as RevokeInterruptedError
    expect(h.sends()).toEqual([FULL_KILL, FULL_SWEEP])
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect(err.cause).toBe(cause)
    expect(err.confirmed).toBe(2)
    expect(err.returned).toEqual({ usdc: 499_818n, algo: 481_000n + POOL })
  })

  it('says so for a read that fails after the kill', async () => {
    const h = harness()
    const read = h.deps.readSnapshot
    let n = 0
    h.deps.readSnapshot = async (min) => {
      if (n++ === 1) throw new Error('algod down')
      return read(min)
    }
    const err = (await runRevoke(h.deps).catch((e: unknown) => e)) as RevokeInterruptedError
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect(err.confirmed).toBe(1)
  })

  // A group that confirmed is counted before anything after it can fail, the
  // floor's own write included.
  it('counts a confirmed kill when raising the floor after it throws', async () => {
    const cause = new Error('the floor could not be kept')
    const h = harness({}, [], {
      raiseFloor: () => {
        throw cause
      },
    })
    const err = (await runRevoke(h.deps).catch((e: unknown) => e)) as RevokeInterruptedError
    expect(h.sends()).toEqual([FULL_KILL])
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect(err.cause).toBe(cause)
    expect(err.confirmed).toBe(1)
  })

  // The first kill refused: nothing confirmed. The tombstone-only kill then
  // confirms, and the rescue after it is never signed.
  it('counts only groups that confirmed, not groups sent', async () => {
    const h = harness({}, [
      { error: rejected() },
      'ok',
      { error: new GroupNotSentError(new Error('cancelled')) },
    ])
    const err = (await runRevoke(h.deps).catch((e: unknown) => e)) as RevokeInterruptedError
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect(err.confirmed).toBe(1)
  })
})

describe('runRevoke, cards in other states', () => {
  it('writes only the record for a card under a foreign key, and ends done', async () => {
    const h = harness({ card: { ...LIVE, authAddress: OTHER } })
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([TOMBSTONE_ONLY])
    expect(outcome).toEqual({
      kind: 'done',
      state: 'off-leftover',
      returned: { usdc: 0n, algo: 0n },
    })
  })

  it('writes the record for a card already held by the account, then sweeps it', async () => {
    const h = harness({ card: { ...LIVE, authAddress: MAIN } })
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([TOMBSTONE_ONLY, FULL_SWEEP])
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })

  it('only sweeps a card that is switched off and held', async () => {
    const h = harness({ card: { ...LIVE, authAddress: MAIN }, tombstone: WRITTEN })
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([FULL_SWEEP])
    expect(h.stages).toEqual(['checking', 'returning', 'confirming', 'checking'])
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })

  it('rescues a card that still answers to its own key after the record, then sweeps', async () => {
    const h = harness({ tombstone: WRITTEN })
    const outcome = await runRevoke(h.deps)
    expect(h.sends()).toEqual([RESCUE, FULL_SWEEP])
    expect(outcome).toMatchObject({ kind: 'done', state: 'off-empty' })
  })

  it('ends exposed when an exposed card’s rescue fails, and moves nothing', async () => {
    const h = harness({ tombstone: WRITTEN }, [{ error: rejected() }])
    expect(await runRevoke(h.deps)).toEqual({
      kind: 'exposed',
      returned: { usdc: 0n, algo: 0n },
    })
    expect(h.sends()).toEqual([RESCUE])
  })

  describe('with a ticket open', () => {
    const ticket = { escrowLocal: { algoBalance: POOL, openTickets: 1n } }

    it('brings the USDC back and ends finishing', async () => {
      const h = harness({ card: { ...LIVE, ...ticket } })
      const outcome = await runRevoke(h.deps)
      expect(h.sends()).toEqual([FULL_KILL, 'sweep:main-fee,send-usdc'])
      expect(outcome).toEqual({
        kind: 'finishing',
        state: 'finishing-waiting',
        returned: { usdc: 499_818n, algo: 0n },
      })
    })

    // The ticket settles between the USDC's sweep and the read after it: the
    // rest can come back now, from the row's button.
    it('ends finishing when the rest is ready by the read after the sweep', async () => {
      const h = harness({ card: { ...LIVE, ...ticket } })
      const read = h.deps.readSnapshot
      let n = 0
      h.deps.readSnapshot = async (min) => {
        if (++n === 3) {
          h.chain.card = { ...h.chain.card, escrowLocal: { algoBalance: POOL, openTickets: 0n } }
        }
        return read(min)
      }
      const outcome = await runRevoke(h.deps)
      expect(h.sends()).toEqual([FULL_KILL, 'sweep:main-fee,send-usdc'])
      expect(outcome).toEqual({
        kind: 'finishing',
        state: 'finishing-ready',
        returned: { usdc: 499_818n, algo: 0n },
      })
    })

    it('sends no sweep when the card holds no USDC, and ends finishing', async () => {
      const h = harness({ card: { ...LIVE, ...ticket, usdc: 0n } })
      const outcome = await runRevoke(h.deps)
      expect(h.sends()).toEqual([FULL_KILL])
      expect(outcome).toEqual({
        kind: 'finishing',
        state: 'finishing-waiting',
        returned: { usdc: 0n, algo: 0n },
      })
    })

    it('sends nothing at all when switched off and still waiting', async () => {
      const h = harness({
        card: { ...LIVE, ...ticket, usdc: 0n, authAddress: MAIN },
        tombstone: WRITTEN,
      })
      expect(await runRevoke(h.deps)).toEqual({
        kind: 'nothing-to-do',
        state: 'finishing-waiting',
      })
      expect(h.sends()).toEqual([])
    })
  })

  it('finds nothing to do on a second run', async () => {
    const h = harness()
    await runRevoke(h.deps)
    const sent = h.sends().length
    expect(await runRevoke(h.deps)).toEqual({ kind: 'nothing-to-do', state: 'off-empty' })
    expect(h.sends()).toHaveLength(sent)
    // And it read past the last group the first run sent.
    expect(h.reads.at(-1)).toBe(12n)
  })
})

describe('runRevoke, refusals', () => {
  // The full kill's payment and fee, and the largest sweep's fees, above the
  // account's minimum balance.
  const ENOUGH =
    MAIN_ACCOUNT.minBalance + TOMBSTONE_MBR + 3n * MIN_FEE + SWEEP_FEE_BUDGET_TRANSACTIONS * MIN_FEE

  it('refuses one µALGO short before anything is signed', async () => {
    const h = harness({ main: { ...MAIN_ACCOUNT, balance: ENOUGH - 1n } })
    expect(await runRevoke(h.deps)).toEqual({
      kind: 'refused',
      reason: 'needs-algo',
      shortfall: 1n,
    })
    expect(h.sends()).toEqual([])
  })

  it('goes ahead at exactly enough', async () => {
    const h = harness({ main: { ...MAIN_ACCOUNT, balance: ENOUGH } })
    expect((await runRevoke(h.deps)).kind).toBe('done')
    expect(h.sends()[0]).toBe(FULL_KILL)
  })

  describe('a run that only sweeps', () => {
    const held = { card: { ...LIVE, authAddress: MAIN }, tombstone: WRITTEN }
    // main-fee, closeDeposit and its inner payment, the USDC close, the ALGO close.
    const SWEEP_FEE = 5n * MIN_FEE

    it('needs only the sweep’s fee above the minimum balance', async () => {
      const h = harness({
        ...held,
        main: { ...MAIN_ACCOUNT, balance: MAIN_ACCOUNT.minBalance + SWEEP_FEE },
      })
      expect((await runRevoke(h.deps)).kind).toBe('done')
      expect(h.sends()).toEqual([FULL_SWEEP])
    })

    it('refuses one µALGO short', async () => {
      const h = harness({
        ...held,
        main: { ...MAIN_ACCOUNT, balance: MAIN_ACCOUNT.minBalance + SWEEP_FEE - 1n },
      })
      expect(await runRevoke(h.deps)).toEqual({
        kind: 'refused',
        reason: 'needs-algo',
        shortfall: 1n,
      })
      expect(h.sends()).toEqual([])
    })
  })

  it('refuses a sweep the account cannot receive, after the kill', async () => {
    const h = harness({ main: { ...MAIN_ACCOUNT, usdc: null } })
    expect(await runRevoke(h.deps)).toEqual({ kind: 'refused', reason: 'main-usdc-not-opted-in' })
    expect(h.sends()).toEqual([FULL_KILL])
  })

  it.each(['account-changed', 'card-mismatch'] as const)(
    'refuses as %s when the read does, sending nothing',
    async (reason) => {
      const h = harness({}, [], {
        readSnapshot: async () => {
          throw new RevokeReadRefusedError(reason)
        },
      })
      expect(await runRevoke(h.deps)).toEqual({ kind: 'refused', reason })
      expect(h.sends()).toEqual([])
    },
  )

  // Not a refusal once the kill has confirmed: the run did change the chain.
  it('stops as interrupted when the account changes mid-run, after the kill', async () => {
    const h = harness()
    const read = h.deps.readSnapshot
    let n = 0
    h.deps.readSnapshot = async (min) => {
      if (n++ === 1) throw new RevokeReadRefusedError('account-changed')
      return read(min)
    }
    const err = (await runRevoke(h.deps).catch((e: unknown) => e)) as RevokeInterruptedError
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect(err.cause).toBeInstanceOf(RevokeReadRefusedError)
    expect(h.sends()).toEqual([FULL_KILL])
  })

  it('passes any other read failure through', async () => {
    const h = harness({}, [], {
      readSnapshot: async () => {
        throw new Error('algod down')
      },
    })
    await expect(runRevoke(h.deps)).rejects.toThrow('algod down')
  })
})
