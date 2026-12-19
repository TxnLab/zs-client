import { describe, expect, it } from 'vitest'

import { READ_WINDOW_CHARS, readWindowFor, windowLines } from './read-window.ts'

const lines = ['aaaa', 'bbbb', 'cccc', 'dddd']

describe('windowLines', () => {
  it('shows every requested line when they fit, with no note', () => {
    expect(windowLines(lines, 2, 3, 100, 'x__read')).toEqual({
      text: 'bbbb\ncccc',
      last: 3,
      note: null,
    })
  })

  it('counts each line with its newline: a line that fits exactly is shown', () => {
    // 'aaaa\n' + 'bbbb\n' = 10.
    expect(windowLines(lines, 1, 4, 10, 't').last).toBe(2)
    expect(windowLines(lines, 1, 4, 9, 't').last).toBe(1)
  })

  it('stops before the line that would pass the room, and names the next one', () => {
    expect(windowLines(lines, 1, 4, 10, 'folder__read')).toEqual({
      text: 'aaaa\nbbbb',
      last: 2,
      note:
        '[This is only part of the file: lines 1–2 of 4. Call folder__read with startLine 3 ' +
        'to read the rest, or say in your answer which lines you read.]',
    })
  })

  it('counts the whole file in the note, not just the range', () => {
    expect(windowLines(lines, 2, 3, 5, 't').note).toBe(
      '[This is only part of the file: lines 2–2 of 4. Call t with startLine 3 ' +
        'to read the rest, or say in your answer which lines you read.]',
    )
  })

  it('shows the start of one line longer than the room', () => {
    expect(windowLines(['x'.repeat(50), 'next'], 1, 2, 20, 'drive__read')).toEqual({
      text: 'x'.repeat(20),
      last: 1,
      note:
        '[Line 1 is longer than one read can show; this is its start. ' +
        'Call drive__read with startLine 2 to read on.]',
    })
  })

  it('names no line past the last when the last line is the one cut', () => {
    expect(windowLines(['short', 'y'.repeat(50)], 2, 2, 20, 't').note).toBe(
      '[Line 2, the last, is longer than one read can show; this is its start.]',
    )
  })

  it('has no note when the range ends where the room does', () => {
    expect(windowLines(lines, 1, 2, 10, 't').note).toBeNull()
  })

  it('leaves room under the 12k output cap', () => {
    expect(READ_WINDOW_CHARS).toBe(11_000)
  })
})

describe('readWindowFor', () => {
  it('is today’s window without an allowance, and the allowance less the header’s room', () => {
    expect(readWindowFor(undefined)).toBe(READ_WINDOW_CHARS)
    // The per-call floor gives exactly today's window.
    expect(readWindowFor(12_000)).toBe(READ_WINDOW_CHARS)
    expect(readWindowFor(40_000)).toBe(39_000)
    expect(readWindowFor(500)).toBe(0)
  })
})
