// @vitest-environment node
import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import algosdk from 'algosdk'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getAlgodClientNoRetry } from '../algorand/algod'
import { GROUP_WATCH_MAX_MS } from './group-watch'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
  groupSendDeps,
  sendAndConfirm,
  type SendGroupDeps,
} from './send-group'

const FIRST = 1_000n
const LAST = FIRST + 10n
const sender = algosdk.generateAccount()

function group(signer?: algosdk.TransactionSigner): algosdk.AtomicTransactionComposer {
  const atc = new algosdk.AtomicTransactionComposer()
  const suggestedParams: algosdk.SuggestedParams = {
    fee: 1_000,
    flatFee: true,
    firstValid: FIRST,
    lastValid: LAST,
    genesisID: 'mainnet-v1.0',
    genesisHash: new Uint8Array(32).fill(3),
    minFee: 1_000,
  }
  for (const amount of [1n, 2n]) {
    atc.addTransaction({
      txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: sender.addr,
        receiver: sender.addr,
        amount,
        suggestedParams,
      }),
      signer: signer ?? algosdk.makeBasicAccountTransactionSigner(sender),
    })
  }
  return atc
}

const idsOf = (atc: algosdk.AtomicTransactionComposer) => atc.buildGroup().map((t) => t.txn.txID())

interface FakeAlgod {
  submit?: () => Promise<unknown>
  /** The node's round when the wait starts. */
  round?: bigint
  pending?: () => Promise<unknown>
}

