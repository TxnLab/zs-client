/**
 * Persistent, cross-invocation state for the sponsored free-trial faucet
 * (`sponsor-server.ts`). Serverless functions are stateless, so the anti-sybil
 * guards — per-account idempotency, per-passkey-credential dedup, per-IP
 * velocity, and the hard global daily budget cap — all need a shared store.
 *
 * The backing store is **Upstash Redis over its REST API** (plain `fetch`, no
 * SDK dependency): atomic `SET … NX`, `INCR`, and TTLs are exactly the
 * primitives the guards need, and Upstash is the Vercel-native serverless KV.
 * Everything is keyed behind {@link SponsorStore} so the faucet logic is
 * store-agnostic and unit-testable against {@link InMemorySponsorStore}.
 *
 * Every identifier this store touches — account address, passkey credential id,
 * source IP — is keyed by {@link makeHasher}, so a dump of the KV holds no raw
 * address and no raw IP. See {@link sponsorKeys} for the layout.
 *
 * This module is server-only — it reads un-`VITE_`-prefixed secrets and must
 * never be imported into client code.
 */
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'

import { toHex } from '../lib/encoding'
import { KvRest, type UpstashConfig } from './kv-rest'

const KEY_PREFIX = 'zs:sponsor:'

/** UTC day stamp (YYYY-MM-DD) for the per-day IP and budget windows. */
export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

/** Derives the opaque key material this store persists in place of an identifier. */
export type IdentifierHasher = (value: string) => string

/**
 * Build the key-derivation function from the server-only pepper
 * (`SPONSOR_HASH_SECRET`).
 *
 * HMAC, deliberately — NOT a bare `sha256`. Two of the three inputs are
 * low-entropy and an unkeyed digest of either is reversible from a KV dump
 * alone: IPv4 is a 2^32 keyspace (exhaustively tabulated in minutes) and
 * Algorand addresses are enumerable from the chain. Keying the hash with a
 * secret the dump doesn't contain is what makes those entries actually opaque
 * rather than merely unreadable. (The WebAuthn credential id is high-entropy
 * and would survive a bare hash, but it goes through the same path for
 * uniformity — one derivation, no per-identifier judgement calls.)
 *
 * Do not "simplify" this back to a plain hash.
 */
export function makeHasher(secret: string): IdentifierHasher {
  const key = new TextEncoder().encode(secret)
  return (value) => toHex(hmac(sha256, key, new TextEncoder().encode(value)))
}

/**
 * The full key layout, shared by both {@link SponsorStore} implementations so
 * the in-memory fake exercises the real derivation.
 *
 * The IP key keeps a readable `<day>` segment (TTL sanity when eyeballing the
 * key browser) but ALSO folds the day into the hashed input, so one visitor's
 * IP derives a different pseudonym each day and a dump can't link their
 * activity across the window. `budget:` is a bare counter — no identifier in
 * it, nothing to hash.
 */
export function sponsorKeys(h: IdentifierHasher, day: string = todayUtc()) {
  return {
    acct: (account: string) => `${KEY_PREFIX}acct:${h(account)}`,
    cred: (credentialId: string) => `${KEY_PREFIX}cred:${h(credentialId)}`,
    ip: (ip: string) => `${KEY_PREFIX}ip:${day}:${h(`${day}:${ip}`)}`,
    budget: () => `${KEY_PREFIX}budget:${day}`,
  }
}

/**
 * Callers pass identifiers in the clear; implementations MUST key by a peppered
 * hash ({@link sponsorKeys}) and MUST NOT persist a raw account address,
 * credential id, or IP anywhere — key or value. Hashing lives behind this
 * boundary on purpose: no caller ever holds both a raw and a derived form, so
 * there is no call site that can pass the wrong one.
 */
export interface SponsorStore {
  /**
   * Atomically claim this account for an in-flight grant (`SET … NX`). Returns
   * false if it was already claimed or funded — the idempotency + concurrent
   * double-submit guard. Callers MUST {@link releaseAccount} on any path that
   * doesn't reach {@link markAccountFunded}, so a failed attempt can be retried.
   */
  reserveAccount(account: string, ttlSeconds: number): Promise<boolean>
  /** Undo a reservation (grant denied downstream or funding failed). */
  releaseAccount(account: string): Promise<void>
  /** Promote a reservation to a durable "funded" marker (long TTL). */
  markAccountFunded(account: string, ttlSeconds: number): Promise<void>

  /** One grant per passkey — keyed by the WebAuthn credential id (hex rawId). */
  hasCredential(credentialId: string): Promise<boolean>
  markCredential(credentialId: string, ttlSeconds: number): Promise<void>

