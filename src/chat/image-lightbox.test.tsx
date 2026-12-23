import { configureStore, type Middleware } from '@reduxjs/toolkit'
import { serializableCheck } from '../state/serializable'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Provider } from 'react-redux'

import { setMatchMediaCoarsePointer } from '../test/use-mobile'

import conversationReducer, {
  conversationsAdapter,
  messagesAdapter,
  type ChatMessage,
  type Conversation,
  type ConversationState,
} from '../state/conversation/slice'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { ImageItem, ResponseItem } from '../state/conversation/response-item'

const { mockUniqueModelsRows } = vi.hoisted(() => ({
  mockUniqueModelsRows: { current: [] as unknown[] },
}))

vi.mock('../operators/catalog', async () => {
  const actual =
    await vi.importActual<typeof import('../operators/catalog')>('../operators/catalog')
  return {
    ...actual,
    useUniqueModels: () => ({
      rows: mockUniqueModelsRows.current,
      attestedRows: [],
      isLoading: false,
      hasResolvedOnce: true,
      isProbingOperators: false,
      error: null,
    }),
    useSelectedModel: () => ({
      operator: null,
      modelInfo: null,
      selectedOperatorId: null,
      selectedModelId: null,
      isStale: false,
      hasResolvedOnce: true,
    }),
  }
})

import { AssistantImageThumb, UserAttachments } from './image-lightbox'

function operator(id: bigint, suffix: string) {
  return {
    id,
    ownerAddr: 'A'.padEnd(58, 'A'),
    signingAddr: 'B'.padEnd(58, 'B'),
    signingPubKey: new Uint8Array(32),
    nfdAppId: 0n,
    baseUrl: `http://op${suffix}.example`,
  }
}

function editCapableRow() {
  return {
    modelId: 'flux-edit',
    defaultOperator: operator(7n, 'edit'),
    defaultModelInfo: {
      inputModalities: [],
      outputModalities: ['image'],
      imageRateMicroUsdc: 100_000,
      servesImageGen: true,
      imageEditRateMicroUsdc: 200_000,
      servesImageEdit: true,
      inputUsdPer1m: 0.01,
    },
    defaultReachability: 'ok' as const,
    servingOperators: [],
    weightsMismatch: false,
  }
}

function textOnlyRow() {
  return {
    modelId: 'gpt-4o',
    defaultOperator: operator(1n, 'text'),
    defaultModelInfo: {
      inputModalities: [],
      outputModalities: ['text'],
      inputUsdPer1m: 0.002,
    },
    defaultReachability: 'ok' as const,
    servingOperators: [],
    weightsMismatch: false,
  }
}

function buildStore(opts?: {
  actionLog?: string[]
  capture?: Array<{ type: string; payload: unknown }>
}) {
  const recorder: Middleware = () => (next) => (action) => {
    if (action && typeof action === 'object' && 'type' in (action as Record<string, unknown>)) {
      const a = action as { type: string; payload?: unknown }
      opts?.actionLog?.push(a.type)
      opts?.capture?.push({ type: a.type, payload: a.payload })
    }
    return next(action)
  }
  return configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }).concat(recorder),
    preloadedState: { conversation: buildPreloadedState() },
  })
}

function buildPreloadedState(): ConversationState {
  const conv: Conversation = {
    id: 'conv-1',
    createdAt: '2026-04-21T00:00:00.000Z',
    updatedAt: '2026-04-21T00:00:00.000Z',
    dirty: false,
    title: null,
    systemPrompt: '',
    developerContext: '',
    pinnedAt: null,
    streamingMessageId: null,
    onDevicePhase: null,
    reserveConfirmedAt: null,
    compactionInProgress: false,
    completedSinceLastView: false,
  }
  const userMessage: ChatMessage = {
    id: 'm-user',
    conversationId: 'conv-1',
    role: 'user',
    createdAt: '2026-04-21T00:00:01.000Z',
    terminalReason: null,
    dirty: false,
    items: [{ type: 'text', id: 'm-user-text', text: 'make me a cuttlefish', annotations: [] }],
    microUsdcCharged: null,
    cachedInputCount: null,
    proxyCost: null,
    model: null,
    usageTokens: null,
    contextTokens: null,
    contextWindow: null,
    incompleteReason: null,
    compactedOut: false,
    compactionAnchor: false,
  }
  return {
    conversations: conversationsAdapter.upsertOne(conversationsAdapter.getInitialState(), conv),
    messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), [userMessage]),
    currentConversationId: 'conv-1',
    hydrationStatus: 'ready',
    error: null,
    lastActualTokens: null,
    openSettlementWindows: {},
  }
}