/** An algod for the send and the wait, with the watch's reads beside it. */
function chain(over: FakeAlgod = {}, blocks: Record<string, string[]> = {}) {
  const log: string[] = []
  const algod = {
    sendRawTransaction: vi.fn((signed: Uint8Array[]) => ({
      do: async () => {
        log.push(`submit:${signed.length}`)
        return over.submit ? over.submit() : { txid: 'X' }
      },
    })),
    status: vi.fn(() => ({ do: async () => ({ lastRound: over.round ?? FIRST }) })),
    pendingTransactionInformation: vi.fn((id: string) => ({
      do: async () => {
        log.push(`pending:${id.slice(0, 4)}`)
        if (over.pending) return over.pending()
        throw new Error('Network request error. Received status 404 (Not Found)')
      },
    })),
    statusAfterBlock: vi.fn((round: bigint) => ({
      do: async () => ({ lastRound: round + 1n }),
    })),
  }
  const stages: string[] = []
  const deps = {
    algod: algod as unknown as algosdk.Algodv2,
    checkNetwork: vi.fn(async () => {}),
    blockTxIds: vi.fn(async (round: bigint) => {
      log.push(`block:${round}`)
      return blocks[round.toString()] ?? ['STRANGER']
    }),
    pause: vi.fn(async (_ms: number) => {}),
    now: vi.fn(() => 0),
    onStage: (stage: string) => stages.push(stage),
  } satisfies SendGroupDeps
  return { algod, deps, log, stages }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/**
 * What a client really throws for these answers to a send, over a stubbed
 * fetch: algosdk's own, the one Connect submits through
 * (getAlgodClientNoRetry), or algokit-utils' retrying one (getAlgodClient()).
 */
async function realSubmitError(
  answers: Array<{ status: number; body: string } | Error>,
  client: 'algosdk' | 'no-retry' | 'algokit',
): Promise<{ err: unknown; fetches: number }> {
  const queue = [...answers]
  const fetch = vi.fn(async () => {
    const next = queue.shift()
    if (next === undefined) throw new Error('no answer left')
    if (next instanceof Error) throw next
    return new Response(next.body, { status: next.status })
  })
  vi.stubGlobal('fetch', fetch)
  const algod =
    client === 'algosdk'
      ? new algosdk.Algodv2('', 'https://algod.example', '')
      : client === 'no-retry'
        ? getAlgodClientNoRetry()
        : AlgorandClient.fromConfig({ algodConfig: { server: 'https://algod.example', token: '' } })
            .client.algod
  try {
    await algod.sendRawTransaction(new Uint8Array([1, 2, 3])).do()
  } catch (err) {
    return { err, fetches: fetch.mock.calls.length }
  } finally {
    vi.unstubAllGlobals()
  }
  throw new Error('the send did not throw')
}

const body = (message: string) => JSON.stringify({ message })
const OVERSPEND =
  'TransactionPool.Remember: transaction ABC: overspend (account DEF, data {_struct:{} Status:Offline MicroAlgos:{Raw:1000}}, tried to spend {1000000})'

describe('sendAndConfirm, a send algod refuses outright', () => {
  it.each(['algosdk', 'algokit'] as const)(
    'is definite through %s’s client, carries algod’s words, and waits for nothing',
    async (client) => {
      const real = await realSubmitError([{ status: 400, body: body(OVERSPEND) }], client)
      // A 400 is not one the retrying client resends.
      expect(real.fetches).toBe(1)
      expect(real.err).toMatchObject({ status: 400, response: { status: 400 } })

      const { algod, deps, stages } = chain({ submit: () => Promise.reject(real.err) })
      const atc = group()
      const sent = sendAndConfirm(atc, deps)
      await expect(sent).rejects.toBeInstanceOf(GroupRejectedError)
      const err = (await sent.catch((e: unknown) => e)) as GroupRejectedError
      expect(err.status).toBe(400)
      expect(err.algodMessage).toBe(OVERSPEND)
      expect(err.txIds).toEqual(idsOf(atc))
      expect(algod.pendingTransactionInformation).not.toHaveBeenCalled()
      expect(deps.blockTxIds).not.toHaveBeenCalled()
      expect(stages).toEqual(['sending'])
    },
  )

  // Definite only because it answers the one attempt made: a resend can meet
  // a full pool while the first attempt lands.
  it('is definite for a single 400 from a full pool, through the submit’s client', async () => {
    const FULL = 'TransactionPool.Remember: transaction pool have reached capacity'
    const real = await realSubmitError([{ status: 400, body: body(FULL) }], 'no-retry')
    expect(real.fetches).toBe(1)
    const { deps } = chain({ submit: () => Promise.reject(real.err) })
    const err = (await sendAndConfirm(group(), deps).catch((e: unknown) => e)) as GroupRejectedError
    expect(err).toBeInstanceOf(GroupRejectedError)
    expect(err.algodMessage).toBe(FULL)
    expect(deps.blockTxIds).not.toHaveBeenCalled()
  })

  it('takes the error’s message when the body is not algod’s JSON', async () => {
    const real = await realSubmitError([{ status: 403, body: '<html>Forbidden</html>' }], 'algosdk')
    const { deps } = chain({ submit: () => Promise.reject(real.err) })
    const err = (await sendAndConfirm(group(), deps).catch((e: unknown) => e)) as GroupRejectedError
    expect(err).toBeInstanceOf(GroupRejectedError)
    expect(err.algodMessage).toContain('Received status 403')
  })
})

// algosdk's error as a client throws it, built by hand where a stubbed fetch
// cannot give the shape: a status no server sends, or one only on `response`.
function httpError(over: {
  status?: number
  responseStatus?: number
  message: string
  body?: string
}): Error {
  return Object.assign(new Error(over.message), {
    ...(over.status === undefined ? {} : { status: over.status }),
    response: { status: over.responseStatus ?? over.status, text: over.body },
  })
}

describe('sendAndConfirm, where a refusal starts and ends', () => {
  const confirmedAt = async () => ({ confirmedRound: FIRST + 2n, poolError: '' })

  it.each([
    [399, false],
    [400, true],
    [499, true],
    [500, false],
  ])('reads a %i as definite: %s', async (status, definite) => {
    const { deps } = chain({
      submit: () =>
        Promise.reject(
          httpError({ status, message: `Received status ${status}`, body: body('no') }),
        ),
      pending: confirmedAt,
    })
    const sent = sendAndConfirm(group(), deps)
    if (definite) await expect(sent).rejects.toBeInstanceOf(GroupRejectedError)
    else expect(await sent).toMatchObject({ confirmedRound: FIRST + 2n })
  })

  it('takes the status from the response when the error carries none of its own', async () => {
    const { deps } = chain({
      submit: () =>
        Promise.reject(
          httpError({ responseStatus: 400, message: 'bad request', body: body('no') }),
        ),
      pending: confirmedAt,
    })
    const err = (await sendAndConfirm(group(), deps).catch((e: unknown) => e)) as GroupRejectedError
    expect(err).toBeInstanceOf(GroupRejectedError)
    expect(err.status).toBe(400)
  })

  // A gateway can put algod's words in the body, or only in its own message.
  it.each([
    ['only in algod’s body', 'Received status 400', 'transaction already in pool'],
    ['only in the error’s message', 'transaction already in ledger', 'overspend'],
  ])('is not definite with the words %s', async (_name, message, inBody) => {
    const { deps } = chain({
      submit: () => Promise.reject(httpError({ status: 400, message, body: body(inBody) })),
      pending: confirmedAt,
    })
    expect(await sendAndConfirm(group(), deps)).toMatchObject({ confirmedRound: FIRST + 2n })
  })
})

describe('sendAndConfirm, a send that may have reached a pool', () => {
  // Each of these leaves open that the group is in; the pending lookup then
  // confirms it, as it would.
  it.each([
    ['already in the ledger', 400, 'TransactionPool.Remember: transaction already in ledger: ABC'],
    ['already in the pool', 400, 'TransactionPool.Remember: transaction already in pool'],
    [
      'an overlapping lease',
      400,
      'TransactionPool.Remember: transaction ABC using an overlapping lease (sender, lease):(DEF, GHI)',
    ],
    ['dead', 400, 'TransactionPool.Remember: txn dead: round 1012 outside of 1000--1010'],
    ['a timeout', 408, 'request timeout'],
    ['too large, as a gateway says', 413, 'payload too large'],
    ['rate limited', 429, 'rate limited'],
    ['a server error', 500, 'internal error'],
    ['unavailable', 503, 'catching up'],
  ])('is not definite when %s', async (_name, status, message) => {
    const real = await realSubmitError([{ status, body: body(message) }], 'algosdk')
    const { deps, stages } = chain({
      submit: () => Promise.reject(real.err),
      pending: async () => ({ confirmedRound: FIRST + 2n, poolError: '' }),
    })
    expect(await sendAndConfirm(group(), deps)).toMatchObject({ confirmedRound: FIRST + 2n })
    expect(stages).toEqual(['sending', 'confirming'])
  })

  // Not every rejection is an Error: whatever it is, only a status says
  // algod refused, and none here does.
  it.each([
    ['null', null],
    ['a string', 'socket hang up'],
  ])(
    'is not definite when the submit rejects with %s, and the blocks decide',
    async (_name, err) => {
      const atc = group()
      const { deps } = chain({ submit: () => Promise.reject(err) })
      deps.blockTxIds.mockImplementation(async (round: bigint) =>
        round === FIRST + 1n ? [idsOf(atc)[0]] : ['STRANGER'],
      )
      expect(await sendAndConfirm(atc, deps)).toEqual({
        confirmedRound: FIRST + 1n,
        txIds: idsOf(atc),
      })
    },
  )

  it('is not definite when the network fails, which neither client retries', async () => {
    const lost = new TypeError('fetch failed')
    for (const client of ['algosdk', 'algokit'] as const) {
      const real = await realSubmitError([lost], client)
      expect(real.fetches).toBe(1)
      const { deps } = chain({
        submit: () => Promise.reject(real.err),
        pending: async () => ({ confirmedRound: FIRST, poolError: '' }),
      })
      expect(await sendAndConfirm(group(), deps)).toMatchObject({ confirmedRound: FIRST })
    }
  })

  // The submit's own client sends once, so a gateway's 503 is the answer to
  // the only attempt, and that attempt may have reached a node: the blocks
  // decide.
  it('watches the blocks after a 503, which the submit’s client does not resend', async () => {
    const real = await realSubmitError(
      [{ status: 503, body: body('upstream timed out') }],
      'no-retry',
    )
    expect(real.fetches).toBe(1)
    const { algod, deps, stages } = chain({ submit: () => Promise.reject(real.err) })
    const atc = group()
    deps.blockTxIds.mockImplementation(async (round: bigint) =>
      round === FIRST + 2n ? [idsOf(atc)[0]] : ['STRANGER'],
    )
    expect(await sendAndConfirm(atc, deps)).toEqual({
      confirmedRound: FIRST + 2n,
      txIds: idsOf(atc),
    })
    expect(algod.sendRawTransaction).toHaveBeenCalledTimes(1)
    expect(stages).toEqual(['sending', 'confirming'])
  })

  // A message no earlier landing could cause is still not definite when it
  // comes from a resend (a gateway's own, say): "already in ledger" is what a
  // resend after an attempt that landed meets.
  it('reads “already in ledger” as not definite when it answers a resend after a 503', async () => {
    const real = await realSubmitError(
      [
        { status: 503, body: body('upstream timed out') },
        { status: 400, body: body('TransactionPool.Remember: transaction already in ledger: A') },
      ],
      'algokit',
    )
    expect(real.fetches).toBe(2)
    expect(real.err).toMatchObject({ status: 400 })
    const { deps } = chain(
      { submit: () => Promise.reject(real.err) },
      { [(FIRST + 1n).toString()]: [] },
    )
    const atc = group()
    deps.blockTxIds.mockImplementation(async (round: bigint) =>
      round === FIRST + 1n ? [idsOf(atc)[1]] : ['STRANGER'],
    )
    expect(await sendAndConfirm(atc, deps)).toEqual({
      confirmedRound: FIRST + 1n,
      txIds: idsOf(atc),
    })
  })

  it('counts a send that never answers as lost, not refused', async () => {
    vi.useFakeTimers()
    const { deps } = chain({
      submit: () => new Promise(() => {}),
      pending: async () => ({ confirmedRound: FIRST + 1n, poolError: '' }),
    })
    const sent = sendAndConfirm(group(), deps)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await sent).toMatchObject({ confirmedRound: FIRST + 1n })
  })
})

