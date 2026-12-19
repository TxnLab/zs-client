/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { clickLeavesDocument } from '@/test/click-leaves-document'

// Build a thin SessionContext stub so the login page can read a fixed auth
// state without spinning up the real provider (which expects WebAuthn /
// SharedWorker plumbing). Each test reassigns `sessionStub` before render.
let sessionStub: {
  ready: boolean
  publicKey: Uint8Array | null
  hasWarmRecord: boolean
  // Device-probe result driving the adaptive sign-in card. false →
  // first-time (create-primary), true → returning (sign-in-primary).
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
import {
  BROWSER_HANDOFF_LEAD,
  PasskeyCeremonyError,
  PrfUnsupportedError,
  authenticatorServiceUnavailableSentence,
} from '../auth/webauthn'
import { withoutChip } from '../test/menu-chip'

const LoginComponent = (LoginRoute.options as { component: FunctionComponent }).component

beforeEach(() => {
  sessionStub = {
    ready: false,
    publicKey: null,
    hasWarmRecord: false,
    hasDeviceAccount: false,
    vaultError: null,
    warmStart: async () => undefined,
    coldStart: async () => undefined,
    registerPasskey: async () => undefined,
  }
})

// Render-per-test isolation: without this each mountAt() leaves its tree in
// document.body, so DOM queries (getByRole) across multiple rendering tests
// trip over duplicates.
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function mountAt(path: string) {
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
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  await router.load()
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(<RouterProvider router={router} />)
  })
  return { router, utils }
}

