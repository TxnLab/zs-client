/**
 * Upstash Redis over its REST API, with plain `fetch` and no SDK, shared by the
 * sponsor faucet's store and the free-credit issuer's. Server-only: it carries
 * the read-write token.
 */

export interface UpstashConfig {
  url: string
  token: string
}

export class KvRest {
  constructor(private readonly cfg: UpstashConfig) {}

  async command(args: (string | number)[]): Promise<unknown> {
    const res = await fetch(this.cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
    })
    if (!res.ok) {
      throw new Error(`Upstash command failed: ${res.status} ${res.statusText}`)
    }
    const json = (await res.json()) as { result?: unknown; error?: string }
    if (json.error) throw new Error(`Upstash error: ${json.error}`)
    return json.result ?? null
  }

  /**
   * Run several commands in a single REST round-trip, returning each one's
   * result. Not a MULTI/EXEC transaction, but the whole batch executes
   * server-side in one request — so a counter and its EXPIRE can't be split
   * across a process death (closes the "key left without a TTL" window a
   * two-call INCR-then-EXPIRE would have).
   */
  async pipeline(commands: (string | number)[][]): Promise<unknown[]> {
    const res = await fetch(`${this.cfg.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(commands),
    })
    if (!res.ok) {
      throw new Error(`Upstash pipeline failed: ${res.status} ${res.statusText}`)
    }
    const results = (await res.json()) as Array<{ result?: unknown; error?: string }>
    if (!Array.isArray(results)) throw new Error('Upstash pipeline: not an array')
    const failed = results.find((r) => r?.error)?.error
    if (failed) throw new Error(`Upstash pipeline error: ${failed}`)
    return results.map((r) => r?.result ?? null)
  }
}