describe('sendAndConfirm, the wait', () => {
  it('sends the signed group, then trusts the pending lookup’s round', async () => {
    const { algod, deps, stages } = chain({
      pending: async () => ({ confirmedRound: FIRST + 3n, poolError: '' }),
    })
    const atc = group()
    expect(await sendAndConfirm(atc, deps)).toEqual({
      confirmedRound: FIRST + 3n,
      txIds: idsOf(atc),
    })
    expect(algod.sendRawTransaction).toHaveBeenCalledTimes(1)
    expect(algod.sendRawTransaction.mock.calls[0][0]).toHaveLength(2)
    expect(deps.blockTxIds).not.toHaveBeenCalled()
    expect(stages).toEqual(['sending', 'confirming'])
  })

  // A node load-balanced in front of another answers 404 for a group the
  // other confirmed. So absence ends the wait, and the blocks decide.
  it('never reads a failure from the pending lookup’s silence', async () => {
    const atc = group()
    const { algod, deps } = chain({}, {})
    deps.blockTxIds.mockImplementation(async (round: bigint) =>
      round === FIRST + 4n ? [idsOf(atc)[0]] : [],
    )
    expect(await sendAndConfirm(atc, deps)).toMatchObject({ confirmedRound: FIRST + 4n })
    // It waited, round by round, until the node had passed the window.
    expect(algod.statusAfterBlock).toHaveBeenLastCalledWith(LAST)
  })

  it('reads an answer that names no round as no answer', async () => {
    const atc = group()
    const { deps } = chain({ pending: async () => ({ poolError: '' }) })
    deps.blockTxIds.mockImplementation(async (round: bigint) =>
      round === LAST ? [idsOf(atc)[1]] : [],
    )
    expect(await sendAndConfirm(atc, deps)).toMatchObject({ confirmedRound: LAST })
  })

  it.each([
    ['the first valid round', FIRST],
    ['the last valid round', LAST],
  ])('trusts a round of exactly %s', async (_name, round) => {
    const { deps } = chain({ pending: async () => ({ confirmedRound: round, poolError: '' }) })
    expect(await sendAndConfirm(group(), deps)).toMatchObject({ confirmedRound: round })
    expect(deps.blockTxIds).not.toHaveBeenCalled()
  })

  // A round before the window is no round the group can be in: the blocks
  // decide.
  it('does not take the round before the window, and lets the blocks decide', async () => {
    const atc = group()
    const { deps } = chain({ pending: async () => ({ confirmedRound: FIRST - 1n, poolError: '' }) })
    deps.blockTxIds.mockImplementation(async (round: bigint) =>
      round === FIRST + 2n ? [idsOf(atc)[0]] : [],
    )
    expect(await sendAndConfirm(atc, deps)).toMatchObject({ confirmedRound: FIRST + 2n })
  })

  // The group lands whole or not at all, so one id answers for it: the first.
  it('asks after the group’s first transaction', async () => {
    const atc = group()
    const [first] = idsOf(atc)
    const { algod, deps } = chain()
    algod.pendingTransactionInformation.mockImplementation((id: string) => ({
      do: async () => {
        if (id === first) return { confirmedRound: FIRST + 3n, poolError: '' }
        throw new Error('Network request error. Received status 404 (Not Found)')
      },
    }))
    expect(await sendAndConfirm(atc, deps)).toMatchObject({ confirmedRound: FIRST + 3n })
    expect(deps.blockTxIds).not.toHaveBeenCalled()
  })

  it('does not take a round outside the group’s window', async () => {
    const { deps } = chain({ pending: async () => ({ confirmedRound: LAST + 1n, poolError: '' }) })
    await expect(sendAndConfirm(group(), deps)).rejects.toBeInstanceOf(GroupExpiredError)
  })

  // A pool error is one node's: another node's pool may hold the group.
  it('goes to the blocks on a pool error, which can still confirm it', async () => {
    const atc = group()
    const { algod, deps } = chain({ pending: async () => ({ poolError: 'overspend' }) })
    deps.blockTxIds.mockImplementation(async (round: bigint) =>
      round === FIRST ? [idsOf(atc)[0]] : [],
    )
    expect(await sendAndConfirm(atc, deps)).toMatchObject({ confirmedRound: FIRST })
    expect(algod.pendingTransactionInformation).toHaveBeenCalledTimes(1)
  })

  it('goes to the blocks when the node’s status cannot be read', async () => {
    const { algod, deps } = chain()
    algod.status.mockReturnValue({
      do: () => Promise.reject(new Error('503')),
    } as unknown as ReturnType<typeof algod.status>)
    await expect(sendAndConfirm(group(), deps)).rejects.toBeInstanceOf(GroupExpiredError)
    expect(algod.pendingTransactionInformation).not.toHaveBeenCalled()
  })

  it('stops waiting on a node that never moves past a round', async () => {
    const { algod, deps } = chain()
    algod.statusAfterBlock.mockImplementation((round: bigint) => ({
      do: async () => ({ lastRound: round }),
    }))
    await expect(sendAndConfirm(group(), deps)).rejects.toBeInstanceOf(GroupExpiredError)
    expect(algod.statusAfterBlock).toHaveBeenCalledTimes(1)
  })

  // The bound must still cover a node a little behind: one two rounds short
  // of the window walks every round of it, and sees the group confirm in its
  // last.
  it('waits long enough for a node two rounds behind to see the window’s last round', async () => {
    let nodeRound = FIRST - 2n
    const { algod, deps } = chain({ round: nodeRound })
    algod.statusAfterBlock.mockImplementation((round: bigint) => ({
      do: async () => ({ lastRound: (nodeRound = round + 1n) }),
    }))
    algod.pendingTransactionInformation.mockImplementation(() => ({
      do: async () => {
        if (nodeRound >= LAST) return { confirmedRound: LAST, poolError: '' }
        throw new Error('Network request error. Received status 404 (Not Found)')
      },
    }))
    expect(await sendAndConfirm(group(), deps)).toMatchObject({ confirmedRound: LAST })
    expect(deps.blockTxIds).not.toHaveBeenCalled()
  })

  it('stops waiting after a bounded number of rounds, however far behind the node is', async () => {
    const { algod, deps } = chain({ round: FIRST - 1_000n })
    await expect(sendAndConfirm(group(), deps)).rejects.toBeInstanceOf(GroupExpiredError)
    expect(algod.statusAfterBlock.mock.calls.length).toBeLessThanOrEqual(13)
  })
})

