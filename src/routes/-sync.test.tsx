/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { clickLeavesDocument } from '@/test/click-leaves-document'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'

let sessionStub: {
  ready: boolean
  publicKey: Uint8Array | null
  hasWarmRecord: boolean
  warmStart: ReturnType<typeof vi.fn>
  coldStart: ReturnType<typeof vi.fn>
}

vi.mock('../auth/session-provider', () => ({
  useSession: () => sessionStub,
}))

// Only the verify ceremony is stubbed; the wizard's sign-in failure copy reads
// the real classifier from this module.
vi.mock('../auth/webauthn', async (original) => {
  const actual = await original<typeof import('../auth/webauthn')>()
  return { ...actual, assertUserVerification: vi.fn(async () => undefined) }
})

vi.mock('../persistence/mirror/engine', () => ({
  connectBucket: vi.fn(async () => ({ ok: true })),
  mirrorIsConnected: vi.fn(() => false),
  exportBucketConnection: vi.fn(async () => null),
}))

// The probe is the one thing on this screen that reaches the network. Mocked at
// the module so the route's own wiring — when it runs, what it hands over, what
// it renders from the answer — is what these cases are about.
vi.mock('../persistence/mirror/backends/s3/setup', async (original) => {
  const actual = await original<typeof import('../persistence/mirror/backends/s3/setup')>()
  return { ...actual, testS3Connection: vi.fn(async () => ({ ok: true })) }
})

// jsdom's canvas has no 2d context, so the real qrcode throws on the Done screen.
vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve(undefined) } }))

import { Route as SyncRoute, forgetLinkFromAddress } from './sync'
import {
  connectBucket,
  exportBucketConnection,
  mirrorIsConnected,
} from '../persistence/mirror/engine'
import { testS3Connection } from '../persistence/mirror/backends/s3/setup'
import { encodeConnectionString } from '../persistence/mirror/backends/s3/connection-string'
import { setMirrorStatus } from '../persistence/mirror/status'
import { forgetGeneratedBucketName } from '../sync/use-sync-flow'
import { PasskeyCeremonyError, authenticatorServiceUnavailableSentence } from '../auth/webauthn'
import { withoutChip } from '../test/menu-chip'

import type { S3MirrorConfig } from '../persistence/mirror/backends/s3/client'

const connect = vi.mocked(connectBucket)
const probe = vi.mocked(testS3Connection)
const connected = vi.mocked(mirrorIsConnected)

const CONFIG: S3MirrorConfig = {
  endpoint: 'https://s3.filebase.io',
  region: 'auto',
  bucket: 'mine',
  prefix: '',
  accessKeyId: 'AKIAEXAMPLE',
  secretAccessKey: 'shhhh-do-not-render-me',
  forcePathStyle: true,
}

const STRING = encodeConnectionString(CONFIG, 'filebase')

beforeEach(() => {
  sessionStub = {
    ready: true,
    publicKey: new Uint8Array([1, 2, 3]),
    hasWarmRecord: true,
    warmStart: vi.fn(async () => undefined),
    coldStart: vi.fn(async () => undefined),
  }
  connect.mockReset()
  connect.mockResolvedValue({ ok: true })
  probe.mockReset()
  probe.mockResolvedValue({ ok: true })
  connected.mockReset()
  connected.mockReturnValue(false)
})

afterEach(() => {
  cleanup()
  forgetLinkFromAddress()
  forgetGeneratedBucketName()
  window.history.replaceState(null, '', '/')
})

const SyncComponent = SyncRoute.options.component as React.FunctionComponent

/** `getByTestId` is not generic on the render result, and `.disabled` is the point. */
function connectButton(utils: ReturnType<typeof render>): HTMLButtonElement {
  return utils.getByTestId('sync-connect') as HTMLButtonElement
}

function buildRouter(entries: string[]) {
  const rootRoute = createRootRoute()
  const syncRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/sync',
    component: SyncComponent,
    validateSearch: SyncRoute.options.validateSearch,
  })
  const chatRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/chat',
    component: () => <div data-testid="chat-stub">chat</div>,
  })
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: () => <div data-testid="home-stub">home</div>,
  })
  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute, syncRoute, chatRoute]),
    history: createMemoryHistory({ initialEntries: entries }),
  })
}

/**
 * The router runs on a memory history, so `window.location` is ours to set —
 * which is what lets the fragment-stripping assertions look at the real thing
 * the route manipulates rather than at a router-owned copy.
 */
async function mountAt(url: string) {
  window.history.replaceState(null, '', `/sync${url}`)
  const router = buildRouter([`/sync${url.startsWith('?') ? url : ''}`])
  await router.load()
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(<RouterProvider router={router} />)
  })
  return utils
}

const mountWithFragment = (hash: string) => mountAt(hash)

