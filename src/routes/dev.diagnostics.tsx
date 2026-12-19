import { createFileRoute, redirect } from '@tanstack/react-router'

// "Help us debug" lived here before it moved to /debug. Support replies and
// bookmarks still point at this path.
export const Route = createFileRoute('/dev/diagnostics')({
  beforeLoad: () => {
    throw redirect({ to: '/debug', search: true, replace: true })
  },
})