  /** Grants already made to this IP within the current UTC-day window. */
  ipGrantCount(ip: string): Promise<number>
  incrIpGrant(ip: string, ttlSeconds: number): Promise<void>

  /** Total µALGO granted in the current UTC-day budget window. */
  dayBudgetSpent(): Promise<bigint>
  addDayBudgetSpent(amountMicroalgos: bigint, ttlSeconds: number): Promise<void>
}

// --- Upstash Redis REST implementation ---------------------------------------

// The HTTPS REST endpoint keys end in REST_URL / REST_API_URL; the read-WRITE
// REST token ends in REST_TOKEN / REST_API_TOKEN. Crucially this EXCLUDES the
// rediss:// connection strings (…_KV_URL / …_REDIS_URL) — which the REST fetch
// client can't use — and the read-only token (…_READ_ONLY_TOKEN). Suffix match,
// so a store-prefixed variant (e.g. UPSTASH_REDIS_REST_KV_REST_API_URL) works.
const isRestUrlKey = (k: string): boolean => k.endsWith('REST_URL') || k.endsWith('REST_API_URL')
const isRestRwTokenKey = (k: string): boolean =>
  k.endsWith('REST_TOKEN') || k.endsWith('REST_API_TOKEN')

function scanEnv(
  env: Record<string, string | undefined>,
  pred: (upperKey: string) => boolean,
): string | undefined {
  for (const [k, v] of Object.entries(env)) {
    if (v && pred(k.toUpperCase())) return v
  }
  return undefined
}

/**
 * Reads the KV REST connection from server-only env, tolerant of the several
 * names Vercel / Upstash integrations inject. Precedence: our canonical
 * override (`SPONSOR_KV_REST_*`), then the Vercel-Upstash integration name
 * (`UPSTASH_REDIS_REST_KV_REST_API_*`), then Upstash-direct / Vercel-KV, then a
 * suffix scan (`*REST_URL` / `*REST_API_URL` + `*REST_TOKEN` / `*REST_API_TOKEN`).
 * Always resolves to the **HTTPS REST endpoint + read-write token**, never a
 * `rediss://` connection string or a read-only token. Returns null when unset so
 * the caller can surface a clean "unavailable" rather than throwing.
 */
export function resolveUpstashConfig(
  env: Record<string, string | undefined> = process.env,
): UpstashConfig | null {
  const url =
    env.SPONSOR_KV_REST_URL ??
    env.UPSTASH_REDIS_REST_KV_REST_API_URL ?? // Vercel-Upstash integration
    env.UPSTASH_REDIS_REST_URL ?? // Upstash direct
    env.KV_REST_API_URL ?? // Vercel KV
    scanEnv(env, isRestUrlKey)
  const token =
    env.SPONSOR_KV_REST_TOKEN ??
    env.UPSTASH_REDIS_REST_KV_REST_API_TOKEN ?? // Vercel-Upstash integration (read-write)
    env.UPSTASH_REDIS_REST_TOKEN ??
    env.KV_REST_API_TOKEN ??
    scanEnv(env, isRestRwTokenKey)
  if (!url || !token) return null
  return { url: url.replace(/\/+$/, ''), token }
}

class UpstashSponsorStore implements SponsorStore {
  private readonly kv: KvRest

  constructor(
    cfg: UpstashConfig,
    private readonly hash: IdentifierHasher,
  ) {
    this.kv = new KvRest(cfg)
  }

  private command(args: (string | number)[]): Promise<unknown> {
    return this.kv.command(args)
  }

  private async pipeline(commands: (string | number)[][]): Promise<void> {
    await this.kv.pipeline(commands)
  }

  /**
   * Rebuilt per call, never cached on the instance: the day-stamped keys would
   * otherwise freeze at whatever UTC day a warm serverless instance booted on.
   */
  private keys() {
    return sponsorKeys(this.hash)
  }

  async reserveAccount(account: string, ttlSeconds: number): Promise<boolean> {
    const result = await this.command([
      'SET',
      this.keys().acct(account),
      '1',
      'NX',
      'EX',
      ttlSeconds,
    ])
    return result === 'OK'
  }
  async releaseAccount(account: string): Promise<void> {
    await this.command(['DEL', this.keys().acct(account)])
  }
  async markAccountFunded(account: string, ttlSeconds: number): Promise<void> {
    await this.command(['SET', this.keys().acct(account), 'funded', 'EX', ttlSeconds])
  }

  async hasCredential(credentialId: string): Promise<boolean> {
    return (await this.command(['EXISTS', this.keys().cred(credentialId)])) === 1
  }
  async markCredential(credentialId: string, ttlSeconds: number): Promise<void> {
    await this.command(['SET', this.keys().cred(credentialId), '1', 'EX', ttlSeconds])
  }