describe('/sync — the fragment', () => {
  it('strips the credential from the address before anything else happens', async () => {
    // The whole reason the credential rides a fragment is that it reaches no
    // server. Leaving it in the address bar hands it back to the next
    // screenshot, the next shoulder, and the browser's own history.
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(utils.getByTestId('sync-target')).toBeTruthy())
    expect(window.location.hash).toBe('')
    expect(window.location.href).not.toContain('zsmirror')
  })

  it('rewrites the entry rather than pushing a new one', async () => {
    // `pushState` clears the address bar exactly as well as `replaceState`
    // does, so every assertion about `location.hash` holds under both — and
    // leaves `/sync#c=<the bucket's secret key>` sitting one Back press away,
    // in the browser's persisted session history. That is the whole property
    // the fragment was chosen for.
    const push = vi.spyOn(window.history, 'pushState')
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(utils.getByTestId('sync-target')).toBeTruthy())

    expect(window.location.hash).toBe('')
    expect(push).not.toHaveBeenCalled()
    push.mockRestore()
  })

  it('strips it even when the string turns out to be unusable', async () => {
    // The tempting shape — decode, bail on failure, strip on success — leaves
    // the credential in the URL on exactly the paths where the user is most
    // likely to sit on the page rereading it.
    const utils = await mountWithFragment('#c=zsmirror1:truncated')
    await waitFor(() => expect(utils.getByTestId('sync-decode-error')).toBeTruthy())
    expect(window.location.hash).toBe('')
  })

  it('says it is reading, rather than that there was nothing there', async () => {
    // Rendered through the SERVER renderer, which is the only way to see the
    // first paint: `render` wraps in `act`, so every other test here has
    // already run the effect before it asserts, leaving the `undefined`
    // sentinel unreachable to all of them.
    //
    // And the server renderer is the case that matters. Effects do not run
    // there, so seeding this state with a decode failure instead of the
    // sentinel would put "That is not a connection string" into the markup
    // served to a user holding a perfectly good link — on the one screen where
    // the link is the entire reason they are there.
    const router = buildRouter(['/sync'])
    await router.load()
    const html = renderToStaticMarkup(<RouterProvider router={router} />)
    expect(html).toContain('Reading the link')
    expect(html).not.toContain('not a connection string')
  })

  it('leaves the SPA from the wordmark: `/` belongs to the marketing site', async () => {
    const utils = await mountWithFragment('')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    const home = utils.getByRole('link', { name: 'ZeroSignal home' })
    expect(home.getAttribute('href')).toBe('/')
    expect(clickLeavesDocument(home)).toBe(true)
  })

  it('opens on the lane choice when the address carried nothing at all', async () => {
    // Arriving with no fragment is the ordinary first visit, not a failure.
    // The old screen said "nothing was in this page's address" to everyone who
    // typed the URL; the wizard answers the question they actually have.
    const utils = await mountWithFragment('')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    expect(utils.queryByTestId('sync-decode-error')).toBeNull()
    expect(utils.getByText('I already sync on another device')).toBeTruthy()
  })

  it('tells arriving without a link apart from arriving with the wrong thing', async () => {
    // Still two different problems, now told apart structurally rather than by
    // two sentences: nothing in the address opens the choice, while something
    // that is not a connection string opens device 2 and says exactly that.
    // Collapsing them is what hid the remount bug below as "you pasted the
    // wrong thing".
    const none = await mountWithFragment('')
    await waitFor(() => expect(none.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    expect(none.queryByTestId('sync-decode-error')).toBeNull()
    cleanup()
    forgetLinkFromAddress()

    const junk = await mountWithFragment('#c=hello')
    await waitFor(() => expect(junk.getByTestId('sync-decode-error')).toBeTruthy())
    expect(junk.getByTestId('sync-decode-error').textContent).toContain('not a connection string')
  })

  it('still knows the link after being mounted again with the fragment already stripped', async () => {
    // The session provider unmounts and remounts this route as the session
    // settles, which can happen after the first mount stripped the fragment.
    // Read from the address on the remount, there is nothing there — and a user
    // holding a perfectly good link was told it was not one. Same document,
    // second mount: the address is already `/sync`.
    const first = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(first.getByTestId('sync-target')).toBeTruthy())
    expect(window.location.hash).toBe('')
    cleanup()

    const again = await mountWithFragment('')
    await waitFor(() => expect(again.getByTestId('sync-target')).toBeTruthy())
    expect(again.getByTestId('sync-target-bucket').textContent).toBe('mine')
    expect(again.queryByTestId('sync-decode-error')).toBeNull()
  })

  it('names a damaged string as damaged rather than as the wrong thing', async () => {
    const utils = await mountWithFragment('#c=zsmirror1:truncated')
    await waitFor(() => expect(utils.getByTestId('sync-decode-error')).toBeTruthy())
    expect(utils.getByTestId('sync-decode-error').textContent).toContain('damaged')
  })
})

