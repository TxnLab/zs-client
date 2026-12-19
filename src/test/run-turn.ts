import { runZsStream } from '../stream/pipeline.ts'
import type { RunStreamOptions } from '../stream/pipeline.ts'

// Runs one turn to its end. A turn that errors never reached the code after
// the frame loop, so unless the test asked for an error by passing onError,
// the returned promise rejects with it rather than letting the test pass.
export function runTurn(
  opts: Omit<RunStreamOptions, 'onDone' | 'onError'> &
    Partial<Pick<RunStreamOptions, 'onDone' | 'onError'>>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    runZsStream({
      ...opts,
      onDone: () => {
        opts.onDone?.()
        resolve()
      },
      onError: (err) => {
        if (!opts.onError) {
          reject(err instanceof Error ? err : new Error(String(err)))
          return
        }
        opts.onError(err)
        resolve()
      },
    })
  })
}
