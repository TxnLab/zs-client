/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'

// Its own file rather than a block in -login.test.tsx: setMatchMediaCoarsePointer
// replaces window.matchMedia for the whole file and never restores it, and
// setup-env clears localStorage but not sessionStorage — a fresh file bounds
// both away from the eight existing sign-in cases.

let sessionStub: {
  ready: boolean
  publicKey: Uint8Array | null
  hasWarmRecord: boolean
  hasDeviceAccount: boolean
  vaultError: null
  warmStart: () => Promise<unknown>
  coldStart: () => Promise<unknown>
  registerPasskey: () => Promise<unknown>
}

vi.mock('../auth/session-provider', () => ({
  useSession: () => sessionStub,
}))

// Import after the mock so `useSession` resolves to the stub.
import type { FunctionComponent } from 'react'
import { Route as LoginRoute } from './login'
import { setMatchMediaCoarsePointer } from '../test/use-mobile.ts'
import { PasskeyCeremonyError, authenticatorServiceUnavailableSentence } from '../auth/webauthn'
import { withoutChip } from '../test/menu-chip.ts'

const LoginComponent = (LoginRoute.options as { component: FunctionComponent }).component

const STASH_KEY = 'hayai:arrival-src'
const NOTICE = /Passkeys don’t work in X’s built-in browser/

// The band is suppressed in a real browser, and jsdom's own agent — neither iOS
// nor Android — reads as one, so every positive case has to say which browser it
// is in. The default is the captured iOS WebView, the context the band exists
// for; the suppression cases stub over it. Agents are device captures where the
// name says WebView and vendor shapes otherwise; the
// token-level coverage is in is-likely-standalone-browser.test.
const IOS_WEBVIEW_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6_2 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/23G90 Twitter for iPhone/12.25'
const IOS_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const ANDROID_WEBVIEW_UA =
  'Mozilla/5.0 (Linux; Android 16; Pixel 6 Build/CP1A.260405.005; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/151.0.7922.199 Mobile Safari/537.36 ' +
  'TwitterAndroid/12.25.0-prod.01 (3122500001-r-01) Pixel+6/16 ' +
  '(Google;Pixel+6;google;oriole;0;;1;2015)'
const ANDROID_CHROME_UA =
  'Mozilla/5.0 (Linux; Android 16; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/151.0.7922.199 Mobile Safari/537.36'

// Note for whoever adds the first test that CLICKS Copy link here: these stubs
// replace navigator wholesale, so navigator.clipboard is gone and the click will
// throw rather than fail an assertion. Spread what you need back in.
function stubUserAgent(userAgent: string): void {
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints: 5 })
}

beforeEach(() => {
  sessionStorage.clear()
  stubUserAgent(IOS_WEBVIEW_UA)
  sessionStub = {
    // Both of /login's early returns sit above the card, so the notice only
    // exists once the session probe has settled to "not signed in".
    ready: true,
    publicKey: null,
    hasWarmRecord: false,
    hasDeviceAccount: false,
    vaultError: null,
    warmStart: async () => undefined,
    coldStart: async () => undefined,
    registerPasskey: async () => undefined,
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  setMatchMediaCoarsePointer(false)
  sessionStorage.clear()
  cleanup()
})

async function mountLogin() {
  const rootRoute = createRootRoute()
  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/login',
    component: LoginComponent,
  })
  const chatRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/chat',
    component: () => <div data-testid="chat-stub">chat</div>,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([loginRoute, chatRoute]),
    history: createMemoryHistory({ initialEntries: ['/login'] }),
  })
  await router.load()
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(<RouterProvider router={router} />)
  })
  return utils
}

