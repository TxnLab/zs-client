/* @vitest-environment jsdom */
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The SDK takes each word of a phrase exactly as written, so the recovery
// screen's submit is the only place a full-width or capitalized phrase gets
// folded. Pin that the worker receives the folded phrase.
const { loadAuxiliaryFromPhrase } = vi.hoisted(() => ({
  loadAuxiliaryFromPhrase: vi.fn<(phrase: string) => Promise<{ publicKey: Uint8Array }>>(),
}))

vi.mock('../auth/session-provider', () => ({
  useSession: () => ({
    client: { loadAuxiliaryFromPhrase, clearAuxiliary: () => Promise.resolve() },
  }),
}))
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({}) }))
vi.mock('react-redux', () => ({ useDispatch: () => vi.fn() }))

import { useAccountMove } from './use-account-move'

afterEach(cleanup)

// A word as an IME in full-width mode types it.
function fullWidth(ascii: string): string {
  return Array.from(ascii, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join('')
}

describe('useAccountMove submitPhrase', () => {
  it('hands the worker the phrase folded to lower-case ASCII', async () => {
    loadAuxiliaryFromPhrase.mockRejectedValue(new Error('stop here'))
    const { result } = renderHook(() => useAccountMove('phrase'))
    const words = Array.from({ length: 24 }, (_, i) => (i === 23 ? 'art' : 'abandon'))
    act(() => result.current.onWordsChange([fullWidth('Abandon'), ...words.slice(1)]))
    act(() => result.current.submitPhrase())
    await waitFor(() => expect(loadAuxiliaryFromPhrase).toHaveBeenCalledTimes(1))
    expect(loadAuxiliaryFromPhrase).toHaveBeenCalledWith(words.join(' '))
  })
})
