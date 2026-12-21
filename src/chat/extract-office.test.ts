import { describe, expect, it, vi } from 'vitest'

import { syntheticDocx } from '../connectors/folder/test-documents'
import { extractDocxBuffer, plainDocxMarkdown } from './extract-office'

// Under Node, mammoth resolves to its Node entry, which takes `{ buffer }`
// where the browser build (what the app bundles) takes `{ arrayBuffer }`.
// Only the input's form is adapted; the options pass through untouched.
vi.mock('mammoth', async () => {
  const real = (await vi.importActual('mammoth')) as {
    convertToMarkdown: (input: unknown, options?: unknown) => Promise<unknown>
    images: unknown
  }
  return {
    ...real,
    images: real.images,
    convertToMarkdown: (input: { arrayBuffer: ArrayBuffer }, options?: unknown) =>
      real.convertToMarkdown({ buffer: Buffer.from(input.arrayBuffer) }, options),
  }
})

describe('extractDocxBuffer', () => {
  it('keeps headings and paragraphs as Markdown', async () => {
    const out = await extractDocxBuffer(
      await syntheticDocx([{ heading: 'Quarterly plan' }, { text: 'First paragraph.' }]),
    )
    expect(out).toBe('# Quarterly plan\n\nFirst paragraph.')
  })

  it('replaces images with their alt text, never their bytes', async () => {
    const out = await extractDocxBuffer(
      await syntheticDocx([
        { text: 'Before' },
        { image: { alt: 'a revenue\nchart' } },
        { image: {} },
        { text: 'After' },
      ]),
    )
    expect(out).toBe('Before\n\n[image: a revenue chart]\n\n[image]\n\nAfter')
    expect(out).not.toContain('data:')
    expect(out).not.toContain('base64')
    expect(out).not.toContain('zsdocximage')
  })

  it("undoes the Markdown writer's escapes, so text reads as written", async () => {
    const text = 'a\\b `c` *d* _e_ {f} [g] (h) #i +j -k .l !m <n> &o'
    const out = await extractDocxBuffer(await syntheticDocx([{ text }]))
    expect(out).toBe(text)
  })

  it('keeps secrets and phrases in the shape redaction matches', async () => {
    const out = await extractDocxBuffer(
      await syntheticDocx([
        { text: '-----BEGIN RSA PRIVATE KEY-----' },
        { text: 'token sk-proj-Ab3dEf6hIj9kLm2nOp5qRs8t' },
        { numbered: 'abandon' },
        { numbered: 'ability' },
      ]),
    )
    expect(out).toContain('-----BEGIN RSA PRIVATE KEY-----')
    expect(out).toContain('sk-proj-Ab3dEf6hIj9kLm2nOp5qRs8t')
    expect(out).toContain('1. abandon\n2. ability')
  })

  it('does not treat typed image syntax as an image', async () => {
    const text = '![](zsdocximage:0)'
    const out = await extractDocxBuffer(await syntheticDocx([{ image: { alt: 'real' } }, { text }]))
    expect(out).toBe(`[image: real]\n\n${text}`)
  })
})

describe('plainDocxMarkdown', () => {
  it('inverts escapeMarkdown exactly, backslashes included', () => {
    // mammoth doubles every backslash first, then escapes the specials.
    expect(plainDocxMarkdown('a\\\\\\-b \\\\\\\\ c', [])).toBe('a\\-b \\\\ c')
  })

  it('undoes the escapes mammoth 1.13 added for <, > and &', () => {
    expect(plainDocxMarkdown('\\<a\\> \\& b', [])).toBe('<a> & b')
  })

  it('leaves a backslash before any other character alone', () => {
    expect(plainDocxMarkdown('C:\\temp \\n', [])).toBe('C:\\temp \\n')
  })

  it('keeps an alt text to one line, with no brackets that could end the placeholder early', () => {
    expect(plainDocxMarkdown('![](zsdocximage:0)', ['line one\nline two'])).toBe(
      '[image: line one line two]',
    )
    expect(plainDocxMarkdown('![](zsdocximage:0)', ['a]b [c]'])).toBe('[image: ab c]')
    expect(plainDocxMarkdown('![](zsdocximage:0)', ['[]'])).toBe('[image]')
    // Brackets go first, so what they leave is trimmed too.
    expect(plainDocxMarkdown('![](zsdocximage:0)', ['[ ]'])).toBe('[image]')
    expect(plainDocxMarkdown('![](zsdocximage:0)', [' Chart '])).toBe('[image: Chart]')
  })

  it('renders an image whose index has no alt text as [image]', () => {
    expect(plainDocxMarkdown('![](zsdocximage:3)', ['x'])).toBe('[image]')
  })
})
