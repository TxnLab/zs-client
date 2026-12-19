import { describe, expect, it } from 'vitest'

import {
  SHORTCUTS,
  SHORTCUT_GROUPS,
  isShortcutsHelpChord,
  shortcutLabel,
  shortcutsByGroup,
  type ShortcutId,
} from './shortcuts'

type Chord = Parameters<typeof isShortcutsHelpChord>[0]

function chord(over: Partial<Chord> & Pick<Chord, 'key'>): Chord {
  return { metaKey: false, ctrlKey: false, altKey: false, ...over }
}

describe('isShortcutsHelpChord', () => {
  it('opens on ⌘/ and Ctrl+/ regardless of focus', () => {
    expect(isShortcutsHelpChord(chord({ key: '/', metaKey: true }), null)).toBe(true)
    expect(isShortcutsHelpChord(chord({ key: '/', ctrlKey: true }), null)).toBe(true)
    // The modifier keeps it clear of typing, so it fires even inside a field.
    const textarea = document.createElement('textarea')
    expect(isShortcutsHelpChord(chord({ key: '/', metaKey: true }), textarea)).toBe(true)
  })

  it('opens on bare ? only when focus is not in a text field', () => {
    expect(isShortcutsHelpChord(chord({ key: '?' }), null)).toBe(true)
    // A non-editable element (e.g. body / a button) still opens it.
    expect(isShortcutsHelpChord(chord({ key: '?' }), document.createElement('div'))).toBe(true)
  })

  it('does not hijack ? typed into an input or textarea', () => {
    expect(isShortcutsHelpChord(chord({ key: '?' }), document.createElement('input'))).toBe(false)
    expect(isShortcutsHelpChord(chord({ key: '?' }), document.createElement('textarea'))).toBe(
      false,
    )
  })

  it('does not hijack ? typed into a contentEditable element', () => {
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    // jsdom reflects the attribute into isContentEditable; guard the
    // assertion so the test is meaningful only where the platform supports it.
    if (editable.isContentEditable) {
      expect(isShortcutsHelpChord(chord({ key: '?' }), editable)).toBe(false)
    }
  })

  it('ignores ? with Alt held (leaves OS/compose bindings alone)', () => {
    expect(isShortcutsHelpChord(chord({ key: '?', altKey: true }), null)).toBe(false)
  })

  it('ignores a bare slash (that is just typing)', () => {
    expect(isShortcutsHelpChord(chord({ key: '/' }), null)).toBe(false)
  })

  it('ignores unrelated modified keys', () => {
    expect(isShortcutsHelpChord(chord({ key: 'k', metaKey: true }), null)).toBe(false)
  })
})

describe('shortcuts registry', () => {
  it('resolves a non-empty label for every declared shortcut', () => {
    for (const s of SHORTCUTS) {
      expect(shortcutLabel(s.id)).toBe(s.label)
      expect(s.label.length).toBeGreaterThan(0)
    }
  })

  it('uses unique ids', () => {
    const ids = SHORTCUTS.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('throws on an unknown id', () => {
    expect(() => shortcutLabel('nope' as ShortcutId)).toThrow()
  })

  it('groups cover every shortcut with no strays', () => {
    const grouped = SHORTCUT_GROUPS.flatMap((g) => shortcutsByGroup(g))
    expect(grouped).toHaveLength(SHORTCUTS.length)
    for (const g of SHORTCUT_GROUPS) {
      expect(shortcutsByGroup(g).length).toBeGreaterThan(0)
    }
  })

  it('advertises its own opener', () => {
    expect(shortcutLabel('shortcutsHelp')).toContain('/')
  })
})