function generatedImage(id = 'img-1'): ImageItem {
  return {
    type: 'image',
    id,
    mime: 'image/png',
    dataUrl: 'data:image/png;base64,Z2Vu',
    source: 'generated',
  }
}

function userAttachedImage(id = 'att-1'): ImageItem {
  return {
    type: 'image',
    id,
    mime: 'image/png',
    dataUrl: 'data:image/png;base64,YXR0',
    source: 'pasted',
  }
}

function renderWithProviders(node: React.ReactNode, store = buildStore()) {
  return render(
    <Provider store={store}>
      <TooltipProvider>{node}</TooltipProvider>
    </Provider>,
  )
}

function openLightbox(testId: string) {
  fireEvent.click(screen.getByTestId(testId))
}

// Radix DropdownMenu opens on pointer down, not click — fireEvent.click
// alone doesn't trigger the open transition in jsdom.
function openMenu(testId: string) {
  const trigger = screen.getByTestId(testId)
  fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' })
  fireEvent.click(trigger)
}

beforeEach(() => {
  mockUniqueModelsRows.current = []
  // jsdom polyfills required by Radix DropdownMenu's pointer-event flow.
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {}
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {}
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setMatchMediaCoarsePointer(false)
})

describe('thumbnail hover overlay', () => {
  describe('generated images (inline toolbar)', () => {
    it('renders an inline Download/Copy/Edit toolbar inside the thumbnail overlay when an edit-capable model exists', () => {
      mockUniqueModelsRows.current = [editCapableRow()]
      renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
      const overlay = screen.getByTestId('image-thumb-overlay')
      const toolbar = within(overlay).getByTestId('image-actions-toolbar')
      expect(toolbar.getAttribute('data-variant')).toBe('thumbnail')
      expect(within(toolbar).getByTestId('lightbox-download')).toBeTruthy()
      expect(within(toolbar).getByTestId('lightbox-copy')).toBeTruthy()
      expect(within(toolbar).getByTestId('lightbox-edit')).toBeTruthy()
      // No dropdown menu trigger on generated thumbnails.
      expect(within(overlay).queryByTestId('image-actions-menu-trigger')).toBeNull()
    })

    it('hides the Edit button on the thumbnail toolbar when no edit-capable model exists', () => {
      mockUniqueModelsRows.current = [textOnlyRow()]
      renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
      const overlay = screen.getByTestId('image-thumb-overlay')
      expect(within(overlay).getByTestId('lightbox-download')).toBeTruthy()
      expect(within(overlay).queryByTestId('lightbox-edit')).toBeNull()
    })

    it('clicking the inline Edit button opens the lightbox already in edit mode', async () => {
      mockUniqueModelsRows.current = [editCapableRow()]
      renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
      const overlay = screen.getByTestId('image-thumb-overlay')
      fireEvent.click(within(overlay).getByTestId('lightbox-edit'))
      // The lightbox edit composer appears directly — no need to click
      // the image first.
      expect(await screen.findByTestId('lightbox-edit-composer')).toBeTruthy()
    })

    it('focuses the composer textarea when opening directly into edit mode', async () => {
      mockUniqueModelsRows.current = [editCapableRow()]
      renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
      const overlay = screen.getByTestId('image-thumb-overlay')
      fireEvent.click(within(overlay).getByTestId('lightbox-edit'))
      const input = await screen.findByTestId('lightbox-edit-input')
      await vi.waitFor(() => expect(document.activeElement).toBe(input))
    })
  })

  describe('user attachments (dropdown menu)', () => {
    it('renders a "more actions" dropdown trigger on the thumbnail overlay (not an inline toolbar)', () => {
      mockUniqueModelsRows.current = [editCapableRow()]
      renderWithProviders(<UserAttachments items={[userAttachedImage()]} />)
      const overlay = screen.getByTestId('image-thumb-overlay')
      expect(within(overlay).getByTestId('image-actions-menu-trigger')).toBeTruthy()
      // No inline toolbar on attached thumbnails.
      expect(within(overlay).queryByTestId('image-actions-toolbar')).toBeNull()
    })

    it('opens a Save/Copy/Edit menu when the dropdown trigger is clicked', async () => {
      mockUniqueModelsRows.current = [editCapableRow()]
      renderWithProviders(<UserAttachments items={[userAttachedImage()]} />)
      openMenu('image-actions-menu-trigger')
      const menu = await screen.findByTestId('image-actions-menu')
      expect(within(menu).getByText('Save image')).toBeTruthy()
      expect(within(menu).getByText('Copy image')).toBeTruthy()
      expect(within(menu).getByText('Edit image')).toBeTruthy()
    })

    it('omits the Edit menu item when no edit-capable model exists', async () => {
      mockUniqueModelsRows.current = [textOnlyRow()]
      renderWithProviders(<UserAttachments items={[userAttachedImage()]} />)
      openMenu('image-actions-menu-trigger')
      const menu = await screen.findByTestId('image-actions-menu')
      expect(within(menu).getByText('Save image')).toBeTruthy()
      expect(within(menu).queryByText('Edit image')).toBeNull()
    })

    // Editing the image would start a separate turn from inside the message's
    // own edit, so the menu keeps only Save and Copy while the message is open.
    it('omits Edit image while the message itself is being edited', async () => {
      mockUniqueModelsRows.current = [editCapableRow()]
      renderWithProviders(<UserAttachments items={[userAttachedImage()]} editing />)
      openMenu('image-actions-menu-trigger')
      const menu = await screen.findByTestId('image-actions-menu')
      expect(within(menu).getByText('Save image')).toBeTruthy()
      expect(within(menu).getByText('Copy image')).toBeTruthy()
      expect(within(menu).queryByText('Edit image')).toBeNull()
    })

    it('selecting Edit from the menu opens the lightbox already in edit mode', async () => {
      mockUniqueModelsRows.current = [editCapableRow()]
      renderWithProviders(<UserAttachments items={[userAttachedImage()]} />)
      openMenu('image-actions-menu-trigger')
      const menu = await screen.findByTestId('image-actions-menu')
      fireEvent.click(within(menu).getByText('Edit image'))
      expect(await screen.findByTestId('lightbox-edit-composer')).toBeTruthy()
    })
  })
})

