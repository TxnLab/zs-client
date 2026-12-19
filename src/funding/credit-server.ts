/**
 * ZeroSignal's free-credit issuer — server-only.
 *
 * On Solana a free turn is served from each node's own daily budget, and a
 * node that trusts an issuer keeps part of that budget for turns carrying one
 * of its credits: blind-signed, spendable once at one node on one UTC day, and
 * unlinkable by the issuer to where it is spent (proto SPEC "Free credits").
 * This is the issuer whose key the cluster presets list. It serves the issue
 * wire every issuer speaks, at `DAY_KEY_PATH` and `ISSUE_PATH` (the
 * `src/routes/v1.zs.credits*.ts` server routes), so the SDK's
 * `httpCreditIssuer` reaches it with no adapter. The day key is public; an
 * issue request carries the gate in the headers the payer's host adds
 * ({@link CREDENTIAL_HEADER}, {@link TURNSTILE_HEADER}).
 *
 * Requests carry no payer key, deliberately: a Solana key is free to mint, so
 * a signature would gate nothing, and it would hand the issuer the link from a
 * credential to a payer that blinding exists to withhold.
 *
 * The decisions live in `credit-grant.ts`; this file maps them onto HTTP. The
 * issuer answers 503 unless every var {@link resolveIssuer} reads is set. The
 * static IPFS build has no server, so its payers run without credits.
 */
import { base64 } from '@scure/base'
import {
  CODE_CREDITS_EXHAUSTED,
  CODE_EPOCH_NOT_ISSUABLE,
  MAX_ISSUE_BATCH,
} from '@txnlab/zs-proto/freecredit'

import {
  executeDayKey,
  executeIssue,
  type CreditCaps,
  type CreditDeclineReason,
  type CreditIssuerDeps,
  type DayKeyInput,
  type IssueInput,
} from './credit-grant'
import { DayKeys, parseIssuerMaster } from './credit-issuer'
import { upstashCreditStore } from './credit-store'
import { MIN_HASH_SECRET_LENGTH, resolveUpstashConfig } from './sponsor-store'
import { verifyTurnstile } from './turnstile'

/** The header an issue request names the caller's passkey credential in. */
export const CREDENTIAL_HEADER = 'X-Zs-Credential-Id'
/** The header an issue request carries its Turnstile token in. */
export const TURNSTILE_HEADER = 'X-Zs-Turnstile-Token'
/**
 * The Turnstile action the widget must be rendered with for an issue request,
 * so a token solved for the sponsor faucet can't be spent here.
 */
export const TURNSTILE_ACTION = 'free-credit'

