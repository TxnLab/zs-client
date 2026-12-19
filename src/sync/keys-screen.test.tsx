/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'

import { awsEndpointFor, KeysScreen } from './keys-screen'
import { emptyS3Form, type S3FormValues } from '../persistence/mirror/backends/s3/setup'

afterEach(cleanup)

function mount(overrides: Partial<S3FormValues> = {}) {
  const draft: S3FormValues = { ...emptyS3Form('filebase'), bucket: 'zs-k3v9m2qp', ...overrides }
  return render(<KeysScreen draft={draft} onDraftChange={() => {}} />)
}

describe('KeysScreen — what it does and does not decide', () => {
  it('does not advance on its own, however complete the form is', () => {
    // It used to: both keys filled AND changed since the screen opened started
    // the checks after a debounce. That dead-ended `Fix →` on a CORS failure,
    // which sends the user to Console and back here with every field already
    // right and nothing left to edit — no button, and nothing that would ever
    // fire. Advancing is the wizard's primary now, so this screen owns no
    // condition that can strand the user on it.
    const { container } = mount({ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'a-real-secret' })

    expect(container.querySelectorAll('button[data-testid="sync-next"]')).toHaveLength(0)
  })

  it('says what pressing on will do', () => {
    const { getByTestId } = mount()

    expect(getByTestId('sync-keys-footnote').textContent).toContain('Nothing is saved until')
  })
})

describe('KeysScreen — only the field the preset cannot supply', () => {
  it('asks Filebase for nothing beyond the keys', () => {
    const { queryByTestId } = mount()
    expect(queryByTestId('sync-keys-endpoint')).toBeNull()
    expect(queryByTestId('sync-keys-region')).toBeNull()
  })

  it('asks R2 for the account endpoint and AWS for the region', () => {
    expect(mount({ ...emptyS3Form('r2') }).queryByTestId('sync-keys-endpoint')).not.toBeNull()
    cleanup()
    expect(mount({ ...emptyS3Form('aws') }).queryByTestId('sync-keys-region')).not.toBeNull()
  })

  it('derives the AWS endpoint from the region instead of asking for both', () => {
    // Two fields holding one value drift, and when they do the failure is a 301
    // or an `AuthorizationHeaderMalformed` that names neither of them.
    expect(awsEndpointFor('eu-west-2')).toBe('https://s3.eu-west-2.amazonaws.com')
    expect(awsEndpointFor('  ')).toBe('')

    const onDraftChange = vi.fn()
    const draft = {
      ...emptyS3Form('aws'),
      bucket: 'zs-k3v9m2qp',
      endpoint: 'https://s3.us-east-1.amazonaws.com',
    }
    const { getByTestId, queryByTestId } = render(
      <KeysScreen draft={draft} onDraftChange={onDraftChange} />,
    )
    expect(queryByTestId('sync-keys-endpoint')).toBeNull()
    fireEvent.change(getByTestId('sync-keys-region'), { target: { value: 'eu-west-2' } })
    expect(onDraftChange).toHaveBeenCalledWith({
      region: 'eu-west-2',
      endpoint: 'https://s3.eu-west-2.amazonaws.com',
    })
  })

  it('labels the key fields the way the vendor’s own dashboard does', () => {
    // A field labelled with a synonym of what is on the user's screen is a
    // field they have to stop and reason about.
    const { getByText } = mount()
    expect(getByText('Access token')).toBeTruthy()
    expect(getByText('Secret key')).toBeTruthy()
  })

  it('keeps the secret out of the DOM as readable text', () => {
    const { getByTestId } = mount({ secretAccessKey: 'shhhh' })
    expect((getByTestId('sync-keys-secret') as HTMLInputElement).type).toBe('password')
  })
})

describe('KeysScreen — landing here from a failed check', () => {
  it('opens Advanced and focuses the region when the signature was refused over it', () => {
    // `AuthorizationHeaderMalformed` reads as a credential problem and is not
    // one, so the Fix has to land on the field that is actually wrong — and
    // that field lives behind a disclosure.
    const draft = { ...emptyS3Form('filebase'), bucket: 'zs-k3v9m2qp' }
    const { getByTestId } = render(
      <KeysScreen draft={draft} onDraftChange={() => {}} focusField="region" />,
    )
    const region = getByTestId('sync-keys-region')
    expect(region).toBeTruthy()
    expect(document.activeElement).toBe(region)
  })

  it('leaves Advanced shut when the fix is a field that is already on screen', () => {
    const draft = { ...emptyS3Form('filebase'), bucket: 'zs-k3v9m2qp' }
    const { queryByTestId, getByTestId } = render(
      <KeysScreen draft={draft} onDraftChange={() => {}} focusField="bucket" />,
    )
    expect(queryByTestId('sync-keys-region')).toBeNull()
    expect(document.activeElement).toBe(getByTestId('sync-keys-bucket'))
  })

  it('opens Advanced on demand and offers the prefix there', () => {
    const { getByTestId, queryByTestId } = mount()
    expect(queryByTestId('sync-keys-prefix')).toBeNull()
    fireEvent.click(getByTestId('sync-keys-advanced'))
    expect(getByTestId('sync-keys-prefix')).toBeTruthy()
  })
})

describe('KeysScreen — where the keys come from', () => {
  it('links to the provider console the two keys are copied from', () => {
    // The console checklist names the page, but the copying happens HERE, one
    // value at a time with a tab switch between them — so the way back has to
    // be on this screen and not only on the one before it.
    const { getByTestId } = mount()
    const link = getByTestId('sync-keys-console')

    expect(link.getAttribute('href')).toContain('filebase.com')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.textContent).toContain('Filebase')
  })

  it('offers no link for a provider with no console to send anyone to', () => {
    // Garage and SeaweedFS are servers the user runs; there is no hosted page
    // holding their keys, and a dead link is worse than none.
    const { queryByTestId } = mount({ ...emptyS3Form('garage'), providerId: 'garage' })

    expect(queryByTestId('sync-keys-console')).toBeNull()
  })
})
