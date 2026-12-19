import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCopyToClipboard } from './use-copy-to-clipboard'

const writeTextMock = vi.fn<(text: string) => Promise<void>>()

describe('useCopyToClipboard', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    writeTextMock.mockReset()
    writeTextMock.mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText: writeTextMock } })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('writes the text, flashes copied, and resets after 1.5s', async () => {
    const { result } = renderHook(() => useCopyToClipboard('ADDR'))
    expect(result.current.copied).toBe(false)

    await act(async () => {
      await result.current.copy()
    })
    expect(writeTextMock).toHaveBeenCalledWith('ADDR')
    expect(result.current.copied).toBe(true)

    act(() => {
      vi.advanceTimersByTime(1500)
    })
    expect(result.current.copied).toBe(false)
  })

  it('a re-copy during the flash restarts the reset window', async () => {
    const { result } = renderHook(() => useCopyToClipboard('ADDR'))
    await act(async () => {
      await result.current.copy()
    })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    await act(async () => {
      await result.current.copy()
    })
    // 1000ms into the SECOND flash — the first copy's timer must not have
    // cleared it at its own 1500ms mark.
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current.copied).toBe(true)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(result.current.copied).toBe(false)
  })

  it('swallows a clipboard failure and never claims copied', async () => {
    writeTextMock.mockRejectedValue(new Error('denied'))
    const { result } = renderHook(() => useCopyToClipboard('ADDR'))
    await act(async () => {
      await result.current.copy()
    })
    expect(result.current.copied).toBe(false)
  })

  it('no-ops on null text', async () => {
    const { result } = renderHook(() => useCopyToClipboard(null))
    await act(async () => {
      await result.current.copy()
    })
    expect(writeTextMock).not.toHaveBeenCalled()
    expect(result.current.copied).toBe(false)
  })
})