describe('lightbox view (parity across variants)', () => {
  it('opens the lightbox in view mode with the same Download/Copy/Edit toolbar for generated images', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
    openLightbox('assistant-image-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    expect(within(lightboxActions).getByTestId('lightbox-download')).toBeTruthy()
    expect(within(lightboxActions).getByTestId('lightbox-copy')).toBeTruthy()
    expect(within(lightboxActions).getByTestId('lightbox-edit')).toBeTruthy()
  })

  it('offers no Edit in the lightbox of an attachment whose message is being edited', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    renderWithProviders(<UserAttachments items={[userAttachedImage()]} editing />)
    openLightbox('user-attachment-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    expect(within(lightboxActions).getByTestId('lightbox-download')).toBeTruthy()
    expect(within(lightboxActions).queryByTestId('lightbox-edit')).toBeNull()
  })

  it('opens the lightbox in view mode with the same Download/Copy/Edit toolbar for user attachments', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    renderWithProviders(<UserAttachments items={[userAttachedImage()]} />)
    openLightbox('user-attachment-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    expect(within(lightboxActions).getByTestId('lightbox-download')).toBeTruthy()
    expect(within(lightboxActions).getByTestId('lightbox-copy')).toBeTruthy()
    expect(within(lightboxActions).getByTestId('lightbox-edit')).toBeTruthy()
  })

  it('hides the lightbox Edit button when no edit-capable model exists', async () => {
    mockUniqueModelsRows.current = [textOnlyRow()]
    renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
    openLightbox('assistant-image-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    expect(within(lightboxActions).getByTestId('lightbox-download')).toBeTruthy()
    expect(within(lightboxActions).queryByTestId('lightbox-edit')).toBeNull()
  })

  it('Edit button surfaces a visible "Edit" text label (no tooltip needed)', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
    openLightbox('assistant-image-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    const edit = within(lightboxActions).getByTestId('lightbox-edit')
    // Inline text label on the button itself — not a tooltip.
    expect(edit.textContent).toContain('Edit')
  })

  it('Save (download) button is labelled "Save image"', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
    openLightbox('assistant-image-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    expect(
      within(lightboxActions).getByTestId('lightbox-download').getAttribute('aria-label'),
    ).toBe('Save image')
  })

  it('clicking the backdrop (empty area inside the dialog content) closes the lightbox', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
    openLightbox('assistant-image-thumb-trigger')
    const dialog = await screen.findByTestId('assistant-image-fullscreen')
    // Click directly on the DialogContent root (not on the image or
    // toolbar) — the handler closes the dialog when target === currentTarget.
    fireEvent.click(dialog, { target: dialog })
    await vi.waitFor(() => expect(screen.queryByTestId('assistant-image-fullscreen')).toBeNull())
  })

  it('close button is reachable via testId and has an aria-label', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
    openLightbox('assistant-image-thumb-trigger')
    const close = await screen.findByTestId('lightbox-close')
    expect(close.getAttribute('aria-label')).toBe('Close')
  })
})