describe('sendAndConfirm, the verdict from blocks', () => {
  it('watches exactly the group’s ids over its window', async () => {
    const atc = group()
    const { deps, log } = chain()
    await expect(sendAndConfirm(atc, deps)).rejects.toBeInstanceOf(GroupExpiredError)
    const blocks = log.filter((l) => l.startsWith('block:'))
    expect(blocks[0]).toBe(`block:${FIRST}`)
    expect(blocks.at(-1)).toBe(`block:${LAST}`)
    expect(blocks).toHaveLength(11)
  })

  // Legs signed with different windows: the watch covers every round any leg
  // could land in, and calls it expired only past the last of them.
  it('watches the widest window the legs give it', async () => {
    const atc = new algosdk.AtomicTransactionComposer()
    for (const [firstValid, lastValid] of [
      [FIRST + 2n, LAST],
      [FIRST, LAST - 2n],
      [FIRST + 1n, LAST - 1n],
    ]) {
      atc.addTransaction({
        txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
          sender: sender.addr,
          receiver: sender.addr,
          amount: firstValid,
          suggestedParams: {
            fee: 1_000,
            flatFee: true,
            firstValid,
            lastValid,
            genesisID: 'mainnet-v1.0',
            genesisHash: new Uint8Array(32).fill(3),
            minFee: 1_000,
          },
        }),
        signer: algosdk.makeBasicAccountTransactionSigner(sender),
      })
    }
    const { deps, log } = chain()
    const err = (await sendAndConfirm(atc, deps).catch((e: unknown) => e)) as GroupExpiredError
    expect(err).toBeInstanceOf(GroupExpiredError)
    expect(err.lastValid).toBe(LAST)
    const blocks = log.filter((l) => l.startsWith('block:'))
    expect(blocks[0]).toBe(`block:${FIRST}`)
    expect(blocks.at(-1)).toBe(`block:${LAST}`)
  })

  it('says expired, with the last valid round, when no block holds it', async () => {
    const atc = group()
    const err = (await sendAndConfirm(atc, chain().deps).catch(
      (e: unknown) => e,
    )) as GroupExpiredError
    expect(err).toBeInstanceOf(GroupExpiredError)
    expect(err.lastValid).toBe(LAST)
    expect(err.txIds).toEqual(idsOf(atc))
  })

  it('says undecided, with the round a caller must read past, when no block can be read', async () => {
    const atc = group()
    const { deps } = chain()
    let clock = 0
    deps.now.mockImplementation(() => clock)
    deps.pause.mockImplementation(async (ms: number) => {
      clock += ms
    })
    deps.blockTxIds.mockRejectedValue(new Error('404'))
    const err = (await sendAndConfirm(atc, deps).catch((e: unknown) => e)) as GroupUndecidedError
    expect(err).toBeInstanceOf(GroupUndecidedError)
    expect(err.lastValid).toBe(LAST)
    expect(err.txIds).toEqual(idsOf(atc))
    expect(clock).toBeGreaterThanOrEqual(GROUP_WATCH_MAX_MS)
  })
})

