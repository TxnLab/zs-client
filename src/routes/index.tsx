import { createFileRoute, redirect } from '@tanstack/react-router'

// `/` belongs to the marketing front project on zerosignal.ai (see
// src/lib/marketing-links.ts), so this route only answers on origins that are
// not behind that proxy — hayai-client.vercel.app, beta, localhost, IPFS —
// and there the app's front door is the chat. /chat's own guard sends a
// visitor with no session to /login, never back here, so this cannot loop.
//
// The <title> is not decoration: SPA mode prerenders the one shell every URL
// is served from by rendering `/`, so this is the title crawlers and link
// previews see on every app route.
export const Route = createFileRoute('/')({
  beforeLoad: () => {
    throw redirect({ to: '/chat', replace: true })
  },
  head: () => ({
    meta: [{ title: 'ZeroSignal — Private AI for you and your tools' }],
  }),
})
