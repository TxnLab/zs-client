/**
 * A LockManager that keeps the Web Locks rules these functions lean on: one
 * holder per name, waiters served in order, `ifAvailable` answered with null
 * at once, a signal that ends a wait but not a hold.
 */
export function fakeLocks() {
  const held = new Set<string>()
  const queues = new Map<string, Array<() => void>>()
  const requests: Array<{ name: string; options: LockOptions }> = []

  async function request(
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => Promise<unknown>,
  ): Promise<unknown> {
    requests.push({ name, options })
    if (held.has(name)) {
      if (options.ifAvailable) return callback(null)
      await new Promise<void>((resolve, reject) => {
        const queue = queues.get(name) ?? []
        queues.set(name, queue)
        const grant = () => resolve()
        queue.push(grant)
        options.signal?.addEventListener('abort', () => {
          queue.splice(queue.indexOf(grant), 1)
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
    }
    held.add(name)
    try {
      return await callback({ name, mode: 'exclusive' })
    } finally {
      held.delete(name)
      queues.get(name)?.shift()?.()
    }
  }

  return { locks: { request } as unknown as LockManager, held, requests }
}