describe('/sync — the lane choice', () => {
  it('offers the three lanes, device 2 first', async () => {
    const utils = await mountWithFragment('')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    const titles = Array.from(utils.container.querySelectorAll('button span span')).map(
      (n) => n.textContent,
    )
    expect(titles[0]).toContain('I already sync on another device')
  })

  it('branches into the device-2 lane and back out again', async () => {
    // Device 2's step list has no `Choose` beat — the common way in is a
    // scanned QR that never rendered the choice — so its first Back has to
    // leave the lane rather than walk to a step that is not in the list.
    const utils = await mountWithFragment('')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())

    fireEvent.click(utils.getByText('I already sync on another device'))
    await waitFor(() => expect(utils.getByTestId('sync-paste')).toBeTruthy())

    fireEvent.click(utils.getByTestId('sync-back'))
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    expect(utils.queryByTestId('sync-paste')).toBeNull()
  })

  it('opens the bucket lane on the provider screen, not back on the choice', async () => {
    // The bucket list's first rail beat is `Choose`, which is right for the
    // rail — the step is done — but has no screen inside the lane. Entering on
    // it left the user looking at the choice they had just made.
    const utils = await mountWithFragment('')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    fireEvent.click(utils.getByText('My own storage bucket'))
    await waitFor(() => expect(utils.getByTestId('sync-provider-filebase')).toBeTruthy())
    expect(utils.queryByTestId('sync-privacy-disclosure')).toBeNull()
  })

  it('walks the bucket lane forward and back again', async () => {
    const utils = await mountWithFragment('')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    fireEvent.click(utils.getByText('My own storage bucket'))

    await waitFor(() => expect(utils.getByTestId('sync-next')).toBeTruthy())
    fireEvent.click(utils.getByTestId('sync-next'))
    await waitFor(() => expect(utils.getByTestId('sync-checklist')).toBeTruthy())

    fireEvent.click(utils.getByTestId('sync-back'))
    await waitFor(() => expect(utils.getByTestId('sync-provider-filebase')).toBeTruthy())
    fireEvent.click(utils.getByTestId('sync-back'))
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
  })

  it('heads the terminal route with the route rather than with a console', async () => {
    // The heading is the shell's and the toggle is the screen's, so the two
    // were free to disagree — and did, on every provider whose terminal list
    // does not start in a console. Pinned end to end because the fix is the
    // wiring between them, not either half on its own.
    const utils = await mountWithFragment('')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    fireEvent.click(utils.getByText('My own storage bucket'))
    await waitFor(() => expect(utils.getByTestId('sync-next')).toBeTruthy())
    fireEvent.click(utils.getByTestId('sync-next'))
    await waitFor(() => expect(utils.getByTestId('sync-checklist')).toBeTruthy())
    expect(utils.getByText('Do these in the Filebase console')).toBeTruthy()

    fireEvent.click(utils.getByTestId('sync-route-terminal'))
    expect(utils.queryByText('Do these in the Filebase console')).toBeNull()
    expect(utils.getByText('Set this up from a terminal')).toBeTruthy()

    // And the route survives the walk `Fix →` makes — out to Keys and back.
    // Held in the screen it belonged to, that walk silently returned the user
    // to the console list they had switched away from.
    fireEvent.click(utils.getByTestId('sync-next'))
    await waitFor(() => expect(utils.getByTestId('sync-keys-access')).toBeTruthy())
    fireEvent.click(utils.getByTestId('sync-back'))
    await waitFor(() => expect(utils.getByTestId('sync-checklist')).toBeTruthy())
    expect(utils.getByText('Set this up from a terminal')).toBeTruthy()
  })

  it('keeps the privacy explanation collapsed until it is asked for', async () => {
    // Hidden, not absent. The panel stays mounted so the box it will occupy is
    // reserved while it is shut — this screen is centred in its pane, and a
    // panel that mounts on the click pushes the lane cards upward as it
    // appears. `visibility: hidden` is what keeps it out of the accessibility
    // tree meanwhile, so `aria-hidden` is the honest assertion here.
    const utils = await mountWithFragment('')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    const panel = utils.getByTestId('sync-privacy-panel')

    expect(panel.textContent).toMatch(/never content/)
    expect(panel.getAttribute('aria-hidden')).toBe('true')

    fireEvent.click(utils.getByTestId('sync-privacy-disclosure'))
    expect(panel.getAttribute('aria-hidden')).toBe('false')
  })
})

