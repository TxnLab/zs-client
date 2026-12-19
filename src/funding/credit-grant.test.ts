// @vitest-environment node
import { generateKeyPairSync, randomBytes } from 'node:crypto'

import { base64 } from '@scure/base'
import {
  blindCredit,
  epochStartMs,
  GRACE_MS,
  MAX_ISSUE_BATCH,
  verifyCredit,
  verifyDayKey,
  type DayKey,
  type PendingCredit,
} from '@txnlab/zs-proto/freecredit'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
  executeDayKey,
  executeIssue,
  ipBucket,
  type CreditIssuerDeps,
  type IssueInput,
} from './credit-grant'
import {
  DayKeys,
  newDaySigner,
  parseIssuerMaster,
  type DaySigner,
  type IssuerMaster,
} from './credit-issuer'
import { InMemoryCreditStore } from './credit-store'
import { UNKNOWN_IP } from './sponsor-gate'

const EPOCH = 20_000
const NOON = epochStartMs(EPOCH) + 12 * 3600 * 1000
const NODE = { op: 1, node: 2 }
const IP = '203.0.113.9'
const CRED = 'credential-abc'

let master: IssuerMaster
let deployment: Uint8Array
let signers: Map<number, DaySigner>
let dayKey: DayKey

beforeAll(async () => {
  master = parseIssuerMaster(
    generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  )
  deployment = new Uint8Array(randomBytes(32))
  signers = new Map()
  for (const e of [EPOCH, EPOCH + 1]) signers.set(e, await newDaySigner(master, deployment, e))
  dayKey = await verifyDayKey([master.publicKey], deployment, signers.get(EPOCH)!.cert)
})

function harness(over: Partial<CreditIssuerDeps> = {}) {
  const store = new InMemoryCreditStore()
  const deps: CreditIssuerDeps = {
    keys: new DayKeys(store, master, async (_d, e) => signers.get(e)!),
    store,
    caps: { perCredential: 20, perIp: 100, total: 1000 },
    deployments: new Set([base64.encode(deployment)]),
    nowMs: () => NOON,
    ...over,
  }
  return { deps, store }
}

async function blinded(
  n: number,
  key = dayKey,
): Promise<{ blinded: string[]; pending: PendingCredit[] }> {
  const out = await Promise.all(Array.from({ length: n }, () => blindCredit(key, deployment, NODE)))
  return { blinded: out.map((o) => base64.encode(o.blinded)), pending: out.map((o) => o.pending) }
}

function issueInput(b: string[], over: Partial<IssueInput> = {}): IssueInput {
  return {
    deployment: base64.encode(deployment),
    epoch: EPOCH,
    blinded: b,
    credentialId: CRED,
    turnstileToken: 'tok',
    ...over,
  }
}

const pass = async () => true

function counterSum(store: InMemoryCreditStore): number {
  return [...store.counters.values()].reduce((a, b) => a + b, 0)
}

describe('executeDayKey', () => {
  it('serves the certified day key for a served deployment and an issuable epoch', async () => {
    const { deps } = harness()
    const r = await executeDayKey(deps, { deployment: base64.encode(deployment), epoch: EPOCH })
    expect(r).toEqual({ ok: true, cert: signers.get(EPOCH)!.cert })
  })

  it('refuses a deployment it does not serve, in any spelling', async () => {
    const { deps, store } = harness()
    for (const d of [
      base64.encode(new Uint8Array(32)),
      'not base64!',
      base64.encode(deployment.subarray(1)),
    ]) {
      expect(await executeDayKey(deps, { deployment: d, epoch: EPOCH })).toEqual({
        ok: false,
        reason: 'deployment_not_served',
      })
    }
    expect(store.dayKeys.size).toBe(0)
  })

  it('refuses an epoch outside the accepted ones, and takes the next day inside the grace', async () => {
    const d = base64.encode(deployment)
    const { deps } = harness()
    expect(await executeDayKey(deps, { deployment: d, epoch: EPOCH + 1 })).toEqual({
      ok: false,
      reason: 'epoch_not_issuable',
    })
    expect(await executeDayKey(deps, { deployment: d, epoch: EPOCH - 1 })).toMatchObject({
      ok: false,
    })
    const late = harness({ nowMs: () => epochStartMs(EPOCH + 1) - GRACE_MS })
    expect(await executeDayKey(late.deps, { deployment: d, epoch: EPOCH + 1 })).toMatchObject({
      ok: true,
    })
  })
})

