import { createFileRoute } from '@tanstack/react-router'

import { serveDayKey } from '../funding/credit-server'

// The free-credit issue wire's DAY_KEY_PATH (`@txnlab/zs-proto/freecredit`).
export const Route = createFileRoute('/v1/zs/credits/key')({
  server: {
    handlers: {
      POST: ({ request }) => serveDayKey(request),
    },
  },
})
