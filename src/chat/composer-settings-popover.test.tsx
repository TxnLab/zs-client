import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

import { ComposerSettingsPopover } from './composer-settings-popover'
import { TooltipProvider } from '@/components/ui/tooltip'
import { getWebSearchEnabled, setWebSearchEnabled } from '../stream/web-search-toggle'
import { getDocsToolEnabled, setDocsToolEnabled } from '../stream/docs-tool-toggle'
import { setMaxImagesPerRequest } from '../stream/image-tool-budget'
import { getReasoningEffort, setReasoningEffort } from '../stream/reasoning-effort'

// The trigger carries a tooltip, so it expects an ancestor TooltipProvider —
// in the app the composer strip supplies one. Mirror that here.
const Providers = ({ children }: { children: ReactNode }) => (
  <TooltipProvider>{children}</TooltipProvider>
)

describe('<ComposerSettingsPopover>', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  it('renders the trigger collapsed (popover closed) by default', () => {
    render(
      <ComposerSettingsPopover showText={true} showWebSearch={false} showImageTools={false} />,
      {
        wrapper: Providers,
      },
    )
    expect(screen.getByTestId('composer-settings-trigger')).toBeTruthy()
    expect(screen.queryByTestId('composer-settings-popover')).toBeNull()
  })

  it('opens the popover with text controls for a text model', async () => {
    render(
      <ComposerSettingsPopover showText={true} showWebSearch={false} showImageTools={false} />,
      {
        wrapper: Providers,
      },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    expect(screen.getByText('Settings')).toBeTruthy()
    expect(screen.getByTestId('text-settings-controls')).toBeTruthy()
    expect(screen.queryByTestId('settings-image-tools-select')).toBeNull()
    expect(screen.queryByTestId('settings-web-search-toggle')).toBeNull()
  })

  it('opens the popover with image controls for an image-output model', async () => {
    render(
      <ComposerSettingsPopover showText={false} showWebSearch={false} showImageTools={true} />,
      {
        wrapper: Providers,
      },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    expect(screen.getByText('Settings')).toBeTruthy()
    // The toggle and its inline count select are both always present (the select
    // is dimmed/inert while the toggle is off).
    expect(screen.getByTestId('settings-image-tools-toggle')).toBeTruthy()
    expect(screen.getByTestId('settings-image-tools-select')).toBeTruthy()
    expect(screen.queryByTestId('text-settings-controls')).toBeNull()
  })

  it('keeps the images-per-request select inert (unreachable) while the toggle is off', async () => {
    // Budget 0 ⇒ toggle off. The count select stays mounted (so the popover
    // height never changes on toggle) but must be `inert`: removed from the tab
    // order AND hidden from assistive tech, so a keyboard/AT user can't open the
    // count menu for a feature that's switched off.
    setMaxImagesPerRequest(0)
    render(
      <ComposerSettingsPopover showText={false} showWebSearch={false} showImageTools={true} />,
      { wrapper: Providers },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    const select = screen.getByTestId('settings-image-tools-select')
    // The select still exists (space held) but sits inside an inert subtree.
    expect(select.closest('[inert]')).not.toBeNull()

    // Flip the toggle on: the inert wrapper drops and the select becomes reachable.
    fireEvent.click(screen.getByTestId('settings-image-tools-toggle'))
    await waitFor(() =>
      expect(screen.getByTestId('settings-image-tools-select').closest('[inert]')).toBeNull(),
    )
  })

  it('shows the Web search toggle when the model offers outbound-web tools', async () => {
    render(
      <ComposerSettingsPopover showText={true} showWebSearch={true} showImageTools={false} />,
      {
        wrapper: Providers,
      },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    expect(screen.getByTestId('text-settings-controls')).toBeTruthy()
    expect(screen.getByTestId('settings-web-search-toggle')).toBeTruthy()
    expect(screen.queryByTestId('settings-image-tools-select')).toBeNull()
  })

  it('shows text + web search + image controls together for a fully tool-capable chat model', async () => {
    render(<ComposerSettingsPopover showText={true} showWebSearch={true} showImageTools={true} />, {
      wrapper: Providers,
    })
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    expect(screen.getByText('Settings')).toBeTruthy()
    expect(screen.getByTestId('text-settings-controls')).toBeTruthy()
    expect(screen.getByTestId('settings-web-search-toggle')).toBeTruthy()
    expect(screen.getByTestId('settings-image-tools-toggle')).toBeTruthy()
  })

  it('shows the Reasoning effort control when the model advertises efforts', async () => {
    render(
      <ComposerSettingsPopover
        showText={true}
        showWebSearch={false}
        showImageTools={false}
        showReasoning={true}
        reasoningEfforts={['low', 'medium', 'high']}
        reasoningDefaultEffort="medium"
      />,
      { wrapper: Providers },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    expect(screen.getByTestId('reasoning-controls')).toBeTruthy()
    expect(screen.getByTestId('reasoning-effort-select')).toBeTruthy()
  })

  it('hides the Reasoning control when the model advertises no efforts', async () => {
    render(
      <ComposerSettingsPopover
        showText={true}
        showWebSearch={false}
        showImageTools={false}
        showReasoning={false}
      />,
      { wrapper: Providers },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    expect(screen.queryByTestId('reasoning-controls')).toBeNull()
  })

  it('shows Reset when a reasoning effort is chosen off Auto, and clears it on click', async () => {
    setReasoningEffort('high') // non-default (default is Auto/unset)
    render(
      <ComposerSettingsPopover
        showText={false}
        showWebSearch={false}
        showImageTools={false}
        showReasoning={true}
        reasoningEfforts={['low', 'medium', 'high']}
      />,
      { wrapper: Providers },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    fireEvent.click(screen.getByTestId('composer-settings-reset'))
    await waitFor(() => expect(screen.queryByTestId('composer-settings-reset')).toBeNull())
    expect(getReasoningEffort()).toBeNull()
  })

  it('hides Reset when the stored effort is not advertised by the bound model', async () => {
    // Carried over from a different model: the control renders as Auto, so
    // Reset must stay hidden — it would otherwise clear a value the user can't
    // see (matches ReasoningControls' Auto fallback).
    setReasoningEffort('high')
    render(
      <ComposerSettingsPopover
        showText={false}
        showWebSearch={false}
        showImageTools={false}
        showReasoning={true}
        reasoningEfforts={['off', 'on']}
      />,
      { wrapper: Providers },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    expect(screen.queryByTestId('composer-settings-reset')).toBeNull()
  })

  it('shows the ZeroSignal docs toggle when the model supports tools', async () => {
    render(
      <ComposerSettingsPopover
        showText={true}
        showWebSearch={false}
        showImageTools={false}
        showDocsTool={true}
      />,
      { wrapper: Providers },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    expect(screen.getByTestId('settings-docs-tool-toggle')).toBeTruthy()
  })

  it('omits the docs toggle when showDocsTool is false', async () => {
    render(
      <ComposerSettingsPopover showText={true} showWebSearch={false} showImageTools={false} />,
      { wrapper: Providers },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    expect(screen.queryByTestId('settings-docs-tool-toggle')).toBeNull()
  })

  it('shows Reset when the docs tool is off its default, and clears it on click', async () => {
    setDocsToolEnabled(false) // non-default (default is on)
    render(
      <ComposerSettingsPopover
        showText={false}
        showWebSearch={false}
        showImageTools={false}
        showDocsTool={true}
      />,
      { wrapper: Providers },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    fireEvent.click(screen.getByTestId('composer-settings-reset'))
    await waitFor(() => expect(screen.queryByTestId('composer-settings-reset')).toBeNull())
    expect(getDocsToolEnabled()).toBe(true)
  })

  it('hides Reset when every shown setting is at its default', async () => {
    render(
      <ComposerSettingsPopover showText={true} showWebSearch={true} showImageTools={false} />,
      { wrapper: Providers },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    expect(screen.queryByTestId('composer-settings-reset')).toBeNull()
  })

  it('shows Reset when a shown setting is off its default, and clears it on click', async () => {
    setWebSearchEnabled(false) // non-default (default is on)
    render(
      <ComposerSettingsPopover showText={false} showWebSearch={true} showImageTools={false} />,
      { wrapper: Providers },
    )
    fireEvent.click(screen.getByTestId('composer-settings-trigger'))
    await waitFor(() => expect(screen.getByTestId('composer-settings-popover')).toBeTruthy())
    fireEvent.click(screen.getByTestId('composer-settings-reset'))
    // Web search restored to default → Reset disappears and the store is on.
    await waitFor(() => expect(screen.queryByTestId('composer-settings-reset')).toBeNull())
    expect(getWebSearchEnabled()).toBe(true)
  })

  it('renders an inert (disabled) trigger and no popover when no settings apply', () => {
    // A dedicated image model (e.g. zimage) has no sampling/web/image-tool
    // settings; the composer passes `disabled` so the button greys out in place
    // (no layout shift) instead of opening an empty popover.
    render(
      <ComposerSettingsPopover
        showText={false}
        showWebSearch={false}
        showImageTools={false}
        disabled
      />,
      { wrapper: Providers },
    )
    const trigger = screen.getByTestId<HTMLButtonElement>('composer-settings-trigger')
    expect(trigger.disabled).toBe(true)
    // Clicking an inert trigger opens nothing.
    fireEvent.click(trigger)
    expect(screen.queryByTestId('composer-settings-popover')).toBeNull()
  })
})