describe('/login route', () => {
  it('leaves the SPA from the wordmark: `/` belongs to the marketing site', async () => {
    sessionStub.ready = true
    sessionStub.publicKey = null
    const { utils } = await mountAt('/login')
    const home = utils.getByRole('link', { name: 'ZeroSignal home' })
    expect(home.getAttribute('href')).toBe('/')
    expect(clickLeavesDocument(home)).toBe(true)
  })

  it('renders the first-time (create-primary) sign-in surface by default', async () => {
    sessionStub.ready = true
    sessionStub.publicKey = null
    sessionStub.hasDeviceAccount = false
    const { router, utils } = await mountAt('/login')
    expect(router.state.location.pathname).toBe('/login')
    // First-time surface: both affordances present (create cyan, sign-in
    // outline), the create hint, and the "already have one" separator label.
    expect(utils.getByText('already have one')).toBeTruthy()
    expect(utils.getByRole('button', { name: /Sign in with passkey/ })).toBeTruthy()
    expect(utils.getByRole('button', { name: /Create new account/ })).toBeTruthy()
    expect(utils.getByText(/No email, no password\./)).toBeTruthy()
  })

  it('renders the returning (sign-in-primary) surface when a device account is detected', async () => {
    sessionStub.ready = true
    sessionStub.publicKey = null
    sessionStub.hasDeviceAccount = true
    const { utils } = await mountAt('/login')
    // Returning surface: the sign-in hint + the "or" separator; both
    // affordances still present.
    expect(utils.getByText('or')).toBeTruthy()
    expect(utils.getByText(/Use your passkey to unlock an account on this device\./)).toBeTruthy()
    expect(utils.getByRole('button', { name: /Sign in with passkey/ })).toBeTruthy()
    expect(utils.getByRole('button', { name: /Create new account/ })).toBeTruthy()
  })

  it('redirects authenticated visitors to /chat', async () => {
    sessionStub.ready = true
    sessionStub.publicKey = new Uint8Array(32).fill(1)
    const { router } = await mountAt('/login')
    // The auth-state redirect runs in a useEffect after mount; flush it. This
    // is also the "already signed in" case — the card never renders.
    await act(async () => {
      await Promise.resolve()
    })
    expect(router.state.location.pathname).toBe('/chat')
  })

  it('does not redirect while the SessionProvider is still resolving', async () => {
    sessionStub.ready = false
    sessionStub.publicKey = null
    const { router } = await mountAt('/login')
    await act(async () => {
      await Promise.resolve()
    })
    expect(router.state.location.pathname).toBe('/login')
  })

  it('rejects a non-PRF passkey manager via the coldStart assertion gate', async () => {
    sessionStub.ready = true
    sessionStub.publicKey = null
    // The authoritative PRF gate is coldStart()'s assertion, not create-time:
    // registerPasskey() RESOLVES (create-time `enabled` is unreliable — see
    // ../auth/webauthn), then coldStart()'s assertion proves capability. A
    // genuinely non-PRF manager surfaces as coldStart REJECTING with
    // PrfUnsupportedError (authenticate() throws it when the assertion returns
    // no PRF output).
    sessionStub.registerPasskey = async () => ({ credentialId: 'ab12', prfEnabled: false })
    const coldStart = vi.fn(async () => {
      throw new PrfUnsupportedError()
    })
    sessionStub.coldStart = coldStart

    const { router, utils } = await mountAt('/login')
    fireEvent.click(utils.getByRole('button', { name: /Create new account/ }))

    // The guard surfaces a tailored label (not the generic "try again" steer,
    // which is wrong here — the same manager will keep failing) plus a sentence
    // naming PRF-capable managers. The verdict is the label; the remedy is the
    // sentence; the raw line below is the machine detail.
    expect(await utils.findByText('This passkey manager isn’t supported')).toBeTruthy()
    expect(utils.getByText(/ZeroSignal needs the PRF extension/)).toBeTruthy()
    expect(utils.getByText('PrfUnsupportedError: [assert] prf.results.first absent')).toBeTruthy()
    // Terminal, so no Copy link: the remedy is a different manager, not this
    // page opened somewhere else.
    expect(utils.queryByRole('button', { name: 'Copy link' })).toBeNull()
    // The gate now lives in coldStart's assertion: it IS reached (scoped to the
    // just-minted credential), throws, and we never leave the login route.
    expect(coldStart).toHaveBeenCalledWith({ allowCredentialId: 'ab12', signUp: true })
    expect(router.state.location.pathname).toBe('/login')
  })

  // The Android in-app-browser lockout: WebView cannot bind to the platform
  // authenticator service, so the ceremony rejects with NotSupportedError before
  // any picker is drawn. "Try again" is the wrong steer — nothing in that
  // browser can succeed — so the card names the cause and points at the real
  // browser app, while keeping the raw line that made the failure diagnosable
  // from a phone screenshot. Only this branch is testable: jsdom has no
  // authenticator service to fail to bind to.
  function serviceUnavailable(ceremony: 'create' | 'assert') {
    return new PasskeyCeremonyError(
      ceremony,
      new DOMException('Error connecting to Web Authentication service.', 'NotSupportedError'),
    )
  }

  it('names the unreachable-authenticator failure on sign-in instead of steering to retry', async () => {
    sessionStub.ready = true
    sessionStub.publicKey = null
    sessionStub.coldStart = vi.fn(async () => {
      throw serviceUnavailable('assert')
    })

    const { router, utils } = await mountAt('/login')
    fireEvent.click(utils.getByRole('button', { name: /Sign in with passkey/ }))

    expect(await utils.findByText('This browser can’t reach your passkeys')).toBeTruthy()
    expect(utils.getByText(withoutChip(authenticatorServiceUnavailableSentence()))).toBeTruthy()
    expect(
      utils.getByText(
        'NotSupportedError: [assert] Error connecting to Web Authentication service.',
      ),
    ).toBeTruthy()
    expect(utils.queryByText(/try again/i)).toBeNull()
    expect(utils.getByRole('button', { name: 'Copy link' })).toBeTruthy()
    expect(router.state.location.pathname).toBe('/login')
  })

  it('names it on account creation too, where create() never reaches the PRF gate', async () => {
    sessionStub.ready = true
    sessionStub.publicKey = null
    const registerPasskey = vi.fn(async () => {
      throw serviceUnavailable('create')
    })
    sessionStub.registerPasskey = registerPasskey
    const coldStart = vi.fn(async () => undefined)
    sessionStub.coldStart = coldStart

    const { router, utils } = await mountAt('/login')
    fireEvent.click(utils.getByRole('button', { name: /Create new account/ }))

    expect(await utils.findByText('This browser can’t reach your passkeys')).toBeTruthy()
    expect(utils.getByText(withoutChip(authenticatorServiceUnavailableSentence()))).toBeTruthy()
    expect(
      utils.getByText(
        'NotSupportedError: [create] Error connecting to Web Authentication service.',
      ),
    ).toBeTruthy()
    expect(utils.queryByText(/try again/i)).toBeNull()
    expect(utils.queryByText('This passkey manager isn’t supported')).toBeNull()
    // create() never produced a credential, so the scoped assertion never runs.
    expect(coldStart).not.toHaveBeenCalled()
    expect(router.state.location.pathname).toBe('/login')
  })

  // The iOS half: an entitlement-less WKWebView rejects create()/get() with the
  // same NotAllowedError a cancel produces, so the card KEEPS "try again"
  // (right if it was a cancel) and adds a conditional hint, gated to mobile
  // WebKit where the menu it names exists. jsdom cannot be that WebView; only
  // the branch is pinned here.
  function cancelLike(ceremony: 'create' | 'assert') {
    return new PasskeyCeremonyError(
      ceremony,
      new DOMException(
        'The request is not allowed by the user agent or the platform in the current context, ' +
          'possibly because the user denied permission.',
        'NotAllowedError',
      ),
    )
  }

  it('adds the conditional handoff hint under the unchanged label in an iOS WebView', async () => {
    // The captured X WebView agent: no `Safari/`, which is what tells it apart
    // from the Safari case below. See is-likely-standalone-browser.
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/23G90 Twitter for iPhone/12.25',
      maxTouchPoints: 5,
    })
    sessionStub.ready = true
    sessionStub.publicKey = null
    sessionStub.coldStart = vi.fn(async () => {
      throw cancelLike('assert')
    })

    const { utils } = await mountAt('/login')
    fireEvent.click(utils.getByRole('button', { name: /Sign in with passkey/ }))

    expect(await utils.findByText('Sign-in failed. Try again.')).toBeTruthy()
    // The question leads in full ink so a genuine canceller can stop after four
    // words; the rest of the sentence carries the remedy for everyone else.
    expect(utils.getByText(BROWSER_HANDOFF_LEAD)).toBeTruthy()
    expect(utils.getByText(/Tap its menu and choose Open in browser\./)).toBeTruthy()
    expect(utils.getByText(/^NotAllowedError: \[assert\] The request is not allowed/)).toBeTruthy()
    expect(utils.getByRole('button', { name: 'Copy link' })).toBeTruthy()
  })

  it('shows neither the hint nor Copy link for the same rejection in real iOS Safari', async () => {
    // The false positive the structural-token suppressor removes: identical
    // error, identical platform, but the ⋮ → Open in browser the sentence names
    // does not exist here, so the card says only "try again" — which is the
    // right advice for the cancel this overwhelmingly is.
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      maxTouchPoints: 5,
    })
    sessionStub.ready = true
    sessionStub.publicKey = null
    sessionStub.coldStart = vi.fn(async () => {
      throw cancelLike('assert')
    })

    const { utils } = await mountAt('/login')
    fireEvent.click(utils.getByRole('button', { name: /Sign in with passkey/ }))

    expect(await utils.findByText('Sign-in failed. Try again.')).toBeTruthy()
    expect(utils.queryByText(BROWSER_HANDOFF_LEAD)).toBeNull()
    expect(utils.queryByRole('button', { name: 'Copy link' })).toBeNull()
    // The raw line never yields: it is what made the original report
    // diagnosable from a phone screenshot.
    expect(utils.getByText(/^NotAllowedError: \[assert\] The request is not allowed/)).toBeTruthy()
  })

  it('shows neither the hint nor Copy link for the same rejection on desktop', async () => {
    // jsdom's own user agent is not a touch WebKit, so no stub is needed.
    sessionStub.ready = true
    sessionStub.publicKey = null
    sessionStub.coldStart = vi.fn(async () => {
      throw cancelLike('assert')
    })

    const { utils } = await mountAt('/login')
    fireEvent.click(utils.getByRole('button', { name: /Sign in with passkey/ }))

    expect(await utils.findByText('Sign-in failed. Try again.')).toBeTruthy()
    expect(utils.queryByText(BROWSER_HANDOFF_LEAD)).toBeNull()
    expect(utils.queryByRole('button', { name: 'Copy link' })).toBeNull()
  })

  // The helper under the primary pill is pre-action guidance, so it yields to a
  // tile in the same slot. Removed, not dimmed: dimming keeps a dead line in
  // the reading order, and the card's section gap already supplies the rhythm,
  // so nothing below shifts either way.
  it('removes the helper line when the tile lands under the primary pill', async () => {
    sessionStub.ready = true
    sessionStub.publicKey = null
    sessionStub.registerPasskey = vi.fn(async () => {
      throw cancelLike('create')
    })

    const { utils } = await mountAt('/login')
    expect(utils.getByText(/No email, no password\./)).toBeTruthy()
    fireEvent.click(utils.getByRole('button', { name: /Create new account/ }))

    expect(await utils.findByText('Couldn’t create account. Try again.')).toBeTruthy()
    expect(utils.queryByText(/No email, no password\./)).toBeNull()
  })

  it('leaves the helper line alone when the tile lands under the outline pill', async () => {
    // A fresh device leads with Create, so a sign-in failure sits in the
    // outline slot — where the helper still describes the action above it.
    sessionStub.ready = true
    sessionStub.publicKey = null
    sessionStub.coldStart = vi.fn(async () => {
      throw cancelLike('assert')
    })

    const { utils } = await mountAt('/login')
    fireEvent.click(utils.getByRole('button', { name: /Sign in with passkey/ }))

    expect(await utils.findByText('Sign-in failed. Try again.')).toBeTruthy()
    expect(utils.getByText(/No email, no password\./)).toBeTruthy()
  })

  it('proceeds to coldStart and navigates when the manager supports PRF', async () => {
    sessionStub.ready = true
    sessionStub.publicKey = null
    const coldStart = vi.fn(async () => undefined)
    sessionStub.coldStart = coldStart
    sessionStub.registerPasskey = async () => ({ credentialId: 'ab12', prfEnabled: true })

    const { router, utils } = await mountAt('/login')
    fireEvent.click(utils.getByRole('button', { name: /Create new account/ }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/chat'))
    // coldStart is scoped to the just-minted credential so the post-register
    // assertion can't resolve to a sibling passkey (see login.tsx onCreate).
    expect(coldStart).toHaveBeenCalledWith({ allowCredentialId: 'ab12', signUp: true })
  })
})