const DEFAULT_CAPS: CreditCaps = { perCredential: 20, perIp: 100, total: 10_000 }
// Twenty blinded messages of a 4096-bit key are under 14 KiB of JSON.
const MAX_BODY_BYTES = 32 * 1024
// A 4096-bit day key's blinded message is 684 base64 characters.
const MAX_BLINDED_CHARS = 700

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`)
  return n
}

/** Reads FREE_CREDIT_DEPLOYMENTS: comma-separated deployment ids, standard base64 as nodes log them. */
export function parseDeployments(raw: string): Set<string> {
  const out = new Set<string>()
  for (const s of raw
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)) {
    let b: Uint8Array
    try {
      b = base64.decode(s)
    } catch {
      b = new Uint8Array(0)
    }
    if (b.length !== 32)
      throw new Error(`FREE_CREDIT_DEPLOYMENTS: ${s} is not standard base64 of 32 bytes`)
    out.add(base64.encode(b))
  }
  if (out.size === 0) throw new Error('FREE_CREDIT_DEPLOYMENTS names no deployment')
  return out
}

type Env = Record<string, string | undefined>

export interface Issuer {
  deps: CreditIssuerDeps
  turnstileSecret: string
}

let cached: { config: string; issuer: Issuer } | undefined

/**
 * The issuer the environment configures, or null when it configures none. One
 * per instance, so its day keys stay cached across requests.
 */
export function resolveIssuer(env: Env = process.env): Issuer | null {
  // Vercel's env editor keeps a pasted PEM's newlines, but a one-line value
  // with literal \n is the other common spelling.
  const pem = env.FREE_CREDIT_ISSUER_KEY?.replace(/\\n/g, '\n')
  const deployments = env.FREE_CREDIT_DEPLOYMENTS
  const turnstileSecret = env.TURNSTILE_SECRET
  const kv = resolveUpstashConfig(env)
  const hashSecret = env.SPONSOR_HASH_SECRET
  if (!pem || !deployments || !turnstileSecret || !kv) return null
  if (!hashSecret || hashSecret.length < MIN_HASH_SECRET_LENGTH) {
    throw new Error(
      `SPONSOR_HASH_SECRET is required (at least ${MIN_HASH_SECRET_LENGTH} chars) for the free credit issuer`,
    )
  }
  const caps: CreditCaps = {
    perCredential: positiveInt(env, 'FREE_CREDIT_PER_CREDENTIAL_DAILY', DEFAULT_CAPS.perCredential),
    perIp: positiveInt(env, 'FREE_CREDIT_PER_IP_DAILY', DEFAULT_CAPS.perIp),
    total: positiveInt(env, 'FREE_CREDIT_DAILY_TOTAL', DEFAULT_CAPS.total),
  }
  const config = JSON.stringify([pem, deployments, turnstileSecret, kv, hashSecret, caps])
  if (cached?.config === config) return cached.issuer
  const store = upstashCreditStore(kv, hashSecret)
  const issuer: Issuer = {
    turnstileSecret,
    deps: {
      keys: new DayKeys(store, parseIssuerMaster(pem)),
      store,
      caps,
      deployments: parseDeployments(deployments),
      nowMs: () => Date.now(),
    },
  }
  cached = { config, issuer }
  return issuer
}

class BadRequest extends Error {}

function dayKeyInput(o: Record<string, unknown>): DayKeyInput {
  const { deployment, epoch } = o
  if (typeof deployment !== 'string' || deployment.length > 64)
    throw new BadRequest('deployment must be base64')
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0)
    throw new BadRequest('epoch must be a day number')
  return { deployment, epoch }
}

function record(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new BadRequest('the body must be a JSON object')
  return input as Record<string, unknown>
}

export function validateDayKeyInput(input: unknown): DayKeyInput {
  return dayKeyInput(record(input))
}

export function validateIssueInput(input: unknown, headers: Headers): IssueInput {
  const o = record(input)
  const { blinded } = o
  if (
    !Array.isArray(blinded) ||
    blinded.length > MAX_ISSUE_BATCH ||
    !blinded.every((b) => typeof b === 'string' && b.length <= MAX_BLINDED_CHARS)
  ) {
    throw new BadRequest(`blinded must be at most ${MAX_ISSUE_BATCH} base64 strings`)
  }
  const credentialId = headers.get(CREDENTIAL_HEADER) ?? ''
  if (credentialId.length === 0 || credentialId.length > 512) {
    throw new BadRequest(`${CREDENTIAL_HEADER} is required`)
  }
  const turnstileToken = headers.get(TURNSTILE_HEADER) ?? ''
  if (turnstileToken.length === 0 || turnstileToken.length > 4096) {
    throw new BadRequest(`${TURNSTILE_HEADER} is required`)
  }
  return { ...dayKeyInput(o), blinded: blinded as string[], credentialId, turnstileToken }
}

function errorResponse(status: number, code: string, message: string, headers?: HeadersInit) {
  return Response.json({ error: { code, message } }, { status, headers })
}

const DECLINES: Record<Exclude<CreditDeclineReason, 'credits_exhausted'>, [number, string]> = {
  deployment_not_served: [400, 'this issuer does not serve that deployment'],
  epoch_not_issuable: [400, 'not an epoch this issuer signs for now'],
  bad_request: [400, 'the blinded messages are not ones this day key can sign'],
  turnstile_failed: [403, 'the Turnstile check failed'],
}

function decline(reason: Exclude<CreditDeclineReason, 'credits_exhausted'>): Response {
  const [status, message] = DECLINES[reason]
  return errorResponse(
    status,
    reason === 'epoch_not_issuable' ? CODE_EPOCH_NOT_ISSUABLE : reason,
    message,
  )
}

async function readBody(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get('content-length') ?? 0)
  if (declared > MAX_BODY_BYTES) throw new BadRequest('the body is too large')
  const text = await request.text()
  if (text.length > MAX_BODY_BYTES) throw new BadRequest('the body is too large')
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new BadRequest('the body is not JSON')
  }
}

async function serve(issuer: () => Issuer | null, answer: (i: Issuer) => Promise<Response>) {
  try {
    const i = issuer()
    if (!i)
      return errorResponse(503, 'issuer_unavailable', 'this deployment runs no free credit issuer')
    return await answer(i)
  } catch (err) {
    if (err instanceof BadRequest) return errorResponse(400, 'bad_request', err.message)
    // The message only: nothing here carries a credential id or an IP.
    console.error('[free-credit]', (err as Error).message)
    return errorResponse(500, 'internal', 'the issuer failed')
  }
}

/** Answers a POST to DAY_KEY_PATH. */
export function serveDayKey(request: Request, issuer: () => Issuer | null = resolveIssuer) {
  return serve(issuer, async (i) => {
    const r = await executeDayKey(i.deps, validateDayKeyInput(await readBody(request)))
    if (!r.ok) return decline(r.reason as Exclude<CreditDeclineReason, 'credits_exhausted'>)
    return Response.json(r.cert)
  })
}

/** Answers a POST to ISSUE_PATH from a caller at ip. */
export function serveIssue(
  request: Request,
  ip: string,
  issuer: () => Issuer | null = resolveIssuer,
  turnstile: (secret: string, token: string, ip: string) => Promise<boolean> = (s, t, a) =>
    verifyTurnstile(s, t, a, TURNSTILE_ACTION),
) {
  return serve(issuer, async (i) => {
    const input = validateIssueInput(await readBody(request), request.headers)
    const r = await executeIssue(i.deps, input, ip, (token, addr) =>
      turnstile(i.turnstileSecret, token, addr),
    )
    if (r.ok) return Response.json({ signatures: r.signatures })
    if (r.reason === 'credits_exhausted') {
      return errorResponse(429, CODE_CREDITS_EXHAUSTED, 'the credits for this day are spent', {
        'Retry-After': String(Math.ceil(r.retryAfterMs / 1000)),
      })
    }
    return decline(r.reason)
  })
}