describe('/login — source-tagged handoff notice', () => {
  it('renders for a coarse-pointer arrival with a recognised stash', async () => {
    sessionStorage.setItem(STASH_KEY, 'x')
    setMatchMediaCoarsePointer(true)
    const utils = await mountLogin()
    expect(utils.getByText(NOTICE)).toBeTruthy()
  })

  it('sits above the passkey actions', async () => {
    // The whole point of the proactive half: after a failed ceremony is one
    // ceremony too late.
    sessionStorage.setItem(STASH_KEY, 'x')
    setMatchMediaCoarsePointer(true)
    const utils = await mountLogin()
    const notice = utils.getByText(NOTICE)
    const createButton = utils.getByRole('button', { name: /Create new account/ })
    expect(notice.compareDocumentPosition(createButton)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('renders on the returning-device card variant too', async () => {
    // Every other case mounts the first-time variant, so the notice could be
    // tied to it without any test noticing — and a returning user in a WebView
    // is exactly who cannot sign in.
    sessionStorage.setItem(STASH_KEY, 'x')
    sessionStub.hasDeviceAccount = true
    setMatchMediaCoarsePointer(true)
    const utils = await mountLogin()
    expect(utils.getByText(NOTICE)).toBeTruthy()
  })

  it('offers the copy-link affordance the reactive steer ships', async () => {
    // In-app browsers bury their "Open in browser" item; retyping a URL on a
    // phone is a real drop-off. See passkey-tile.tsx.
    sessionStorage.setItem(STASH_KEY, 'x')
    setMatchMediaCoarsePointer(true)
    const utils = await mountLogin()
    expect(utils.getByRole('button', { name: 'Copy link' })).toBeTruthy()
  })

  // Asserting on the copy alone cannot tell "nothing rendered" from "rendered
  // with an empty brand name" — a notice reading "Opened from ?" would still
  // fail the regex while shipping live Dismiss and Copy link controls. Check
  // the controls too.
  function expectNoNotice(utils: Awaited<ReturnType<typeof mountLogin>>) {
    expect(utils.queryByText(NOTICE)).toBeNull()
    expect(utils.queryByRole('button', { name: 'Dismiss' })).toBeNull()
    expect(utils.queryByRole('button', { name: 'Copy link' })).toBeNull()
  }

  it('is absent on a fine-pointer device even with a stash', async () => {
    sessionStorage.setItem(STASH_KEY, 'x')
    setMatchMediaCoarsePointer(false)
    expectNoNotice(await mountLogin())
  })

  it('is absent with no stash', async () => {
    setMatchMediaCoarsePointer(true)
    expectNoNotice(await mountLogin())
  })

  it('is absent for an unrecognised stashed value', async () => {
    sessionStorage.setItem(STASH_KEY, 'bogus')
    setMatchMediaCoarsePointer(true)
    expectNoNotice(await mountLogin())
  })

  it('unmounts on dismiss and clears the stash', async () => {
    sessionStorage.setItem(STASH_KEY, 'x')
    setMatchMediaCoarsePointer(true)
    const utils = await mountLogin()
    fireEvent.click(utils.getByRole('button', { name: 'Dismiss' }))
    expect(utils.queryByText(NOTICE)).toBeNull()
    // Cleared, not merely hidden: a HydrationGate remount re-reads the stash.
    expect(sessionStorage.getItem(STASH_KEY)).toBeNull()
  })

  // The band's trigger is the tag and only the tag — it proves a link we posted
  // was opened in THIS tab, not that the tab is a WebView. The agent can take
  // the band away in a browser where its ⋮ → Open in browser does not exist; it
  // can never put one up. See is-likely-standalone-browser.
  describe('suppressed in a real browser', () => {
    it('is absent in real iOS Safari with a stash and a coarse pointer', async () => {
      sessionStorage.setItem(STASH_KEY, 'x')
      setMatchMediaCoarsePointer(true)
      stubUserAgent(IOS_SAFARI_UA)
      expectNoNotice(await mountLogin())
    })

    it('is absent in Android Chrome', async () => {
      sessionStorage.setItem(STASH_KEY, 'x')
      setMatchMediaCoarsePointer(true)
      stubUserAgent(ANDROID_CHROME_UA)
      expectNoNotice(await mountLogin())
    })

    it('still renders in an Android WebView, where Safari/ is no help', async () => {
      // Android's Chromium WebView carries `Mobile Safari/537.36` exactly as
      // Chrome does; `; wv)` is the only thing separating the two, and getting
      // it wrong costs the band on the platform whose reactive steer is
      // definitive.
      sessionStorage.setItem(STASH_KEY, 'x')
      setMatchMediaCoarsePointer(true)
      stubUserAgent(ANDROID_WEBVIEW_UA)
      const utils = await mountLogin()
      expect(utils.getByText(NOTICE)).toBeTruthy()
    })

    it('leaves a Safari canceller the label and the raw line, and no ⋮ anywhere', async () => {
      // Both halves go quiet together on iOS, which is the point: the card says
      // only "try again", which is the right advice for the cancel this
      // overwhelmingly is. What must NOT go quiet is the raw platform line —
      // it is what made the original report diagnosable from a screenshot.
      sessionStorage.setItem(STASH_KEY, 'x')
      setMatchMediaCoarsePointer(true)
      stubUserAgent(IOS_SAFARI_UA)
      sessionStub.registerPasskey = async () => {
        throw new PasskeyCeremonyError(
          'create',
          new DOMException('The request is not allowed by the user agent.', 'NotAllowedError'),
        )
      }
      const utils = await mountLogin()
      fireEvent.click(utils.getByRole('button', { name: /Create new account/ }))
      await utils.findByText('Couldn’t create account. Try again.')

      expectNoNotice(utils)
      expect(utils.queryByText('Didn’t see a passkey prompt?')).toBeNull()
      expect(utils.queryByText(/Open in browser/)).toBeNull()
      expect(utils.getByText(/^NotAllowedError: \[create\]/)).toBeTruthy()
    })

    it('does not make the tile give up its sentence when the band is suppressed', async () => {
      // The two gates share a predicate, so the coupling has to be pinned from
      // the other side too: Android Chrome suppresses the band, and the tile's
      // own steer — error-classified, untouched by the agent — must then keep
      // the full sentence it would have yielded to a visible band.
      sessionStorage.setItem(STASH_KEY, 'x')
      setMatchMediaCoarsePointer(true)
      stubUserAgent(ANDROID_CHROME_UA)
      sessionStub.registerPasskey = async () => {
        throw new PasskeyCeremonyError(
          'create',
          new DOMException('Error connecting to Web Authentication service.', 'NotSupportedError'),
        )
      }
      const utils = await mountLogin()
      fireEvent.click(utils.getByRole('button', { name: /Create new account/ }))
      await utils.findByText('This browser can’t reach your passkeys')

      expect(utils.queryByText(NOTICE)).toBeNull()
      expect(utils.getByText(withoutChip(authenticatorServiceUnavailableSentence()))).toBeTruthy()
    })
  })

  // The stacked state: the user ignored the band, tapped, and failed. Both
  // surfaces give ground and neither hides, so the ⋮ instruction is stated
  // exactly once (by the band) and Copy link appears exactly once (in the tile,
  // next to the failure the user just hit).
  describe('stacked with a failure tile', () => {
    const COMPACT = /X’s browser can’t use passkeys/
    const IOS_LEAD = 'Didn’t see a passkey prompt?'

    async function failInIosWebView() {
      // Agent from beforeEach: in real Safari both halves are suppressed and
      // there is no stack to test.
      sessionStorage.setItem(STASH_KEY, 'x')
      setMatchMediaCoarsePointer(true)
      sessionStub.registerPasskey = async () => {
        throw new PasskeyCeremonyError(
          'create',
          new DOMException('The request is not allowed by the user agent.', 'NotAllowedError'),
        )
      }
      const utils = await mountLogin()
      fireEvent.click(utils.getByRole('button', { name: /Create new account/ }))
      await utils.findByText('Couldn’t create account. Try again.')
      return utils
    }

    it('compacts the band and gives up its Copy link, leaving the tile’s', async () => {
      const utils = await failInIosWebView()
      expect(utils.getByText(COMPACT)).toBeTruthy()
      expect(utils.queryByText(NOTICE)).toBeNull()
      // Exactly one on screen, and it is the tile's.
      expect(utils.getAllByRole('button', { name: 'Copy link' })).toHaveLength(1)
    })

    it('drops the tile’s lead and sentence while the band is up', async () => {
      const utils = await failInIosWebView()
      expect(utils.queryByText(IOS_LEAD)).toBeNull()
      expect(utils.queryByText(/Tap its menu and choose Open in browser\./)).toBeNull()
      // The label and the raw line never yield.
      expect(utils.getByText('Couldn’t create account. Try again.')).toBeTruthy()
      expect(utils.getByText(/^NotAllowedError: \[create\]/)).toBeTruthy()
    })

    it('restores them when the band is dismissed', async () => {
      const utils = await failInIosWebView()
      fireEvent.click(utils.getByRole('button', { name: 'Dismiss' }))
      expect(utils.queryByText(COMPACT)).toBeNull()
      expect(utils.getByText(IOS_LEAD)).toBeTruthy()
      expect(utils.getByText(/Tap its menu and choose Open in browser\./)).toBeTruthy()
    })
  })
})
