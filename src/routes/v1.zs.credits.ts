import { createFileRoute } from '@tanstack/react-router'

import { serveIssue } from '../funding/credit-server'
import { requestIp } from '../funding/turnstile'

// The free-credit issue wire's ISSUE_PATH (`@txnlab/zs-proto/freecredit`).
export const Route = createFileRoute('/v1/zs/credits')({
  server: {
    handlers: {
      POST: ({ request }) => serveIssue(request, requestIp('free-credit', request.headers)),
    },
  },
})
