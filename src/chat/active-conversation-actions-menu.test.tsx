import { configureStore } from '@reduxjs/toolkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Provider } from 'react-redux'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { ActiveConversationActionsMenu } from './active-conversation-actions-menu'
import conversationReducer, {
  conversationsAdapter,
  messagesAdapter,
  type ChatMessage,
  type Conversation,
  type ConversationState,
} from '../state/conversation/slice'
import { makeTextMessage } from '../state/conversation/test-helpers'
import { CodecContext } from '../state/provider'
import type { EncryptionCodec } from '../persistence/index'
import { serializableCheck } from '../state/serializable'

const exportConversationAsMarkdownMock = vi.fn(async (..._args: unknown[]) => {})

vi.mock('./export-conversation-markdown', () => ({
  exportConversationAsMarkdown: (...args: unknown[]) => exportConversationAsMarkdownMock(...args),
}))

// Spy on the fork thunk so the corner-menu tests exercise the wiring (correct
// fork point + navigation) without touching IDB — the real thunk is covered by
// forkConversation's own suite in state/conversation/actions.test.ts.
const forkConversationMock = vi.fn(
  (_codec: unknown, _args: { sourceConversationId: string; throughMessageId: string }) => () =>
    Promise.resolve('forked-id'),
)
vi.mock('../state/conversation/actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/conversation/actions')>()
  return {
    ...actual,
    forkConversation: (
      codec: unknown,
      args: { sourceConversationId: string; throughMessageId: string },
    ) => forkConversationMock(codec, args),
  }
})

// jsdom polyfills required by Radix DropdownMenu's pointer-event flow.
beforeEach(() => {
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

const mockCodec: EncryptionCodec = {
  encrypt: async () => new Uint8Array(),
  decrypt: async () => '',
}

function mkConv(overrides: Partial<Conversation> & { id: string }): Conversation {
  return {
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
    ...overrides,
  }
}

function buildState(
  conversations: Conversation[],
  currentId: string | null,
  messages: ChatMessage[] = [],
): ConversationState {
  return {
    conversations: conversationsAdapter.upsertMany(
      conversationsAdapter.getInitialState(),
      conversations,
    ),
    messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), messages),
    currentConversationId: currentId,
    hydrationStatus: 'ready',
    error: null,
    lastActualTokens: null,
    openSettlementWindows: {},
  }
}

async function renderMenu(seed: ConversationState, path = '/chat/c1') {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
    preloadedState: { conversation: seed },
  })
  const rootRoute = createRootRoute({
    component: () => (
      <CodecContext.Provider value={mockCodec}>
        <ActiveConversationActionsMenu />
      </CodecContext.Provider>
    ),
  })
  const chatNewRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/chat/new',
    component: () => null,
  })
  const chatIdRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/chat/$id',
    component: () => null,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([chatNewRoute, chatIdRoute]),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  await router.load()
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>,
    )
  })
  return { ...utils, store, router }
}

function openMenu() {
  const trigger = screen.getByTestId('active-conversation-actions')
  fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' })
  fireEvent.click(trigger)
}