describe('/sync — the bucket lane probes the right thing at the right time', () => {
  async function walkToKeys() {
    const utils = await mountWithFragment('')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    fireEvent.click(utils.getByText('My own storage bucket'))
    await waitFor(() => expect(utils.getByTestId('sync-next')).toBeTruthy())
    fireEvent.click(utils.getByTestId('sync-next'))
    await waitFor(() => expect(utils.getByTestId('sync-checklist')).toBeTruthy())
    fireEvent.click(utils.getByTestId('sync-next'))
    await waitFor(() => expect(utils.getByTestId('sync-keys-access')).toBeTruthy())
    return utils
  }

  it('does not probe at all until the user reaches the checks', async () => {
    // The component that owns the probe renders every step of the lane, so it
    // mounts three screens early. A run started then fires a real
    // unauthenticated request at the user's provider and freezes ITS verdict
    // for the screen they eventually arrive at.
    const utils = await walkToKeys()
    expect(probe).not.toHaveBeenCalled()
    expect(utils.queryByTestId('sync-checks')).toBeNull()
  })

  it('probes with the keys the user actually typed', async () => {
    const utils = await walkToKeys()
    fireEvent.change(utils.getByTestId('sync-keys-access'), { target: { value: 'AKIAEXAMPLE' } })
    fireEvent.change(utils.getByTestId('sync-keys-secret'), { target: { value: 'a-real-secret' } })
    fireEvent.click(utils.getByTestId('sync-next'))

    await waitFor(() => expect(probe).toHaveBeenCalled(), { timeout: 2000 })
    expect(probe.mock.calls[0][0]).toMatchObject({
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'a-real-secret',
      endpoint: 'https://s3.filebase.io',
    })
  })

  it('hands the same configuration it probed to the engine', async () => {
    const utils = await walkToKeys()
    fireEvent.change(utils.getByTestId('sync-keys-access'), { target: { value: 'AKIAEXAMPLE' } })
    fireEvent.change(utils.getByTestId('sync-keys-secret'), { target: { value: 'a-real-secret' } })
    fireEvent.click(utils.getByTestId('sync-next'))
    await waitFor(() => expect(utils.getByTestId('sync-bucket-connect')).toBeTruthy(), {
      timeout: 2000,
    })
    await waitFor(() =>
      expect((utils.getByTestId('sync-bucket-connect') as HTMLButtonElement).disabled).toBe(false),
    )
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-bucket-connect'))
    })
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'a-real-secret' }),
      'filebase',
    )
  })

  it('will not run the checks until both keys are in', async () => {
    // Every prefix of a half-typed secret is a request the bucket answers with
    // a 403, and a run that fails for that reason says "your keys are wrong"
    // about keys that are merely incomplete.
    const utils = await walkToKeys()
    expect((utils.getByTestId('sync-next') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(utils.getByTestId('sync-keys-access'), { target: { value: 'AKIAEXAMPLE' } })
    expect((utils.getByTestId('sync-next') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(utils.getByTestId('sync-keys-secret'), { target: { value: 'a-real-secret' } })
    expect((utils.getByTestId('sync-next') as HTMLButtonElement).disabled).toBe(false)
    expect(probe).not.toHaveBeenCalled()
  })

  it('lets a user who changed nothing here run the checks again', async () => {
    // The dead end this button exists for. `Fix →` on a CORS failure sends the
    // user to Console; they fix CORS in the provider's dashboard and press
    // Next, and arrive back here with the bucket, the token and the secret all
    // already correct. The screen used to advance only on a value that DIFFERED
    // from the one it opened with, so there was nothing they could do — and
    // deleting the secret and re-pasting the same one put it back to equal,
    // which did not count either. Both keys are in and the way on is a button.
    const utils = await walkToKeys()
    fireEvent.change(utils.getByTestId('sync-keys-access'), { target: { value: 'AKIAEXAMPLE' } })
    fireEvent.change(utils.getByTestId('sync-keys-secret'), { target: { value: 'a-real-secret' } })
    fireEvent.click(utils.getByTestId('sync-next'))
    await waitFor(() => expect(utils.getByTestId('sync-checks')).toBeTruthy(), { timeout: 2000 })

    // Back to Keys, touching nothing at all.
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-back'))
    })
    await waitFor(() => expect(utils.getByTestId('sync-keys-access')).toBeTruthy())
    expect(utils.queryByTestId('sync-checks')).toBeNull()

    fireEvent.click(utils.getByTestId('sync-next'))
    await waitFor(() => expect(utils.getByTestId('sync-checks')).toBeTruthy(), { timeout: 2000 })
  })

  it('stays put until the user presses on', async () => {
    // The other half: arriving with both fields full must not fire the checks
    // by itself and take the user straight back off the screen they came to.
    const utils = await walkToKeys()
    fireEvent.change(utils.getByTestId('sync-keys-access'), { target: { value: 'AKIAEXAMPLE' } })
    fireEvent.change(utils.getByTestId('sync-keys-secret'), { target: { value: 'a-real-secret' } })

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900))
    })
    expect(utils.queryByTestId('sync-checks')).toBeNull()
    expect(probe).not.toHaveBeenCalled()
  })
})