describe('Download', () => {
  it('triggers an anchor click with a zs-image-<id8>.<ext> filename', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    const image = generatedImage('abcdef0123456789')
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ blob: async () => blob } as unknown as Response)
    const createObjectURL = vi.fn(() => 'blob:test')
    const revokeObjectURL = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    renderWithProviders(<AssistantImageThumb image={image} />)
    openLightbox('assistant-image-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    fireEvent.click(within(lightboxActions).getByTestId('lightbox-download'))

    await vi.waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1))
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test')
    const anchorEl = clickSpy.mock.instances[0] as unknown as HTMLAnchorElement
    expect(anchorEl.download).toBe('zs-image-abcdef01.png')
    fetchSpy.mockRestore()
  })
})

describe('Copy', () => {
  it('writes a PNG ClipboardItem when the image is already PNG', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      blob: async () => blob,
    } as unknown as Response)
    const writeSpy = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write: writeSpy },
    })
    if (typeof (globalThis as { ClipboardItem?: unknown }).ClipboardItem === 'undefined') {
      class ClipboardItemStub {
        items: Record<string, Blob>
        constructor(items: Record<string, Blob>) {
          this.items = items
        }
      }
      Object.defineProperty(globalThis, 'ClipboardItem', {
        configurable: true,
        value: ClipboardItemStub,
      })
    }

    renderWithProviders(<AssistantImageThumb image={generatedImage()} />)
    openLightbox('assistant-image-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    fireEvent.click(within(lightboxActions).getByTestId('lightbox-copy'))

    await vi.waitFor(() => expect(writeSpy).toHaveBeenCalledTimes(1))
    const arg = writeSpy.mock.calls[0][0] as Array<{ items: Record<string, Blob> }>
    expect(arg).toHaveLength(1)
    expect(arg[0].items['image/png']).toBeInstanceOf(Blob)
  })
})

