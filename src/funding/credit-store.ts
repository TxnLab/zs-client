/**
 * Shared state for ZeroSignal's free-credit issuer (`credit-server.ts`), in the
 * sponsor faucet's KV: the per-epoch credit counters behind its caps, and the
 * day keys it signs with.
 *
 * Every day key must outlive cold starts and be the same on every instance: a
 * node that sees two day keys from one issuer for one deployment and day bars
 * that issuer for the day, since two keys are how an issuer would tell its
 * payers apart. So the first instance to make one claims the slot with
 * `SET … NX` and every other instance adopts it. The slot names the issuer, so
 * a new master key makes new day keys rather than finding the old one's.
 *
 * That holds within one KV only: anything else holding the production master
 * key (a preview deploy, a local run) would make a second day key for the same
 * day. And the KV must not evict, or a slot dropped under an instance still
 * caching its key lets another instance make a second one.
 *
 * The counters key the credential id and IP through {@link makeHasher}, with
 * the epoch folded into the hashed input, so a KV dump holds neither and can't
 * link one visitor across days. Server-only.
 */
import { KvRest, type UpstashConfig } from './kv-rest'
import { makeHasher, type IdentifierHasher } from './sponsor-store'

const KEY_PREFIX = 'zs:credit:'

/** Which cap a counter feeds: one credential's, one IP's, or the issuer's whole day. */
export type CreditCounter = 'cred' | 'ip' | 'all'

export function creditKeys(h: IdentifierHasher) {
  return {
    counter: (kind: CreditCounter, id: string, epoch: number) =>
      kind === 'all'
        ? `${KEY_PREFIX}all:${epoch}`
        : `${KEY_PREFIX}${kind}:${epoch}:${h(`${epoch}:${kind}:${id}`)}`,
    // The slot names only public values, so it stays readable.
    dayKey: (slot: string) => `${KEY_PREFIX}daykey:${slot}`,
  }
}

/**
 * Callers pass the credential id and IP in the clear; implementations key them
 * through {@link creditKeys} and persist neither.
 */
export interface CreditStore {
  /** Adds n to a counter for epoch and returns its new total. */
  add(
    kind: CreditCounter,
    id: string,
    epoch: number,
    n: number,
    ttlSeconds: number,
  ): Promise<number>
  /** Takes n back off a counter. */
  subtract(kind: CreditCounter, id: string, epoch: number, n: number): Promise<void>
  /**
   * Stores a sealed day key in slot unless one is already there; true when
   * this one was. The slot names the issuer, deployment and epoch.
   */
  putDayKey(slot: string, sealed: string, ttlSeconds: number): Promise<boolean>
  getDayKey(slot: string): Promise<string | null>
}

class UpstashCreditStore implements CreditStore {
  private readonly kv: KvRest
  private readonly keys: ReturnType<typeof creditKeys>

  constructor(cfg: UpstashConfig, hash: IdentifierHasher) {
    this.kv = new KvRest(cfg)
    this.keys = creditKeys(hash)
  }

  async add(
    kind: CreditCounter,
    id: string,
    epoch: number,
    n: number,
    ttlSeconds: number,
  ): Promise<number> {
    const key = this.keys.counter(kind, id, epoch)
    const [total] = await this.kv.pipeline([
      ['INCRBY', key, n],
      ['EXPIRE', key, ttlSeconds],
    ])
    return Number(total)
  }
  async subtract(kind: CreditCounter, id: string, epoch: number, n: number): Promise<void> {
    await this.kv.command(['DECRBY', this.keys.counter(kind, id, epoch), n])
  }
  async putDayKey(slot: string, sealed: string, ttlSeconds: number): Promise<boolean> {
    const r = await this.kv.command(['SET', this.keys.dayKey(slot), sealed, 'NX', 'EX', ttlSeconds])
    return r === 'OK'
  }
  async getDayKey(slot: string): Promise<string | null> {
    const v = await this.kv.command(['GET', this.keys.dayKey(slot)])
    return typeof v === 'string' ? v : null
  }
}

/** The KV store over cfg, keying identifiers under the sponsor faucet's pepper. */
export function upstashCreditStore(cfg: UpstashConfig, hashSecret: string): CreditStore {
  return new UpstashCreditStore(cfg, makeHasher(hashSecret))
}

/**
 * Process-local {@link CreditStore} for tests. It derives keys as the real one
 * does, so a test can see that no raw identifier is kept; TTLs are ignored.
 */
export class InMemoryCreditStore implements CreditStore {
  readonly counters = new Map<string, number>()
  readonly dayKeys = new Map<string, string>()
  private readonly keys: ReturnType<typeof creditKeys>

  constructor(secret = 'in-memory-credit-store-test-pepper') {
    this.keys = creditKeys(makeHasher(secret))
  }

  async add(
    kind: CreditCounter,
    id: string,
    epoch: number,
    n: number,
    _ttlSeconds: number,
  ): Promise<number> {
    const key = this.keys.counter(kind, id, epoch)
    const total = (this.counters.get(key) ?? 0) + n
    this.counters.set(key, total)
    return total
  }
  async subtract(kind: CreditCounter, id: string, epoch: number, n: number): Promise<void> {
    const key = this.keys.counter(kind, id, epoch)
    this.counters.set(key, (this.counters.get(key) ?? 0) - n)
  }
  async putDayKey(slot: string, sealed: string, _ttlSeconds: number): Promise<boolean> {
    const key = this.keys.dayKey(slot)
    if (this.dayKeys.has(key)) return false
    this.dayKeys.set(key, sealed)
    return true
  }
  async getDayKey(slot: string): Promise<string | null> {
    return this.dayKeys.get(this.keys.dayKey(slot)) ?? null
  }
}