describe('/sync — the ?step= guards', () => {
  it('refuses a stale step=done when there is no bucket to share', async () => {
    // A Done screen with nothing connected offers to hand a bucket to the next
    // device that this one does not have.
    connected.mockReturnValue(false)
    const utils = await mountAt('?step=done')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    expect(utils.queryByTestId('settings-storage-bucket-handoff')).toBeNull()
  })

  it('honours step=done while a bucket is connected', async () => {
    connected.mockReturnValue(true)
    const utils = await mountAt('?step=done')
    await waitFor(() => expect(utils.getByTestId('settings-storage-bucket-handoff')).toBeTruthy())
  })

  it('honours step=done once the engine finishes installing', async () => {
    // The real shape of this entry. The engine installs asynchronously — a
    // device-id lookup and an IndexedDB read — so a bucket that IS connected
    // reads as none for the first paint. The guard has to re-ask, not freeze
    // its answer, or a bookmark to the hand-off lands on the lane choice and
    // stays there.
    connected.mockReturnValue(false)
    const utils = await mountAt('?step=done')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())

    connected.mockReturnValue(true)
    await act(async () => {
      setMirrorStatus({ phase: 'active', connected: true, backend: 's3', targetName: 'mine' })
    })

    await waitFor(() => expect(utils.getByTestId('settings-storage-bucket-handoff')).toBeTruthy())
  })

  it('asks for the passkey rather than dropping a signed-out visitor on the lane choice', async () => {
    // `/sync` is deliberately a route that does NOT bounce a signed-out
    // visitor — that is why it exists, so a scanned QR keeps its fragment. But
    // nothing on it starts a session either: `warmStart` lives in the chat
    // tree's lock panel, which never mounts here. So on a fresh load there is
    // no codec, no engine, and `mirrorIsConnected()` answers false forever.
    //
    // Read as "no bucket", that dropped the user on the lane choice with no way
    // back — while their bucket was connected the whole time. Not known yet is
    // not the same as not connected.
    sessionStub.publicKey = null
    connected.mockReturnValue(false)
    const utils = await mountAt('?step=done')

    await waitFor(() => expect(utils.getByTestId('sync-signin')).toBeTruthy())
    expect(utils.queryByTestId('sync-privacy-disclosure')).toBeNull()
  })

  it('asks for it on a repair entry too, which also has to read the connection', async () => {
    sessionStub.publicKey = null
    const utils = await mountAt('?step=keys')

    await waitFor(() => expect(utils.getByTestId('sync-signin')).toBeTruthy())
    expect(utils.queryByTestId('sync-keys-access')).toBeNull()
  })

  it('ignores a step it does not recognise', async () => {
    const utils = await mountAt('?step=nonsense')
    await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
  })
})

describe('/sync — what it shows about the target', () => {
  it('shows the bucket and the provider, and never the key', async () => {
    // What this screen has to answer is "is this the bucket I meant". The
    // secret answers nothing and would put a bearer credential on a second
    // screen for no reason.
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(utils.getByTestId('sync-target')).toBeTruthy())
    const target = utils.getByTestId('sync-target').textContent ?? ''
    expect(target).toContain('mine')
    expect(target).toContain('Filebase')
    // The string itself is in the paste field, by design. What must not appear
    // is the secret rendered as a value of its own anywhere else.
    expect(utils.getByTestId('sync-target').textContent).not.toContain('shhhh')
  })

  it('shows the folder inside the bucket when there is one', async () => {
    const string = encodeConnectionString({ ...CONFIG, prefix: 'chats' }, 'filebase')
    const utils = await mountWithFragment(`#c=${encodeURIComponent(string)}`)
    await waitFor(() => expect(utils.getByTestId('sync-target-bucket')).toBeTruthy())
    expect(utils.getByTestId('sync-target-bucket').textContent).toBe('mine/chats')
  })
})

describe('/sync — the checks', () => {
  it('runs them on its own for a scanned link, with no button to find', async () => {
    await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(probe).toHaveBeenCalled())
    expect(probe.mock.calls[0][0]).toMatchObject({ bucket: 'mine', endpoint: CONFIG.endpoint })
  })

  it('does not run them at all while the string is unusable', async () => {
    await mountWithFragment('#c=zsmirror1:truncated')
    await waitFor(() => expect(probe).not.toHaveBeenCalled())
  })

  it('holds the Connect button until every check has passed', async () => {
    probe.mockResolvedValue({ ok: false, failedStep: 'list', kind: 'denied' })
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() =>
      expect(utils.getByTestId('sync-check-keys').getAttribute('data-state')).toBe('failed'),
    )
    expect(connectButton(utils).disabled).toBe(true)
  })

  it('leaves the two rows a CORS refusal says nothing about unchecked', async () => {
    // The same property `checks.test.tsx` pins in isolation, asserted here on
    // the real route so the wiring cannot quietly stop passing `inFlight`.
    probe.mockResolvedValue({ ok: false, failedStep: 'list', kind: 'blocked' })
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() =>
      expect(utils.getByTestId('sync-check-cors').getAttribute('data-state')).toBe('failed'),
    )
    expect(utils.getByTestId('sync-check-reachable').getAttribute('data-state')).toBe('not-checked')
    expect(utils.getByTestId('sync-check-keys').getAttribute('data-state')).toBe('not-checked')
  })
})