  async ipGrantCount(ip: string): Promise<number> {
    const v = await this.command(['GET', this.keys().ip(ip)])
    return v === null ? 0 : Number(v)
  }
  async incrIpGrant(ip: string, ttlSeconds: number): Promise<void> {
    const key = this.keys().ip(ip)
    await this.pipeline([
      ['INCR', key],
      ['EXPIRE', key, ttlSeconds],
    ])
  }

  async dayBudgetSpent(): Promise<bigint> {
    const v = await this.command(['GET', this.keys().budget()])
    return v === null ? 0n : BigInt(v as string)
  }
  async addDayBudgetSpent(amountMicroalgos: bigint, ttlSeconds: number): Promise<void> {
    const key = this.keys().budget()
    await this.pipeline([
      ['INCRBY', key, amountMicroalgos.toString()],
      ['EXPIRE', key, ttlSeconds],
    ])
  }
}

/** Minimum `SPONSOR_HASH_SECRET` length — `openssl rand -hex 32` gives 64. */
export const MIN_HASH_SECRET_LENGTH = 32

/**
 * Build the production Upstash store, or null when no KV is configured (the
 * faucet is then simply off and the client falls back to self-fund).
 *
 * Throws — rather than returning null — when KV IS configured but the pepper is
 * missing or too short. Configured KV means the operator intends to run the
 * faucet, so that combination is a misconfiguration, not an "off" state, and
 * null would surface the misleading "set a KV REST connection" error from
 * `sponsor-server.ts`. Falling back to an unpeppered hash is not an option: it
 * would silently defeat this module's whole privacy property on exactly the
 * deploy that got it wrong.
 */
export function resolveSponsorStore(): SponsorStore | null {
  const cfg = resolveUpstashConfig()
  if (!cfg) return null
  const secret = process.env.SPONSOR_HASH_SECRET
  if (!secret || secret.length < MIN_HASH_SECRET_LENGTH) {
    throw new Error(
      `SPONSOR_HASH_SECRET is required (at least ${MIN_HASH_SECRET_LENGTH} chars) — the ` +
        'sponsor KV keys every identifier by HMAC so no raw address or IP is persisted. ' +
        'Generate one with: openssl rand -hex 32',
    )
  }
  return new UpstashSponsorStore(cfg, makeHasher(secret))
}

// --- In-memory fake (tests only) ---------------------------------------------

/**
 * Deterministic, process-local {@link SponsorStore} for unit tests. TTLs are
 * accepted and ignored — tests exercise the decision logic, not expiry.
 *
 * Derives its keys through the same {@link sponsorKeys} builder as the real
 * store (under a fixed pepper) rather than keying on the raw values: a fake
 * that skipped derivation would let a "no raw identifier is stored" regression
 * pass every unit test.
 */
export class InMemorySponsorStore implements SponsorStore {
  private accounts = new Map<string, string>()
  private credentials = new Set<string>()
  private ipCounts = new Map<string, number>()
  private budget = new Map<string, bigint>()
  private readonly hash: IdentifierHasher

  constructor(secret = 'in-memory-sponsor-store-test-pepper') {
    this.hash = makeHasher(secret)
  }

  private keys() {
    return sponsorKeys(this.hash)
  }

  async reserveAccount(account: string, _ttlSeconds: number): Promise<boolean> {
    const key = this.keys().acct(account)
    if (this.accounts.has(key)) return false
    this.accounts.set(key, 'reserved')
    return true
  }
  async releaseAccount(account: string): Promise<void> {
    this.accounts.delete(this.keys().acct(account))
  }
  async markAccountFunded(account: string, _ttlSeconds: number): Promise<void> {
    this.accounts.set(this.keys().acct(account), 'funded')
  }
  async hasCredential(credentialId: string): Promise<boolean> {
    return this.credentials.has(this.keys().cred(credentialId))
  }
  async markCredential(credentialId: string, _ttlSeconds: number): Promise<void> {
    this.credentials.add(this.keys().cred(credentialId))
  }
  async ipGrantCount(ip: string): Promise<number> {
    return this.ipCounts.get(this.keys().ip(ip)) ?? 0
  }
  async incrIpGrant(ip: string, _ttlSeconds: number): Promise<void> {
    const key = this.keys().ip(ip)
    this.ipCounts.set(key, (this.ipCounts.get(key) ?? 0) + 1)
  }
  async dayBudgetSpent(): Promise<bigint> {
    return this.budget.get(this.keys().budget()) ?? 0n
  }
  async addDayBudgetSpent(amountMicroalgos: bigint, _ttlSeconds: number): Promise<void> {
    const key = this.keys().budget()
    this.budget.set(key, (this.budget.get(key) ?? 0n) + amountMicroalgos)
  }
}
