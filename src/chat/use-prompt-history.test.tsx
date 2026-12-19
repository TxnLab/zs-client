/* @vitest-environment jsdom */
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { usePromptHistory } from './use-prompt-history'

afterEach(cleanup)

interface HarnessProps {
  prompts: readonly string[]
  initialDraft?: string
  resetKey?: string | null
}

function Harness({ prompts, initialDraft = '', resetKey = 'conv-1' }: HarnessProps) {
  const [draft, setDraft] = useState(initialDraft)
  const ref = useRef<HTMLTextAreaElement | null>(null)
  const { handleArrowKey, resetCycle } = usePromptHistory({
    userPrompts: prompts,
    draft,
    setDraft,
    textareaRef: ref,
    resetKey,
  })
  return (
    <>
      <textarea
        data-testid="ta"
        ref={ref}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          handleArrowKey(e)
        }}
      />
      <button data-testid="reset" onClick={() => resetCycle()}>
        reset
      </button>
    </>
  )
}

function getTextarea(): HTMLTextAreaElement {
  return screen.getByTestId('ta') as HTMLTextAreaElement
}

function setCaret(ta: HTMLTextAreaElement, start: number, end = start) {
  ta.setSelectionRange(start, end)
}

describe('usePromptHistory', () => {
  it('does nothing when there is no history', () => {
    render(<Harness prompts={[]} />)
    const ta = getTextarea()
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('')
  })

  it('Up on empty composer loads most recent prompt with caret at start', () => {
    render(<Harness prompts={['first', 'second', 'third']} />)
    const ta = getTextarea()
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('third')
    expect(ta.selectionStart).toBe(0)
    expect(ta.selectionEnd).toBe(0)
  })

  it('consecutive Up presses cycle backward and stop at the oldest', () => {
    render(<Harness prompts={['first', 'second', 'third']} />)
    const ta = getTextarea()
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('third')
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('second')
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('first')
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('first')
  })

  it('Down walks forward through history and restores empty draft past newest', () => {
    render(<Harness prompts={['first', 'second', 'third']} />)
    const ta = getTextarea()
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('second')
    setCaret(ta, ta.value.length)
    fireEvent.keyDown(ta, { key: 'ArrowDown' })
    expect(ta.value).toBe('third')
    fireEvent.keyDown(ta, { key: 'ArrowDown' })
    expect(ta.value).toBe('')
  })

  it('Down with no active history is a no-op', () => {
    render(<Harness prompts={['only']} initialDraft="typing" />)
    const ta = getTextarea()
    setCaret(ta, ta.value.length)
    fireEvent.keyDown(ta, { key: 'ArrowDown' })
    expect(ta.value).toBe('typing')
  })

  it('Up with a non-empty draft does not recall history', () => {
    render(<Harness prompts={['old']} initialDraft="half-typed" />)
    const ta = getTextarea()
    setCaret(ta, 0)
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('half-typed')
  })

  it('editing a recalled prompt detaches history so Up/Down preserve the edit', () => {
    render(<Harness prompts={['first', 'second']} />)
    const ta = getTextarea()
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('second')
    fireEvent.change(ta, { target: { value: 'second-edited' } })
    setCaret(ta, 0)
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('second-edited')
    setCaret(ta, ta.value.length)
    fireEvent.keyDown(ta, { key: 'ArrowDown' })
    expect(ta.value).toBe('second-edited')
  })

  it('Up does not walk back when caret has been moved below the first line', () => {
    render(<Harness prompts={['older', 'multi\nline']} />)
    const ta = getTextarea()
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('multi\nline')
    setCaret(ta, 'multi\n'.length + 2)
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('multi\nline')
  })

  it('reversing direction at a recalled multi-line prompt cycles in one press', () => {
    render(<Harness prompts={['older', 'multi\nline', 'newest']} />)
    const ta = getTextarea()
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('newest')
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('multi\nline')
    // Caret is at the start boundary (line 1). Reversing with Down must
    // advance history, not just move the caret down to line 2.
    expect(ta.selectionStart).toBe(0)
    fireEvent.keyDown(ta, { key: 'ArrowDown' })
    expect(ta.value).toBe('newest')
  })

  it('Down does not cycle when the caret has been moved above the last line', () => {
    render(<Harness prompts={['old', 'multi\nline\nprompt']} />)
    const ta = getTextarea()
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('multi\nline\nprompt')
    // Move the caret off the boundary onto the first line, then Down
    // navigates within the prompt instead of cycling history.
    setCaret(ta, 2)
    fireEvent.keyDown(ta, { key: 'ArrowDown' })
    expect(ta.value).toBe('multi\nline\nprompt')
  })

  it('does not trigger when a range is selected', () => {
    render(<Harness prompts={['old']} initialDraft="hello" />)
    const ta = getTextarea()
    setCaret(ta, 0, 5)
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('hello')
  })

  it('changing resetKey clears the active history index', () => {
    function SwitchHarness() {
      const [key, setKey] = useState('a')
      return (
        <>
          <Harness prompts={['old-a']} resetKey={key} />
          <button data-testid="switch" onClick={() => setKey('b')}>
            switch
          </button>
        </>
      )
    }
    render(<SwitchHarness />)
    const ta = getTextarea()
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('old-a')
    fireEvent.click(screen.getByTestId('switch'))
    setCaret(ta, ta.value.length)
    // History was reset, so Down is a no-op instead of walking to empty.
    fireEvent.keyDown(ta, { key: 'ArrowDown' })
    expect(ta.value).toBe('old-a')
  })

  it('resetCycle detaches history so Down does not walk back to empty', () => {
    render(<Harness prompts={['old']} />)
    const ta = getTextarea()
    fireEvent.keyDown(ta, { key: 'ArrowUp' })
    expect(ta.value).toBe('old')
    fireEvent.click(screen.getByTestId('reset'))
    setCaret(ta, ta.value.length)
    fireEvent.keyDown(ta, { key: 'ArrowDown' })
    expect(ta.value).toBe('old')
  })
})