describe('/sync — before the session has resolved', () => {
  it('waits rather than claiming the visitor is signed out', async () => {
    sessionStub.ready = false
    sessionStub.publicKey = null
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(utils.getByTestId('sync-target')).toBeTruthy())
    expect(utils.queryByTestId('sync-signin')).toBeNull()
    expect(utils.getByText(/Loading your session/)).toBeTruthy()
  })
})

describe('/sync — signing in first', () => {
  it('asks a signed-out visitor for their passkey instead of connecting', async () => {
    sessionStub.publicKey = null
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(utils.getByTestId('sync-signin')).toBeTruthy())
    expect(utils.queryByTestId('sync-connect')).toBeNull()
  })

  it('does not navigate away to sign in', async () => {
    // A redirect to `/` would drop the fragment on the way out, and the
    // credential would be gone before anything could read it.
    sessionStub.publicKey = null
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(utils.getByTestId('sync-signin')).toBeTruthy())
    expect(utils.queryByTestId('home-stub')).toBeNull()
  })

  it('unlocks a warm record and creates one for a device that has none', async () => {
    sessionStub.publicKey = null
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(utils.getByTestId('sync-signin')).toBeTruthy())
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-signin'))
    })
    expect(sessionStub.warmStart).toHaveBeenCalled()
    expect(sessionStub.coldStart).not.toHaveBeenCalled()

    cleanup()
    forgetLinkFromAddress()
    sessionStub.hasWarmRecord = false
    const fresh = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(fresh.getByTestId('sync-signin')).toBeTruthy())
    await act(async () => {
      fireEvent.click(fresh.getByTestId('sync-signin'))
    })
    expect(sessionStub.coldStart).toHaveBeenCalled()
  })

  it('says so when signing in fails, and lets the user try again', async () => {
    sessionStub.publicKey = null
    sessionStub.warmStart = vi.fn(async () => {
      throw new Error('no passkey')
    })
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(utils.getByTestId('sync-signin')).toBeTruthy())
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-signin'))
    })
    await waitFor(() => expect(utils.getByRole('alert').textContent).toContain('Sign-in failed'))
    expect((utils.getByTestId('sync-signin') as HTMLButtonElement).disabled).toBe(false)
  })

  it('names the unreachable-authenticator failure instead of steering to retry', async () => {
    // The Android in-app-browser lockout — and this is the surface most likely
    // to meet it, since a sync link is exactly the kind of thing that gets
    // opened from inside another app. Only the classifier's branch is testable:
    // jsdom has no authenticator service to fail to bind to.
    sessionStub.publicKey = null
    sessionStub.warmStart = vi.fn(async () => {
      throw new PasskeyCeremonyError(
        'assert',
        new DOMException('Error connecting to Web Authentication service.', 'NotSupportedError'),
      )
    })
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined)
    Object.assign(navigator, { clipboard: { writeText } })

    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(utils.getByTestId('sync-signin')).toBeTruthy())
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-signin'))
    })

    await waitFor(() =>
      expect(utils.getByRole('alert').textContent).toContain(
        'This browser can’t reach your passkeys',
      ),
    )
    const alert = utils.getByRole('alert').textContent ?? ''
    expect(withoutChip(alert)).toContain(withoutChip(authenticatorServiceUnavailableSentence()))
    expect(alert).toContain('NotSupportedError: [assert] Error connecting')
    expect(alert).not.toMatch(/try again/i)

    // The copy-link affordance hands over THIS page's address — which by now
    // has had the credential fragment stripped, so the bucket secret never
    // reaches the clipboard.
    await act(async () => {
      fireEvent.click(utils.getByRole('button', { name: 'Copy link' }))
    })
    expect(writeText).toHaveBeenCalledTimes(1)
    const copied = writeText.mock.calls[0]![0]
    expect(copied).toContain('/sync')
    expect(copied).not.toContain('#')
    expect(copied).not.toContain('zsmirror')
    delete (navigator as { clipboard?: unknown }).clipboard
  })

  it('shows a failed sign-in on the signed-out step=done entry too', async () => {
    // That branch renders the sign-in slot with no footer, so before this a
    // rejected ceremony there was silent — the worst outcome for the very
    // failure the copy above exists to explain.
    sessionStub.publicKey = null
    sessionStub.warmStart = vi.fn(async () => {
      throw new Error('no passkey')
    })
    connected.mockReturnValue(false)
    const utils = await mountAt('?step=done')
    await waitFor(() => expect(utils.getByTestId('sync-signin')).toBeTruthy())
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-signin'))
    })
    await waitFor(() => expect(utils.getByRole('alert').textContent).toContain('Sign-in failed'))
  })
})

