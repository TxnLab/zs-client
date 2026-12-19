/* @vitest-environment jsdom */
// The route file decides, from the literal flag at module load, whether the
// page is imported at all. `-connect.test.tsx` pins `beforeLoad`; this pins
// the component the route renders.
import { act, cleanup, render, type RenderResult } from '@testing-library/react'
import type { FunctionComponent } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('../connect/ui/connect-page', () => ({
  ConnectPage: () => <p>connect page sentinel</p>,
}))

async function mountRoute(flag: string): Promise<RenderResult> {
  vi.stubEnv('VITE_ZS_CONNECT', flag)
  vi.resetModules()
  const { Route } = await import('./connect')
  const Component = (Route.options as { component: FunctionComponent }).component
  let view!: RenderResult
  await act(async () => {
    view = render(<Component />)
  })
  return view
}

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

it('renders the Connect page when VITE_ZS_CONNECT=1', async () => {
  const view = await mountRoute('1')
  expect(await view.findByText('connect page sentinel')).toBeTruthy()
})

it.each([[''], ['true'], ['0']])('renders nothing when the flag is %j', async (flag) => {
  const view = await mountRoute(flag)
  expect(view.container.innerHTML).toBe('')
})
