// @vitest-environment node
import { generateKeyPairSync, randomBytes } from 'node:crypto'

import { base64 } from '@scure/base'
import {
  blindCredit,
  CODE_CREDITS_EXHAUSTED,
  CODE_EPOCH_NOT_ISSUABLE,
  epochStartMs,
  MAX_ISSUE_BATCH,
  verifyDayKey,
} from '@txnlab/zs-proto/freecredit'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { DayKeys, newDaySigner, parseIssuerMaster, type DaySigner } from './credit-issuer'
import {
  CREDENTIAL_HEADER,
  parseDeployments,
  resolveIssuer,
  serveDayKey,
  serveIssue,
  TURNSTILE_ACTION,
  TURNSTILE_HEADER,
  validateDayKeyInput,
  validateIssueInput,
  type Issuer,
} from './credit-server'
import { InMemoryCreditStore } from './credit-store'

const EPOCH = 20_000
const NOON = epochStartMs(EPOCH) + 12 * 3600 * 1000
const DEP = base64.encode(new Uint8Array(32).fill(1))
const IP = '203.0.113.9'

let pem: string
let deployment: Uint8Array
let signer: DaySigner

beforeAll(async () => {
  pem = generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString()
  deployment = new Uint8Array(randomBytes(32))
  signer = await newDaySigner(parseIssuerMaster(pem), deployment, EPOCH)
})