describe('/sync — connecting', () => {
  it('hands the decoded configuration AND its preset to the engine', async () => {
    // The preset is carried, not inferred: a self-hosted endpoint is on an
    // arbitrary hostname, and guessing `other` for Filebase would seed the
    // wrong region default on this device.
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(connectButton(utils).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-connect'))
    })
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({ bucket: 'mine', endpoint: CONFIG.endpoint }),
      'filebase',
    )
  })

  it('keeps the ticks green through the re-probe, and says so on the button', async () => {
    // `connectBucket` probes again before it persists. Resetting five ticks the
    // user just watched turn green, for no reason they can see, is the thing to
    // avoid — so the second run shows on the primary instead.
    let release!: (v: { ok: boolean }) => void
    connect.mockImplementation(() => new Promise((r) => (release = r)))
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(connectButton(utils).disabled).toBe(false))

    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-connect'))
    })
    expect(utils.getByTestId('sync-connect').textContent).toContain('Connecting')
    expect(utils.getByTestId('sync-check-delete').getAttribute('data-state')).toBe('passed')

    await act(async () => {
      release({ ok: true })
    })
  })

  it('re-renders the rows when the re-probe is the thing that fails', async () => {
    // The one case where resetting them is right: the verdict has genuinely
    // changed between the first run and the second.
    connect.mockResolvedValue({ ok: false, failedStep: 'delete', kind: 'denied' })
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(connectButton(utils).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-connect'))
    })
    await waitFor(() =>
      expect(utils.getByTestId('sync-check-delete').getAttribute('data-state')).toBe('failed'),
    )
    expect(utils.getByTestId('sync-check-detail-delete').textContent).toContain('not delete')
  })

  it('does not repaint the ticks red when it was SAVING that failed, not the bucket', async () => {
    // `connectBucket`'s post-probe catch returns no `failedStep`: every step
    // passed and the write to IndexedDB is what threw. Rendering it as a probe
    // verdict claims the bucket is unreachable when it just answered five times.
    connect.mockResolvedValue({ ok: false, kind: 'other', sourceName: 'InvalidStateError' })
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(connectButton(utils).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-connect'))
    })
    await waitFor(() => expect(utils.getByRole('alert')).toBeTruthy())
    expect(utils.getByTestId('sync-check-reachable').getAttribute('data-state')).toBe('passed')
    expect(utils.getByTestId('sync-check-delete').getAttribute('data-state')).toBe('passed')
  })

  it('reports a connect that throws rather than sitting there', async () => {
    connect.mockRejectedValue(new Error('boom'))
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(connectButton(utils).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-connect'))
    })
    await waitFor(() =>
      expect(utils.getByRole('alert').textContent).toContain('Could not connect the bucket'),
    )
  })

  it('offers the way onward once it works', async () => {
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(connectButton(utils).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-connect'))
    })
    await waitFor(() => expect(utils.getByText('Connected')).toBeTruthy())
    expect(utils.getByText('Back to chat')).toBeTruthy()
  })

  it('forgets the link once the user moves on, so Back does not resurrect it', async () => {
    // The module-level capture outlives the component by design. Leaving via
    // the onward link is where it has to be dropped.
    const utils = await mountWithFragment(`#c=${encodeURIComponent(STRING)}`)
    await waitFor(() => expect(connectButton(utils).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-connect'))
    })
    await waitFor(() => expect(utils.getByText('Back to chat')).toBeTruthy())
    await act(async () => {
      fireEvent.click(utils.getByText('Back to chat'))
    })
    cleanup()

    const again = await mountWithFragment('')
    await waitFor(() => expect(again.getByTestId('sync-privacy-disclosure')).toBeTruthy())
    expect(again.queryByTestId('sync-target')).toBeNull()
  })
})

describe('/sync — the origin the link points at', () => {
  it('refuses to hand a scanned link to a content-addressed origin', async () => {
    // A gateway origin changes with every release, so a passkey created there
    // will not exist on the next one. Connecting would file the credential
    // under an account that is not the user's.
    const original = window.location
    Object.defineProperty(window, 'location', {
      value: {
        ...original,
        pathname: '/ipfs/bafyabc',
        hostname: 'gateway.example',
        hash: '',
        origin: 'https://gateway.example',
        search: '',
      },
      configurable: true,
      writable: true,
    })
    try {
      const utils = await mountWithFragment('')
      await waitFor(() => expect(utils.getByTestId('sync-privacy-disclosure')).toBeTruthy())
      fireEvent.click(utils.getByText('I already sync on another device'))
      await waitFor(() => expect(utils.getByTestId('sync-origin-caution')).toBeTruthy())
      expect(utils.getByText('Open zerosignal.ai/sync')).toBeTruthy()
    } finally {
      Object.defineProperty(window, 'location', {
        value: original,
        configurable: true,
        writable: true,
      })
    }
  })
})