describe('sendAndConfirm, a signature that fails', () => {
  it('sends nothing, and keeps the signer’s error', async () => {
    const cause = new Error('worker refused')
    const { algod, deps, stages } = chain()
    const err = (await sendAndConfirm(
      group(async () => {
        throw cause
      }),
      deps,
    ).catch((e: unknown) => e)) as GroupNotSentError
    expect(err).toBeInstanceOf(GroupNotSentError)
    expect(err.cause).toBe(cause)
    expect(algod.sendRawTransaction).not.toHaveBeenCalled()
    expect(stages).toEqual([])
  })
})

describe('groupSendDeps', () => {
  const MAINNET = Uint8Array.from(atob('wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='), (c) =>
    c.charCodeAt(0),
  )

  it('checks the network and reads blocks through the algod it is handed', async () => {
    const getTransactionParams = vi.fn(() => ({
      do: async () => ({ genesisHash: MAINNET, minFee: 1000 }),
    }))
    const getBlockTxids = vi.fn(() => ({
      doRaw: async () => new TextEncoder().encode('{"blockTxids":["A"]}'),
    }))
    const algod = { getTransactionParams, getBlockTxids } as unknown as algosdk.Algodv2
    const deps = groupSendDeps('mainnet', algod)
    expect(deps.algod).toBe(algod)
    await deps.checkNetwork()
    expect(await deps.blockTxIds(7n)).toEqual(['A'])
    expect(getTransactionParams).toHaveBeenCalledTimes(1)
    expect(getBlockTxids).toHaveBeenCalledWith(7n)
  })

  it('throws from the network check for an algod on another network', async () => {
    const algod = {
      getTransactionParams: () => ({
        do: async () => ({ genesisHash: new Uint8Array(32).fill(1), minFee: 1000 }),
      }),
    } as unknown as algosdk.Algodv2
    await expect(groupSendDeps('mainnet', algod).checkNetwork()).rejects.toThrow(
      'does not serve mainnet',
    )
  })
})