describe('<ActiveConversationActionsMenu>', () => {
  afterEach(() => {
    cleanup()
    exportConversationAsMarkdownMock.mockClear()
    forkConversationMock.mockClear()
  })

  it('renders nothing when the route has no conversation (e.g. /chat/new)', async () => {
    await renderMenu(buildState([mkConv({ id: 'c1', title: 'A' })], null), '/chat/new')
    expect(screen.queryByTestId('active-conversation-actions')).toBeNull()
  })

  it('pins the active conversation', async () => {
    const { store } = await renderMenu(buildState([mkConv({ id: 'c1', title: 'Pin me' })], 'c1'))
    openMenu()
    fireEvent.click(await screen.findByTestId('active-conversation-pin'))
    await waitFor(() =>
      expect(store.getState().conversation.conversations.entities['c1']?.pinnedAt).toBeTruthy(),
    )
  })

  it('offers Unpin for a pinned conversation and clears pinnedAt', async () => {
    const { store } = await renderMenu(
      buildState(
        [mkConv({ id: 'c1', title: 'Pinned', pinnedAt: '2026-04-21T00:00:00.000Z' })],
        'c1',
      ),
    )
    openMenu()
    const item = await screen.findByTestId('active-conversation-pin')
    expect(item.textContent).toContain('Unpin')
    fireEvent.click(item)
    await waitFor(() =>
      expect(store.getState().conversation.conversations.entities['c1']?.pinnedAt).toBeNull(),
    )
  })

  it('renames via the dialog and dispatches conversationRenamed', async () => {
    const { store } = await renderMenu(buildState([mkConv({ id: 'c1', title: 'Old' })], 'c1'))
    openMenu()
    fireEvent.click(await screen.findByTestId('active-conversation-rename'))
    const input = await screen.findByTestId('rename-conversation-input')
    expect((input as HTMLInputElement).value).toBe('Old')
    fireEvent.change(input, { target: { value: '  New name  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(store.getState().conversation.conversations.entities['c1']?.title).toBe('New name'),
    )
  })

  it('exports via the warning dialog', async () => {
    await renderMenu(buildState([mkConv({ id: 'c1', title: 'Export me' })], 'c1'))
    openMenu()
    fireEvent.click(await screen.findByTestId('active-conversation-export'))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(/unencrypted plaintext/i)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Export' }))
    await waitFor(() => expect(exportConversationAsMarkdownMock).toHaveBeenCalledTimes(1))
    expect(exportConversationAsMarkdownMock).toHaveBeenCalledWith(
      mockCodec,
      { id: 'c1', title: 'Export me' },
      { includeImages: false },
    )
  })

  it('deletes the active conversation and navigates to /chat/new', async () => {
    const { store, router } = await renderMenu(
      buildState([mkConv({ id: 'c1', title: 'Delete me' })], 'c1'),
    )
    openMenu()
    fireEvent.click(await screen.findByTestId('active-conversation-delete'))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(/Delete "Delete me"\?/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => {
      expect(store.getState().conversation.conversations.ids).not.toContain('c1')
    })
    await waitFor(() => expect(router.state.location.pathname).toBe('/chat/new'))
  })

  // Cmd-click (macOS) / Ctrl-click (other) bypasses the confirm dialog. Both
  // modifiers are fired so the assertion holds regardless of the UA-derived
  // IS_MAC branch active under jsdom.
  it('Cmd/Ctrl-click on Delete bypasses the dialog and navigates to /chat/new', async () => {
    const { store, router } = await renderMenu(
      buildState([mkConv({ id: 'c1', title: 'Delete me' })], 'c1'),
    )
    openMenu()
    fireEvent.click(await screen.findByTestId('active-conversation-delete'), {
      metaKey: true,
      ctrlKey: true,
    })
    await waitFor(() => {
      expect(store.getState().conversation.conversations.ids).not.toContain('c1')
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await waitFor(() => expect(router.state.location.pathname).toBe('/chat/new'))
  })

  describe('Fork conversation', () => {
    const withAssistant = () =>
      buildState([mkConv({ id: 'c1', title: 'Forkable' })], 'c1', [
        makeTextMessage('user', 'q', { id: 'u1', conversationId: 'c1' }),
        makeTextMessage('assistant', 'a', {
          id: 'a2',
          conversationId: 'c1',
          terminalReason: 'completed-clean',
        }),
      ])

    it('is enabled when the conversation has an assistant message', async () => {
      await renderMenu(withAssistant())
      openMenu()
      const item = await screen.findByTestId('active-conversation-fork')
      expect(item.hasAttribute('data-disabled')).toBe(false)
    })

    it('is disabled when the conversation has no assistant messages', async () => {
      await renderMenu(
        buildState([mkConv({ id: 'c1', title: 'No assistant' })], 'c1', [
          makeTextMessage('user', 'only a question', { id: 'u1', conversationId: 'c1' }),
        ]),
      )
      openMenu()
      const item = await screen.findByTestId('active-conversation-fork')
      expect(item.hasAttribute('data-disabled')).toBe(true)
    })

    it('is disabled while a stream is in flight', async () => {
      await renderMenu(
        buildState([mkConv({ id: 'c1', title: 'Streaming', streamingMessageId: 'a2' })], 'c1', [
          makeTextMessage('user', 'q', { id: 'u1', conversationId: 'c1' }),
          makeTextMessage('assistant', 'a', {
            id: 'a2',
            conversationId: 'c1',
            terminalReason: 'completed-clean',
          }),
        ]),
      )
      openMenu()
      const item = await screen.findByTestId('active-conversation-fork')
      expect(item.hasAttribute('data-disabled')).toBe(true)
    })

    it('forks at the last assistant message and navigates to the fork', async () => {
      const { router } = await renderMenu(withAssistant())
      openMenu()
      fireEvent.click(await screen.findByTestId('active-conversation-fork'))
      await waitFor(() => expect(forkConversationMock).toHaveBeenCalledTimes(1))
      expect(forkConversationMock).toHaveBeenCalledWith(mockCodec, {
        sourceConversationId: 'c1',
        throughMessageId: 'a2',
      })
      await waitFor(() => expect(router.state.location.pathname).toBe('/chat/forked-id'))
    })
  })

  // Desktop hotkeys. Both meta+ctrl are set on each event so the assertions
  // hold regardless of the UA-derived IS_MAC branch under jsdom.
  describe('keyboard shortcuts', () => {
    it('F2 opens the rename dialog', async () => {
      await renderMenu(buildState([mkConv({ id: 'c1', title: 'Old' })], 'c1'))
      fireEvent.keyDown(window, { key: 'F2' })
      expect(await screen.findByTestId('rename-conversation-input')).toBeTruthy()
    })

    it('⌘⇧P pins the active conversation', async () => {
      const { store } = await renderMenu(buildState([mkConv({ id: 'c1', title: 'Pin me' })], 'c1'))
      fireEvent.keyDown(window, { key: 'p', metaKey: true, ctrlKey: true, shiftKey: true })
      await waitFor(() =>
        expect(store.getState().conversation.conversations.entities['c1']?.pinnedAt).toBeTruthy(),
      )
    })

    it('⌘⇧P unpins an already-pinned conversation', async () => {
      const { store } = await renderMenu(
        buildState(
          [mkConv({ id: 'c1', title: 'Pinned', pinnedAt: '2026-04-21T00:00:00.000Z' })],
          'c1',
        ),
      )
      fireEvent.keyDown(window, { key: 'p', metaKey: true, ctrlKey: true, shiftKey: true })
      await waitFor(() =>
        expect(store.getState().conversation.conversations.entities['c1']?.pinnedAt).toBeNull(),
      )
    })

    it('⌘⇧S opens the export warning dialog', async () => {
      await renderMenu(buildState([mkConv({ id: 'c1', title: 'Export me' })], 'c1'))
      fireEvent.keyDown(window, { key: 's', metaKey: true, ctrlKey: true, shiftKey: true })
      const dialog = await screen.findByRole('alertdialog')
      expect(within(dialog).getByText(/unencrypted plaintext/i)).toBeTruthy()
    })

    it('⌘⇧B branches at the last assistant message and navigates', async () => {
      const { router } = await renderMenu(
        buildState([mkConv({ id: 'c1', title: 'Branch me' })], 'c1', [
          makeTextMessage('user', 'q', { id: 'u1', conversationId: 'c1' }),
          makeTextMessage('assistant', 'a', {
            id: 'a2',
            conversationId: 'c1',
            terminalReason: 'completed-clean',
          }),
        ]),
      )
      fireEvent.keyDown(window, { key: 'b', metaKey: true, ctrlKey: true, shiftKey: true })
      await waitFor(() => expect(forkConversationMock).toHaveBeenCalledTimes(1))
      expect(forkConversationMock).toHaveBeenCalledWith(mockCodec, {
        sourceConversationId: 'c1',
        throughMessageId: 'a2',
      })
      await waitFor(() => expect(router.state.location.pathname).toBe('/chat/forked-id'))
    })

    it('⌘⇧B is a no-op when there is no assistant message to branch from', async () => {
      await renderMenu(
        buildState([mkConv({ id: 'c1', title: 'No assistant' })], 'c1', [
          makeTextMessage('user', 'q', { id: 'u1', conversationId: 'c1' }),
        ]),
      )
      fireEvent.keyDown(window, { key: 'b', metaKey: true, ctrlKey: true, shiftKey: true })
      expect(forkConversationMock).not.toHaveBeenCalled()
    })

    it('⌘⌫ opens the delete confirm dialog (does not delete immediately)', async () => {
      const { store } = await renderMenu(
        buildState([mkConv({ id: 'c1', title: 'Delete me' })], 'c1'),
      )
      fireEvent.keyDown(window, { key: 'Backspace', metaKey: true, ctrlKey: true })
      const dialog = await screen.findByRole('alertdialog')
      expect(within(dialog).getByText(/Delete "Delete me"\?/)).toBeTruthy()
      expect(store.getState().conversation.conversations.ids).toContain('c1')
    })

    it('ignores shortcuts while an editable element is focused', async () => {
      const { store } = await renderMenu(buildState([mkConv({ id: 'c1', title: 'Old' })], 'c1'))
      // Open rename so its input takes focus, then a pin chord must be a no-op.
      fireEvent.keyDown(window, { key: 'F2' })
      const input = (await screen.findByTestId('rename-conversation-input')) as HTMLInputElement
      input.focus()
      fireEvent.keyDown(window, { key: 'p', metaKey: true, ctrlKey: true, shiftKey: true })
      expect(store.getState().conversation.conversations.entities['c1']?.pinnedAt).toBeFalsy()
    })
  })
})