function issuer(perCredential = 20, now = NOON): Issuer {
  const store = new InMemoryCreditStore()
  return {
    turnstileSecret: 'secret',
    deps: {
      keys: new DayKeys(store, parseIssuerMaster(pem), async () => signer),
      store,
      caps: { perCredential, perIp: 100, total: 1000 },
      deployments: new Set([base64.encode(deployment)]),
      nowMs: () => now,
    },
  }
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://app.example${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const gate = { [CREDENTIAL_HEADER]: 'cred', [TURNSTILE_HEADER]: 'tok' }

async function blindedB64(n: number): Promise<string[]> {
  const key = await verifyDayKey([parseIssuerMaster(pem).publicKey], deployment, signer.cert)
  const out = await Promise.all(
    Array.from({ length: n }, () => blindCredit(key, deployment, { op: 1, node: 1 })),
  )
  return out.map((o) => base64.encode(o.blinded))
}

describe('parseDeployments', () => {
  it('reads comma-separated deployment ids', () => {
    const other = base64.encode(new Uint8Array(32).fill(2))
    expect(parseDeployments(` ${DEP}, ${other} ,`)).toEqual(new Set([DEP, other]))
  })

  it('refuses an id that is not standard base64 of 32 bytes, and an empty list', () => {
    expect(() => parseDeployments(base64.encode(new Uint8Array(31)))).toThrow(/32 bytes/)
    expect(() => parseDeployments(DEP.replace(/=$/, ''))).toThrow(/32 bytes/)
    expect(() => parseDeployments(' , ')).toThrow(/names no deployment/)
  })
})

describe('validating a request', () => {
  const ok = { deployment: DEP, epoch: 1, blinded: ['AA=='] }
  const headers = new Headers(gate)

  it('reads the gate from the headers', () => {
    expect(validateIssueInput(ok, headers)).toEqual({
      ...ok,
      credentialId: 'cred',
      turnstileToken: 'tok',
    })
  })

  it('takes each bound at its limit and refuses one past it', () => {
    const at = (body: object, h: Record<string, string> = {}) =>
      validateIssueInput({ ...ok, ...body }, new Headers({ ...gate, ...h }))
    expect(at({ blinded: ['A'.repeat(700)] }).blinded[0]).toHaveLength(700)
    expect(() => at({ blinded: ['A'.repeat(701)] })).toThrow()
    expect(at({ blinded: Array<string>(MAX_ISSUE_BATCH).fill('AA==') }).blinded).toHaveLength(
      MAX_ISSUE_BATCH,
    )
    expect(() => at({ blinded: Array<string>(MAX_ISSUE_BATCH + 1).fill('AA==') })).toThrow()
    expect(at({}, { [TURNSTILE_HEADER]: 't'.repeat(4096) }).turnstileToken).toHaveLength(4096)
    expect(() => at({}, { [TURNSTILE_HEADER]: 't'.repeat(4097) })).toThrow()
  })

  it('refuses a malformed issue request', () => {
    for (const [bad, h] of [
      [null, headers],
      [[], headers],
      [{ ...ok, epoch: -1 }, headers],
      [{ ...ok, epoch: 1.5 }, headers],
      [{ ...ok, blinded: 'AA==' }, headers],
      [{ ...ok, blinded: Array<string>(21).fill('AA==') }, headers],
      [{ ...ok, blinded: ['A'.repeat(701)] }, headers],
      [ok, new Headers({ [TURNSTILE_HEADER]: 'tok' })],
      [ok, new Headers({ [CREDENTIAL_HEADER]: 'cred' })],
      [ok, new Headers({ ...gate, [CREDENTIAL_HEADER]: 'c'.repeat(513) })],
    ] as [unknown, Headers][]) {
      expect(() => validateIssueInput(bad, h)).toThrow()
    }
  })

  it('refuses a malformed day-key request', () => {
    expect(validateDayKeyInput({ deployment: DEP, epoch: 3 })).toEqual({
      deployment: DEP,
      epoch: 3,
    })
    for (const bad of [
      { deployment: DEP },
      { deployment: 'A'.repeat(65), epoch: 3 },
      { deployment: 7, epoch: 3 },
      { deployment: DEP, epoch: '3' },
    ]) {
      expect(() => validateDayKeyInput(bad)).toThrow()
    }
  })
})

describe('the issue wire', () => {
  it('serves the day key and the signatures', async () => {
    const i = issuer()
    const key = await serveDayKey(
      post('/v1/zs/credits/key', { deployment: base64.encode(deployment), epoch: EPOCH }),
      () => i,
    )
    expect(key.status).toBe(200)
    expect(await key.json()).toEqual(signer.cert)

    const turnstile = vi.fn(async () => true)
    const r = await serveIssue(
      post(
        '/v1/zs/credits',
        { deployment: base64.encode(deployment), epoch: EPOCH, blinded: await blindedB64(2) },
        gate,
      ),
      IP,
      () => i,
      turnstile,
    )
    expect(r.status).toBe(200)
    expect(((await r.json()) as { signatures: string[] }).signatures).toHaveLength(2)
    expect(turnstile).toHaveBeenCalledWith('secret', 'tok', IP)
  })

  it('answers each refusal with the status and code the SPEC gives it', async () => {
    const i = issuer(1)
    const d = base64.encode(deployment)
    const call = (body: unknown, turnstile = async () => true) =>
      serveIssue(post('/v1/zs/credits', body, gate), IP, () => i, turnstile)
    const code = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code

    let r = await call({ deployment: d, epoch: EPOCH + 3, blinded: ['AA=='] })
    expect([r.status, await code(r)]).toEqual([400, CODE_EPOCH_NOT_ISSUABLE])
    r = await call({ deployment: DEP, epoch: EPOCH, blinded: ['AA=='] })
    expect([r.status, await code(r)]).toEqual([400, 'deployment_not_served'])
    r = await call({ deployment: d, epoch: EPOCH, blinded: await blindedB64(1) }, async () => false)
    expect([r.status, await code(r)]).toEqual([403, 'turnstile_failed'])
    r = await call({ deployment: d, epoch: EPOCH, blinded: ['AA=='] })
    expect([r.status, await code(r)]).toEqual([400, 'bad_request'])
    expect((await call({ deployment: d, epoch: EPOCH, blinded: await blindedB64(1) })).status).toBe(
      200,
    )
    r = await call({ deployment: d, epoch: EPOCH, blinded: await blindedB64(1) })
    expect([r.status, await code(r)]).toEqual([429, CODE_CREDITS_EXHAUSTED])
    expect(r.headers.get('Retry-After')).toBe(String((epochStartMs(EPOCH + 1) - NOON) / 1000))
  })

  it('rounds Retry-After up to the whole second, never early', async () => {
    const i = issuer(0, epochStartMs(EPOCH + 1) - 1500)
    const r = await serveIssue(
      post(
        '/v1/zs/credits',
        { deployment: base64.encode(deployment), epoch: EPOCH, blinded: await blindedB64(1) },
        gate,
      ),
      IP,
      () => i,
      async () => true,
    )
    expect(r.status).toBe(429)
    expect(r.headers.get('Retry-After')).toBe('2')
  })

  it('refuses a body that is not JSON, or too large', async () => {
    const i = issuer()
    expect((await serveIssue(post('/v1/zs/credits', '{', gate), IP, () => i)).status).toBe(400)
    // The request as a handler sees it: a declared length, or none for a chunked body.
    const req = (text: string, declared?: number) =>
      ({
        headers: new Headers({
          ...gate,
          ...(declared === undefined ? {} : { 'content-length': String(declared) }),
        }),
        text: async () => text,
      }) as unknown as Request
    const message = async (r: Response) =>
      ((await r.json()) as { error: { message: string } }).error.message
    const small = JSON.stringify({ deployment: DEP, epoch: EPOCH, blinded: ['AA=='] })
    const padded = (n: number) => small.slice(0, -1) + `,"pad":"${'x'.repeat(n)}"}`
    const fill = (n: number) => padded(n - padded(0).length)
    for (const [r, tooLarge] of [
      [req(small, 32 * 1024), false],
      [req(small, 32 * 1024 + 1), true],
      [req(fill(32 * 1024)), false],
      [req(fill(32 * 1024 + 1)), true],
    ] as [Request, boolean][]) {
      expect(
        await message(
          await serveIssue(
            r,
            IP,
            () => i,
            async () => true,
          ),
        ),
      ).toMatch(tooLarge ? /too large/ : /^(?!.*too large)/)
    }
  })

  it('answers 503 with no issuer configured, and 500 without detail on a failure', async () => {
    const off = await serveDayKey(
      post('/v1/zs/credits/key', { deployment: DEP, epoch: EPOCH }),
      () => null,
    )
    expect(off.status).toBe(503)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = await serveDayKey(
      post('/v1/zs/credits/key', { deployment: DEP, epoch: EPOCH }),
      () => {
        throw new Error('kv down')
      },
    )
    expect(broken.status).toBe(500)
    expect(JSON.stringify(await broken.json())).not.toContain('kv down')
    err.mockRestore()
  })

  it('refuses a Turnstile token solved under another action', async () => {
    const i = issuer()
    const body = async () => ({
      deployment: base64.encode(deployment),
      epoch: EPOCH,
      blinded: await blindedB64(1),
    })
    const siteverify = (action: string) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ success: true, action })),
      )
    try {
      siteverify('sponsor')
      expect(
        (await serveIssue(post('/v1/zs/credits', await body(), gate), IP, () => i)).status,
      ).toBe(403)
      siteverify(TURNSTILE_ACTION)
      expect(
        (await serveIssue(post('/v1/zs/credits', await body(), gate), IP, () => i)).status,
      ).toBe(200)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('resolveIssuer', () => {
  const env = () => ({
    FREE_CREDIT_ISSUER_KEY: pem,
    FREE_CREDIT_DEPLOYMENTS: DEP,
    TURNSTILE_SECRET: 'ts',
    SPONSOR_KV_REST_URL: 'https://kv.example',
    SPONSOR_KV_REST_TOKEN: 't',
    SPONSOR_HASH_SECRET: 'h'.repeat(32),
  })

  it('is off until every var is set', () => {
    for (const k of Object.keys(env())) {
      if (k === 'SPONSOR_HASH_SECRET') continue
      expect(resolveIssuer({ ...env(), [k]: undefined })).toBeNull()
    }
  })

  it('refuses a short hash secret and a bad cap', () => {
    expect(() => resolveIssuer({ ...env(), SPONSOR_HASH_SECRET: 'short' })).toThrow(
      /SPONSOR_HASH_SECRET/,
    )
    expect(() => resolveIssuer({ ...env(), FREE_CREDIT_DAILY_TOTAL: '0' })).toThrow(
      /positive integer/,
    )
  })

  it('reads each cap from its own var, with the defaults', () => {
    expect(resolveIssuer(env())!.deps.caps).toEqual({
      perCredential: 20,
      perIp: 100,
      total: 10_000,
    })
    const caps = resolveIssuer({
      ...env(),
      FREE_CREDIT_PER_CREDENTIAL_DAILY: '3',
      FREE_CREDIT_PER_IP_DAILY: '5',
      FREE_CREDIT_DAILY_TOTAL: '7',
    })!.deps.caps
    expect(caps).toEqual({ perCredential: 3, perIp: 5, total: 7 })
  })

  it('accepts a one-line PEM and keeps one issuer per configuration', () => {
    const a = resolveIssuer({ ...env(), FREE_CREDIT_ISSUER_KEY: pem.replace(/\n/g, '\\n') })
    expect(a).not.toBeNull()
    const b = resolveIssuer(env())
    expect(resolveIssuer(env())).toBe(b)
    expect(resolveIssuer({ ...env(), FREE_CREDIT_PER_IP_DAILY: '9' })).not.toBe(b)
  })
})
