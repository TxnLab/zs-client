/* @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'

import { PasskeyTile } from './passkey-tile.tsx'

afterEach(cleanup)

const RAW = 'NotAllowedError: [create] The request is not allowed by the user agent.'

describe('<PasskeyTile> failure register', () => {
  it('always renders the raw line, and never behind a tap', () => {
    // The raw platform error is what made the original in-app-browser report
    // diagnosable from a phone screenshot. It can be demoted, never removed,
    // and never put behind a disclosure.
    const utils = render(<PasskeyTile label="Sign-in failed. Try again." raw={RAW} />)
    expect(utils.getByText(RAW)).toBeTruthy()
    expect(utils.queryByRole('button')).toBeNull()
  })

  it('clamps the raw line visually but keeps the whole string in the DOM', () => {
    const long = `${RAW} ${'x'.repeat(400)}`
    const utils = render(<PasskeyTile label="Sign-in failed. Try again." raw={long} />)
    const line = utils.getByText(long)
    expect(line.className).toContain('line-clamp-2')
    expect(line.textContent).toBe(long)
  })

  it('keeps the action row outside the live region', () => {
    // A control inside role="alert" re-announces the whole block every time its
    // label flips to "Copied".
    const utils = render(
      <PasskeyTile label="Sign-in failed. Try again." raw={RAW} action="copy-link" />,
    )
    const alert = utils.getByRole('alert')
    const copy = utils.getByRole('button', { name: 'Copy link' })
    expect(alert.contains(copy)).toBe(false)
  })

  it('tints the hairline only when terminal', () => {
    // A user who merely dismissed the passkey sheet must not be handed a
    // bordered red box: red lives on the label in that case.
    const retry = render(<PasskeyTile label="Sign-in failed. Try again." raw={RAW} />)
    expect(retry.getByRole('alert').parentElement?.className).toContain('border-border')
    cleanup()
    const terminal = render(
      <PasskeyTile label="This browser can’t reach your passkeys" raw={RAW} terminal />,
    )
    const cls = terminal.getByRole('alert').parentElement?.className ?? ''
    expect(cls).toContain('var(--destructive)_22%')
    expect(cls).not.toContain('border-border')
  })

  it('weights the lead ahead of the sentence', () => {
    const utils = render(
      <PasskeyTile
        label="Couldn’t create account. Try again."
        lead="Didn’t see a passkey prompt?"
        sentence="This page may be open inside another app’s browser."
        raw={RAW}
      />,
    )
    const lead = utils.getByText('Didn’t see a passkey prompt?')
    expect(lead.className).toContain('font-semibold')
    expect(lead.className).toContain('text-foreground')
  })
})

describe('<PasskeyTile> stacked rule', () => {
  const props = {
    label: 'Couldn’t create account. Try again.',
    lead: 'Didn’t see a passkey prompt?',
    sentence:
      'This page may be open inside another app’s browser. Tap its menu ⋮ and choose Open in browser.',
    raw: RAW,
    action: 'copy-link' as const,
  }

  it('drops lead and sentence while the notice is showing, keeping label, raw and the action', () => {
    // The band above states the remedy; repeating it here is the redundancy the
    // design pass exists to remove. The Copy link stays, adjacent to the
    // failure the user just hit.
    const utils = render(<PasskeyTile {...props} noticeVisible />)
    expect(utils.queryByText(props.lead)).toBeNull()
    expect(utils.queryByText(props.sentence)).toBeNull()
    expect(utils.getByText(props.label)).toBeTruthy()
    expect(utils.getByText(RAW)).toBeTruthy()
    expect(utils.getByRole('button', { name: 'Copy link' })).toBeTruthy()
  })

  it('keeps a sentence the band does not duplicate, even while the band is up', () => {
    // The stacked rule trades redundancy for room. The PRF verdict is not
    // redundant with "Tap ⋮ → Open in browser" — it names a different remedy,
    // and it carries no Copy link of its own, so suppressing it would leave
    // the user with a machine string and the band's wrong diagnosis.
    const utils = render(
      <PasskeyTile
        label="This passkey manager isn’t supported"
        sentence="ZeroSignal needs the PRF extension. Create your passkey in 1Password, then try again."
        raw={RAW}
        terminal
        noticeVisible
      />,
    )
    expect(utils.getByText(/ZeroSignal needs the PRF extension/)).toBeTruthy()
  })

  it('restores them once the notice is gone', () => {
    const utils = render(<PasskeyTile {...props} noticeVisible={false} />)
    expect(utils.getByText(props.lead)).toBeTruthy()
    expect(utils.getByText(/Tap its menu and choose Open in browser\./)).toBeTruthy()
  })
})

describe('⋮ chip substitution', () => {
  const sentence = 'Tap its menu ⋮ and choose Open in browser.'

  it('renders a chip where the string has ⋮ and leaves → alone', () => {
    const utils = render(
      <PasskeyTile register="notice" sentence="Tap ⋮ → Open in browser." onDismiss={() => {}} />,
    )
    expect(utils.container.querySelectorAll('[data-slot="menu-chip"]')).toHaveLength(1)
    // Direction, not a control: it stays a character.
    expect(utils.container.textContent).toContain('→')
    expect(utils.container.textContent).not.toContain('⋮')
  })

  it('hides the chip from screen readers when the sentence already says "menu"', () => {
    const utils = render(
      <PasskeyTile label="This browser can’t reach your passkeys" sentence={sentence} raw={RAW} />,
    )
    const chip = utils.container.querySelector('[data-slot="menu-chip"]')
    expect(chip?.getAttribute('aria-hidden')).toBe('true')
    expect(chip?.textContent).toBe('')
  })

  it('labels the chip in the notice, where no other word names it', () => {
    const utils = render(
      <PasskeyTile register="notice" sentence="Tap ⋮ → Open in browser." onDismiss={() => {}} />,
    )
    const chip = utils.container.querySelector('[data-slot="menu-chip"]')
    expect(chip?.getAttribute('aria-hidden')).toBeNull()
    expect(chip?.textContent).toBe('menu')
  })
})
