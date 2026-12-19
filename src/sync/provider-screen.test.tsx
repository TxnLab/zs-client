/* @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'

import { ProviderScreen } from './provider-screen'
import { emptyS3Form, type S3FormValues } from '../persistence/mirror/backends/s3/setup'

afterEach(cleanup)

function mount(providerId: S3FormValues['providerId']) {
  return render(
    <ProviderScreen
      draft={emptyS3Form(providerId)}
      onChooseProvider={() => {}}
      onDraftChange={() => {}}
    />,
  )
}

describe('ProviderScreen — the preset summary', () => {
  it('names every value it shows', () => {
    // `auto` and `path-style` say nothing on their own. Run together on one
    // line separated by `·` — as they were — the summary asked the reader to
    // already know which value was which.
    const { getByTestId } = mount('filebase')
    const rows = getByTestId('sync-preset-summary')

    for (const label of ['Endpoint', 'Region', 'Addressing']) {
      expect(rows.textContent).toContain(label)
    }
    expect(rows.textContent).toContain('s3.filebase.io')
    expect(rows.textContent).toContain('auto')
    expect(rows.textContent).toContain('path-style')
  })

  it('drops the scheme from the endpoint', () => {
    // Every preset is https, so the scheme is the half of the value that says
    // nothing about which provider this is — and dropping it is what keeps the
    // longest endpoint inside its column.
    const { getByTestId } = mount('r2')

    expect(getByTestId('sync-preset-summary').textContent).not.toContain('https://')
  })

  it('is three rows on every provider, whatever the endpoint costs', () => {
    // The property the labelled layout buys: R2's endpoint is long enough to
    // wrap, and a wrap must stay inside its own column rather than pushing the
    // rows below it out of alignment.
    for (const id of ['filebase', 'r2', 'aws', 'garage', 'seaweedfs', 'other'] as const) {
      cleanup()
      const { getByTestId } = mount(id)

      expect(getByTestId('sync-preset-summary').querySelectorAll('dd')).toHaveLength(3)
    }
  })
})