describe('Edit composer dispatch', () => {
  it('dispatches imageEditFromLightboxRequested with the displayed image as seed (generated image)', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    const capture: Array<{ type: string; payload: unknown }> = []
    const store = buildStore({ capture })

    renderWithProviders(<AssistantImageThumb image={generatedImage('feedbeef00000000')} />, store)
    // Open the lightbox via the image click, then enter edit mode via
    // the in-lightbox toolbar.
    openLightbox('assistant-image-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    fireEvent.click(within(lightboxActions).getByTestId('lightbox-edit'))
    const input = (await screen.findByTestId('lightbox-edit-input')) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'make it nighttime' } })
    fireEvent.click(screen.getByTestId('lightbox-edit-submit'))

    // The composer defers the dispatch one rAF so the lightbox unmounts
    // before the new user message lands — otherwise Radix's close-cleanup
    // races the chat-view's submit-anchor scroll.
    await vi.waitFor(() =>
      expect(
        capture.find((c) => c.type === 'conversation/imageEditFromLightboxRequested'),
      ).toBeDefined(),
    )
    const dispatched = capture.find((c) => c.type === 'conversation/imageEditFromLightboxRequested')
    const payload = dispatched!.payload as {
      conversationId: string
      seed: { id: string; dataUrl: string; mime: string }
      binding: { modelId: string; operatorId: bigint }
      items: ResponseItem[]
    }
    expect(payload.conversationId).toBe('conv-1')
    expect(payload.seed.id).toBe('feedbeef00000000')
    expect(payload.seed.dataUrl).toBe('data:image/png;base64,Z2Vu')
    expect(payload.binding.modelId).toBe('flux-edit')
    expect(payload.binding.operatorId).toBe(7n)
  })

  it('dispatches imageEditFromLightboxRequested with the user-attached image as seed (attached image)', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    const capture: Array<{ type: string; payload: unknown }> = []
    const store = buildStore({ capture })

    renderWithProviders(<UserAttachments items={[userAttachedImage('cafebabe00000000')]} />, store)
    // Use the dropdown menu's Edit item to jump straight into edit mode.
    openMenu('image-actions-menu-trigger')
    const menu = await screen.findByTestId('image-actions-menu')
    fireEvent.click(within(menu).getByText('Edit image'))
    const input = (await screen.findByTestId('lightbox-edit-input')) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'add a dragon' } })
    fireEvent.click(screen.getByTestId('lightbox-edit-submit'))

    await vi.waitFor(() =>
      expect(
        capture.find((c) => c.type === 'conversation/imageEditFromLightboxRequested'),
      ).toBeDefined(),
    )
    const dispatched = capture.find((c) => c.type === 'conversation/imageEditFromLightboxRequested')
    const payload = dispatched!.payload as {
      seed: { id: string; dataUrl: string; mime: string }
      items: ResponseItem[]
    }
    expect(payload.seed.id).toBe('cafebabe00000000')
    expect(payload.seed.dataUrl).toBe('data:image/png;base64,YXR0')
    const text = payload.items.find((it) => it.type === 'text') as
      { type: 'text'; text: string } | undefined
    expect(text?.text).toBe('add a dragon')
  })

  it('Cancel returns to view mode without dispatching', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    const capture: Array<{ type: string; payload: unknown }> = []
    const store = buildStore({ capture })

    renderWithProviders(<AssistantImageThumb image={generatedImage()} />, store)
    openLightbox('assistant-image-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    fireEvent.click(within(lightboxActions).getByTestId('lightbox-edit'))
    expect(await screen.findByTestId('lightbox-edit-composer')).toBeTruthy()
    fireEvent.click(screen.getByTestId('lightbox-edit-cancel'))

    await vi.waitFor(() => expect(screen.queryByTestId('lightbox-edit-composer')).toBeNull())
    expect(screen.getByTestId('lightbox-actions')).toBeTruthy()
    expect(
      capture.find((c) => c.type === 'conversation/imageEditFromLightboxRequested'),
    ).toBeUndefined()
  })

  // Enter gating by pointer coarseness: on coarse-pointer (touch-primary)
  // devices Enter inserts a newline and submission is button-only. See
  // src/lib/is-coarse-pointer.ts. fireEvent.keyDown returns `false` iff a
  // handler called preventDefault().
  it('fine pointer: Enter in the edit prompt dispatches imageEditFromLightboxRequested', async () => {
    mockUniqueModelsRows.current = [editCapableRow()]
    const capture: Array<{ type: string; payload: unknown }> = []
    const store = buildStore({ capture })

    renderWithProviders(<AssistantImageThumb image={generatedImage()} />, store)
    openLightbox('assistant-image-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    fireEvent.click(within(lightboxActions).getByTestId('lightbox-edit'))
    const input = (await screen.findByTestId('lightbox-edit-input')) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'make it nighttime' } })
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false)

    await vi.waitFor(() =>
      expect(
        capture.find((c) => c.type === 'conversation/imageEditFromLightboxRequested'),
      ).toBeDefined(),
    )
  })

  it('coarse pointer: Enter in the edit prompt does not dispatch and the composer stays open', async () => {
    setMatchMediaCoarsePointer(true)
    mockUniqueModelsRows.current = [editCapableRow()]
    const capture: Array<{ type: string; payload: unknown }> = []
    const store = buildStore({ capture })

    renderWithProviders(<AssistantImageThumb image={generatedImage()} />, store)
    openLightbox('assistant-image-thumb-trigger')
    const lightboxActions = await screen.findByTestId('lightbox-actions')
    fireEvent.click(within(lightboxActions).getByTestId('lightbox-edit'))
    const input = (await screen.findByTestId('lightbox-edit-input')) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'make it nighttime' } })
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true)

    // Flush the rAF the submit path would have used before asserting the
    // dispatch never happened.
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })
    expect(
      capture.find((c) => c.type === 'conversation/imageEditFromLightboxRequested'),
    ).toBeUndefined()
    expect(screen.getByTestId('lightbox-edit-composer')).toBeTruthy()
  })
})