describe('/sync — repairing a connection that already exists', () => {
  beforeEach(() => {
    // Both `?step=` entries describe a bucket that is already connected, and
    // seed the draft from it.
    connected.mockReturnValue(true)
    vi.mocked(exportBucketConnection).mockResolvedValue({
      config: { ...CONFIG, bucket: 'my-real-bucket' },
      providerId: 'filebase',
    })
  })

  it('does not put a CORS repair inside a first-time setup', async () => {
    // What this lane exists for. `?step=console` used to open the bucket lane's
    // Console step: a checklist headed "Create a bucket named zs-…" for a
    // bucket the user is already syncing to, under a six-beat rail promising
    // Choose and Provider steps they finished long ago.
    const utils = await mountAt('?step=console')
    await waitFor(() => expect(utils.getByTestId('sync-cors-repair')).toBeTruthy())

    expect(utils.queryByTestId('sync-checklist')).toBeNull()
    expect(utils.queryByText(/Create a bucket named/)).toBeNull()
    // Two beats, and neither of them is Done. The rail renders whatever
    // `LANE_STEPS` says, so the absent beats are the assertion that matters.
    // "CORS rule" is both the rail beat and the copy block's own label, hence
    // the count rather than a single match.
    expect(utils.getAllByText('CORS rule').length).toBeGreaterThan(0)
    expect(utils.getByText('Checks')).toBeTruthy()
    expect(utils.queryByText('Provider')).toBeNull()
    expect(utils.queryByText('Done')).toBeNull()
  })

  it('shows the bucket being mended, never a freshly generated name', async () => {
    // The draft opens on a generated `zs-…` and the stored config lands
    // asynchronously, so the name is worth pinning at the point it settles.
    const utils = await mountAt('?step=console')
    await waitFor(() => expect(utils.getByTestId('sync-cors-repair')).toBeTruthy())
    await waitFor(() => expect(utils.getByText(/my-real-bucket/)).toBeTruthy())
  })

  it('opens a key repair on the keys, with the secret empty', async () => {
    const utils = await mountAt('?step=keys')
    await waitFor(() => expect(utils.getByTestId('sync-keys-access')).toBeTruthy())

    await waitFor(() =>
      expect((utils.getByTestId('sync-keys-bucket') as HTMLInputElement).value).toBe(
        'my-real-bucket',
      ),
    )
    expect((utils.getByTestId('sync-keys-access') as HTMLInputElement).value).toBe('AKIAEXAMPLE')
    // Amendment 1: `permission-lapsed` is precisely the case where this key is
    // being replaced, so a stale one sitting in the field has no upside.
    expect((utils.getByTestId('sync-keys-secret') as HTMLInputElement).value).toBe('')
    expect(utils.queryByTestId('sync-checklist')).toBeNull()
  })

  it('walks its two beats and back again without entering the setup', async () => {
    // Back from the checks returns to the thing being mended — not to a
    // Console step this user never asked for.
    const utils = await mountAt('?step=keys')
    await waitFor(() => expect(utils.getByTestId('sync-keys-access')).toBeTruthy())
    fireEvent.change(utils.getByTestId('sync-keys-secret'), { target: { value: 'a-new-secret' } })
    fireEvent.click(utils.getByTestId('sync-next'))
    await waitFor(() => expect(utils.getByTestId('sync-checks')).toBeTruthy(), { timeout: 2000 })

    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-back'))
    })
    await waitFor(() => expect(utils.getByTestId('sync-keys-access')).toBeTruthy())
    expect(utils.queryByTestId('sync-checklist')).toBeNull()
  })

  it('leaves rather than reaching a Done screen when the repair works', async () => {
    // There is no next device to hand anything to: the connection it just
    // mended is the one the user already had. On the route, finishing is
    // going back to chat.
    const utils = await mountAt('?step=keys')
    await waitFor(() => expect(utils.getByTestId('sync-keys-access')).toBeTruthy())
    fireEvent.change(utils.getByTestId('sync-keys-secret'), { target: { value: 'a-new-secret' } })
    fireEvent.click(utils.getByTestId('sync-next'))
    await waitFor(() => expect(utils.getByTestId('sync-bucket-connect')).toBeTruthy(), {
      timeout: 2000,
    })
    await waitFor(() =>
      expect((utils.getByTestId('sync-bucket-connect') as HTMLButtonElement).disabled).toBe(false),
    )

    await act(async () => {
      fireEvent.click(utils.getByTestId('sync-bucket-connect'))
    })
    await waitFor(() => expect(utils.getByTestId('chat-stub')).toBeTruthy())
  })
})