describe('executeIssue', () => {
  it('signs a full batch', async () => {
    const { deps } = harness({ caps: { perCredential: 100, perIp: 100, total: 1000 } })
    const r = await executeIssue(
      deps,
      issueInput((await blinded(MAX_ISSUE_BATCH)).blinded),
      IP,
      pass,
    )
    expect(r).toMatchObject({ ok: true, signatures: { length: MAX_ISSUE_BATCH } })
  })

  it('signs credits a node accepts', async () => {
    const { deps } = harness()
    const { blinded: b, pending } = await blinded(3)
    const r = await executeIssue(deps, issueInput(b), IP, pass)
    if (!r.ok) throw new Error(r.reason)
    expect(r.signatures).toHaveLength(3)
    for (const [i, s] of r.signatures.entries()) {
      const c = await pending[i]!.finalize(base64.decode(s))
      await expect(
        verifyCredit([master.publicKey], deployment, NODE, [EPOCH], c),
      ).resolves.toBeUndefined()
    }
  })

  it('checks Turnstile with the caller IP and charges nothing on a failure', async () => {
    const { deps, store } = harness()
    const turnstile = vi.fn(async () => false)
    const r = await executeIssue(deps, issueInput((await blinded(1)).blinded), IP, turnstile)
    expect(r).toEqual({ ok: false, reason: 'turnstile_failed' })
    expect(turnstile).toHaveBeenCalledWith('tok', IP)
    expect(counterSum(store)).toBe(0)
  })

  it('refuses a malformed batch before Turnstile and charges nothing', async () => {
    const { deps, store } = harness()
    const turnstile = vi.fn(pass)
    const one = (await blinded(1)).blinded[0]!
    for (const b of [[], Array<string>(21).fill(one), ['%%%']]) {
      expect(await executeIssue(deps, issueInput(b), IP, turnstile)).toEqual({
        ok: false,
        reason: 'bad_request',
      })
    }
    expect(turnstile).not.toHaveBeenCalled()
    expect(
      await executeIssue(deps, issueInput([one], { epoch: EPOCH + 5 }), IP, turnstile),
    ).toEqual({
      ok: false,
      reason: 'epoch_not_issuable',
    })
    expect(turnstile).not.toHaveBeenCalled()
    expect(counterSum(store)).toBe(0)
  })

  it('refuses a message the day key cannot sign and charges nothing', async () => {
    const { deps, store } = harness()
    const s = signers.get(EPOCH)!
    const atModulus = new Uint8Array(
      Buffer.from(s.modulus.toString(16).padStart(s.size * 2, '0'), 'hex'),
    )
    const one = (await blinded(1)).blinded[0]!
    const turnstile = vi.fn(pass)
    for (const bad of [base64.encode(atModulus), base64.encode(new Uint8Array(s.size - 1))]) {
      expect(await executeIssue(deps, issueInput([one, bad]), IP, turnstile)).toEqual({
        ok: false,
        reason: 'bad_request',
      })
    }
    expect(turnstile).not.toHaveBeenCalled()
    expect(counterSum(store)).toBe(0)
  })

  it('spends no Turnstile token when the day key cannot be had', async () => {
    const { deps } = harness({
      keys: new DayKeys(new InMemoryCreditStore(), master, async () => {
        throw new Error('kv down')
      }),
    })
    const turnstile = vi.fn(pass)
    await expect(
      executeIssue(deps, issueInput((await blinded(1)).blinded), IP, turnstile),
    ).rejects.toThrow('kv down')
    expect(turnstile).not.toHaveBeenCalled()
  })

  it('grants nothing on a counter another request already pushed past its cap', async () => {
    const { deps, store } = harness({ caps: { perCredential: 20, perIp: 100, total: 10 } })
    // As if other requests charged 14 of a cap of 10 and have yet to give back.
    store.counters.set('zs:credit:all:' + EPOCH, 14)
    const { blinded: b } = await blinded(3)
    expect(await executeIssue(deps, issueInput(b), IP, pass)).toMatchObject({
      reason: 'credits_exhausted',
    })
    expect(store.counters.get('zs:credit:all:' + EPOCH)).toBe(14)
    expect([...store.counters.values()].filter((v) => v !== 14)).toEqual([0, 0])
  })

  it('takes back the charges that landed when one counter fails, and reports the failure', async () => {
    const { deps, store } = harness()
    const add = store.add.bind(store)
    vi.spyOn(store, 'add').mockImplementation((kind, ...rest) =>
      kind === 'ip' ? Promise.reject(new Error('kv down')) : add(kind, ...rest),
    )
    await expect(
      executeIssue(deps, issueInput((await blinded(2)).blinded), IP, pass),
    ).rejects.toThrow('kv down')
    expect(counterSum(store)).toBe(0)
  })

  it('reports the signing failure even when the give-back fails too', async () => {
    const faulty: DaySigner = {
      ...signers.get(EPOCH)!,
      pk: generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey,
    }
    const { deps, store } = harness({
      keys: new DayKeys(new InMemoryCreditStore(), master, async () => faulty),
    })
    vi.spyOn(store, 'subtract').mockRejectedValue(new Error('kv down'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(
      executeIssue(deps, issueInput((await blinded(1)).blinded), IP, pass),
    ).rejects.toThrow(/signature check failed/)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('counts an IPv6 host by its /64', async () => {
    const { deps } = harness({ caps: { perCredential: 20, perIp: 2, total: 1000 } })
    const { blinded: b } = await blinded(2)
    expect(await executeIssue(deps, issueInput(b), '2001:db8:1:2::1', pass)).toMatchObject({
      ok: true,
    })
    expect(
      await executeIssue(deps, issueInput(b, { credentialId: 'x' }), '2001:db8:1:2:ffff::9', pass),
    ).toMatchObject({ reason: 'credits_exhausted' })
    expect(
      await executeIssue(deps, issueInput(b, { credentialId: 'y' }), '2001:db8:1:3::1', pass),
    ).toMatchObject({ ok: true })
  })

  it('signs the first messages a nearly spent credential cap allows, then refuses until the next day', async () => {
    const { deps } = harness({ caps: { perCredential: 5, perIp: 100, total: 1000 } })
    const { blinded: b } = await blinded(3)
    expect(await executeIssue(deps, issueInput(b), IP, pass)).toMatchObject({
      ok: true,
      signatures: { length: 3 },
    })
    const second = await executeIssue(deps, issueInput(b), IP, pass)
    if (!second.ok) throw new Error(second.reason)
    expect(second.signatures).toHaveLength(2)
    expect(await executeIssue(deps, issueInput(b), IP, pass)).toEqual({
      ok: false,
      reason: 'credits_exhausted',
      retryAfterMs: epochStartMs(EPOCH + 1) - NOON,
    })
    // Another credential on the same IP is untouched by this one's cap.
    expect(
      await executeIssue(deps, issueInput(b, { credentialId: 'other' }), IP, pass),
    ).toMatchObject({ ok: true })
  })

  it('holds each of the IP and total caps on its own', async () => {
    const { blinded: b } = await blinded(2)
    const ipCapped = harness({ caps: { perCredential: 20, perIp: 3, total: 1000 } }).deps
    expect(await executeIssue(ipCapped, issueInput(b), IP, pass)).toMatchObject({
      ok: true,
      signatures: { length: 2 },
    })
    expect(
      await executeIssue(ipCapped, issueInput(b, { credentialId: 'x' }), IP, pass),
    ).toMatchObject({
      ok: true,
      signatures: { length: 1 },
    })
    expect(
      await executeIssue(ipCapped, issueInput(b, { credentialId: 'y' }), IP, pass),
    ).toMatchObject({
      reason: 'credits_exhausted',
    })
    expect(
      await executeIssue(ipCapped, issueInput(b, { credentialId: 'y' }), '198.51.100.1', pass),
    ).toMatchObject({
      ok: true,
    })

    const totalCapped = harness({ caps: { perCredential: 20, perIp: 100, total: 3 } }).deps
    expect(await executeIssue(totalCapped, issueInput(b), IP, pass)).toMatchObject({ ok: true })
    expect(
      await executeIssue(totalCapped, issueInput(b, { credentialId: 'z' }), '198.51.100.1', pass),
    ).toMatchObject({ ok: true, signatures: { length: 1 } })
    expect(
      await executeIssue(totalCapped, issueInput(b, { credentialId: 'w' }), '198.51.100.2', pass),
    ).toMatchObject({ reason: 'credits_exhausted' })
  })

  it('leaves every counter at what it signed after a partial grant', async () => {
    const { deps, store } = harness({ caps: { perCredential: 4, perIp: 100, total: 1000 } })
    const { blinded: b } = await blinded(3)
    await executeIssue(deps, issueInput(b), IP, pass)
    await executeIssue(deps, issueInput(b), IP, pass)
    await executeIssue(deps, issueInput(b), IP, pass)
    expect([...store.counters.values()]).toEqual([4, 4, 4])
  })

  it('skips the IP cap for an unresolved IP and keeps the others', async () => {
    const { deps, store } = harness({ caps: { perCredential: 2, perIp: 1, total: 1000 } })
    const { blinded: b } = await blinded(3)
    expect(await executeIssue(deps, issueInput(b), UNKNOWN_IP, pass)).toMatchObject({
      signatures: { length: 2 },
    })
    expect(store.counters.size).toBe(2)
  })

  it('counts each epoch on its own', async () => {
    const late = epochStartMs(EPOCH + 1) - GRACE_MS / 2
    const { deps } = harness({
      caps: { perCredential: 2, perIp: 100, total: 1000 },
      nowMs: () => late,
    })
    const today = await blinded(2)
    expect(await executeIssue(deps, issueInput(today.blinded), IP, pass)).toMatchObject({
      ok: true,
    })
    expect(await executeIssue(deps, issueInput(today.blinded), IP, pass)).toMatchObject({
      reason: 'credits_exhausted',
      retryAfterMs: GRACE_MS / 2,
    })
    const nextKey = await verifyDayKey([master.publicKey], deployment, signers.get(EPOCH + 1)!.cert)
    const tomorrow = await blinded(2, nextKey)
    expect(
      await executeIssue(deps, issueInput(tomorrow.blinded, { epoch: EPOCH + 1 }), IP, pass),
    ).toMatchObject({
      ok: true,
      signatures: { length: 2 },
    })
  })

  it('keeps no raw credential id or IP in the store', async () => {
    const { deps, store } = harness()
    await executeIssue(deps, issueInput((await blinded(1)).blinded), IP, pass)
    for (const k of store.counters.keys()) {
      expect(k).not.toContain(CRED)
      expect(k).not.toContain(IP)
    }
  })

  it('gives the charge back when signing fails', async () => {
    const good = signers.get(EPOCH)!
    const faulty: DaySigner = {
      ...good,
      pk: generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey,
    }
    const { deps, store } = harness({
      keys: new DayKeys(new InMemoryCreditStore(), master, async () => faulty),
    })
    await expect(
      executeIssue(deps, issueInput((await blinded(2)).blinded), IP, pass),
    ).rejects.toThrow(/signature check failed/)
    expect(counterSum(store)).toBe(0)
  })
})

describe('ipBucket', () => {
  it.each([
    ['203.0.113.9', '203.0.113.9'],
    ['::ffff:203.0.113.9', '203.0.113.9'],
    ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['2001:db8::', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['1:2:3:4:5:6:7:8', '1:2:3:4::/64'],
    ['unknown', 'unknown'],
    ['1::2::3', '1::2::3'],
    ['1:2:3:4::5:6:7:8::', '1:2:3:4::5:6:7:8::'],
    ['1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7:8:9'],
    ['1:2:3:4:5:6::8', '1:2:3:4::/64'],
    ['1:2:3:4:5:6:7::8', '1:2:3:4:5:6:7::8'],
    ['1:2:3:4:5:6:7:8::', '1:2:3:4:5:6:7:8::'],
    ['1:2:3:4:5:6:7', '1:2:3:4:5:6:7'],
    ['g::1', 'g::1'],
  ])('%s counts as %s', (ip, want) => {
    expect(ipBucket(ip)).toBe(want)
  })
})
