import type { Logger } from '@txnlab/zerosignal'

import { verboseLogsEnabled } from '../lib/verbose-logs'

/**
 * The SDK's diagnostics on the console, its debug lines only with verbose
 * logs on. The SDK puts no prompt or response content in a log line.
 */
export function zsLogger(): Logger {
  const tag = (msg: string) => `[zs/sdk] ${msg}`
  return {
    debug: (msg, attrs) => {
      if (verboseLogsEnabled()) console.debug(tag(msg), attrs ?? '')
    },
    info: (msg, attrs) => console.info(tag(msg), attrs ?? ''),
    warn: (msg, attrs) => console.warn(tag(msg), attrs ?? ''),
    error: (msg, attrs) => console.error(tag(msg), attrs ?? ''),
  }
}
