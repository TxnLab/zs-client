import { describe, expect, it } from 'vitest'
import { estimateProjectedTokens, projectContextUsage } from '../../chat/context-window.ts'
import {
  uniqueCallId,
  buildConversationContextSystem,
  defaultDeveloperContext,
  deriveHeuristicTitle,
  documentsWireText,
  extractInlineReasoning,
  extractTextContent,
  extractTitleSentinel,
  demoteUnofferedToolCalls,
  extractAnswerText,
  frameDocument,
  frameToolRecord,
  IMITATED_ANSWER_NOTE,
  IMAGE_HISTORY_NOTE,
  IMAGE_OMITTED_NOTE,
  messagesToWireInput,
  NO_ANSWER_MARKER,
  normalizeGeneratedTitle,
  stripInlineReasoningTags,
  stripTitleSentinel,
  stripToolCallDelimiters,
  todayUtcIso,
  todayUtcLong,
  toolRecordFramingLength,
  toolResultsWireText,
  truncateAtImitatedToolResult,
  type DocumentItem,
  type ImageItem,
  type ReasoningItem,
  type ResponseItem,
  type SliceMessageForWire,
  type TextItem,
  type ToolCallItem,
  type ZsToolCallItem,
} from './response-item.ts'

const text = (text: string, id = 't'): TextItem => ({
  type: 'text',
  id,
  text,
  annotations: [],
})

const image = (over: Partial<ImageItem> = {}): ImageItem => ({
  type: 'image',
  id: over.id ?? 'img1',
  mime: over.mime ?? 'image/png',
  dataUrl:
    over.dataUrl ??
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  ...(over.detail !== undefined ? { detail: over.detail } : {}),
})

const document = (over: Partial<DocumentItem> = {}): DocumentItem => ({
  type: 'document',
  id: over.id ?? 'doc1',
  name: over.name ?? 'report.pdf',
  mime: over.mime ?? 'application/pdf',
  text: over.text ?? 'extracted body',
  bytes: over.bytes ?? 1234,
})

const reasoning = (id = 'r'): ReasoningItem => ({
  type: 'reasoning',
  id,
  text: 'thinking',
})

const toolCall = (id = 'tc'): ToolCallItem => ({
  type: 'tool_call',
  id,
  name: 'search',
  arguments: '{}',
})

const zsToolCall = (id = 'h'): ZsToolCallItem => ({
  type: 'zs_tool_call',
  id,
  callId: 'c1',
  tool: 'zs_web_search',
  status: 'completed',
})

const userMsg = (items: ResponseItem[]): SliceMessageForWire => ({
  role: 'user',
  items,
})

describe('messagesToWireInput', () => {
  it('text-only single message → bare {role, content: string}', () => {
    expect(messagesToWireInput([userMsg([text('hello')])])).toEqual([
      { role: 'user', content: 'hello' },
    ])
  })

  it('text-only multi-message conversation → user strings, assistant output message', () => {
    const out = messagesToWireInput([
      { role: 'user', items: [text('hi')] },
      { role: 'assistant', items: [text('hello back')] },
      { role: 'user', items: [text('thanks')] },
    ])
    // The assistant turn replays as the model's own output message
    // (type:'message' + output_text content) so strict backends accept it;
    // user turns keep the bare-string fast path.
    expect(out).toEqual([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        type: 'message',
        id: 't',
        status: 'completed',
        content: [{ type: 'output_text', text: 'hello back', annotations: [] }],
      },
      { role: 'user', content: 'thanks' },
    ])
  })

  it('a notice assistant turn between two user turns prevents coalescing (funds-block context fix)', () => {
    // Regression: a $0 image block used to DISCARD the assistant slot, leaving
    // two adjacent user turns that coalesce into one — so the model answered
    // both the blocked image prompt AND the next question. Seating the block as
    // a real assistant turn (the notice carries text) keeps the wire alternating.
    const withNotice = messagesToWireInput([
      { role: 'user', items: [text('Generate an image of Mt Fuji')] },
      {
        role: 'assistant',
        items: [text('Image generation requires funds. Text chat stays free.')],
      },
      { role: 'user', items: [text('What is the capital of Germany?')] },
    ])
    expect(withNotice.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])

    // Without the assistant turn, the two user turns collapse into one — the bug.
    const withoutNotice = messagesToWireInput([
      { role: 'user', items: [text('Generate an image of Mt Fuji')] },
      { role: 'user', items: [text('What is the capital of Germany?')] },
    ])
    expect(withoutNotice).toHaveLength(1)
    expect(withoutNotice[0].role).toBe('user')
  })

  it('assistant turn preserves the provider item id and per-part annotations', () => {
    const annotated: TextItem = {
      type: 'text',
      id: 'msg_abc',
      text: 'see source',
      annotations: [{ url: 'https://x', title: 'X', startIndex: 0, endIndex: 3 }],
    }
    const out = messagesToWireInput([{ role: 'assistant', items: [annotated] }])
    expect(out).toEqual([
      {
        role: 'assistant',
        type: 'message',
        id: 'msg_abc',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'see source',
            annotations: [{ url: 'https://x', title: 'X', startIndex: 0, endIndex: 3 }],
          },
        ],
      },
    ])
  })

  it('single ImageItem with text → input_text + input_image, detail defaults to auto', () => {
    const img = image()
    const out = messagesToWireInput([userMsg([text("what's this?"), img])], {
      targetInputModalities: ['text', 'image'],
    })
    expect(out).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: "what's this?" },
          {
            type: 'input_image',
            image_url: img.dataUrl,
            detail: 'auto',
          },
        ],
      },
    ])
  })

  it('explicit detail on ImageItem is carried through verbatim', () => {
    const lo = image({ id: 'lo', detail: 'low' })
    const hi = image({ id: 'hi', detail: 'high' })
    const out = messagesToWireInput([userMsg([lo, hi])], {
      targetInputModalities: ['text', 'image'],
    })
    expect(out[0].content).toEqual([
      { type: 'input_image', image_url: lo.dataUrl, detail: 'low' },
      { type: 'input_image', image_url: hi.dataUrl, detail: 'high' },
    ])
  })

  it('adjacent TextItems concatenate into a single input_text part before the image', () => {
    const img = image()
    const out = messagesToWireInput(
      [userMsg([text('look ', 'a'), text('at ', 'b'), text('this', 'c'), img])],
      { targetInputModalities: ['text', 'image'] },
    )
    expect(out[0].content).toEqual([
      { type: 'input_text', text: 'look at this' },
      { type: 'input_image', image_url: img.dataUrl, detail: 'auto' },
    ])
  })

  it('image-only message (no TextItems) emits no empty input_text part', () => {
    const img = image()
    const out = messagesToWireInput([userMsg([img])], {
      targetInputModalities: ['text', 'image'],
    })
    expect(out[0].content).toEqual([
      { type: 'input_image', image_url: img.dataUrl, detail: 'auto' },
    ])
  })

  it('multiple ImageItems in the same message preserve order', () => {
    const a = image({ id: 'a' })
    const b = image({ id: 'b', mime: 'image/jpeg' })
    const c = image({ id: 'c', mime: 'image/webp' })
    const out = messagesToWireInput([userMsg([a, b, c])], {
      targetInputModalities: ['text', 'image'],
    })
    expect(out[0].content).toEqual([
      { type: 'input_image', image_url: a.dataUrl, detail: 'auto' },
      { type: 'input_image', image_url: b.dataUrl, detail: 'auto' },
      { type: 'input_image', image_url: c.dataUrl, detail: 'auto' },
    ])
  })

  it('document with text → input_text prose part + framed input_text document part', () => {
    const doc = document({ name: 'report.pdf', text: 'hello world' })
    const out = messagesToWireInput([userMsg([text('summarize this'), doc])])
    expect(out[0].content).toEqual([
      { type: 'input_text', text: 'summarize this' },
      { type: 'input_text', text: '<document name="report.pdf">\nhello world\n</document>' },
    ])
  })

  it('document-only message (no TextItems) still rides the parts path, not bare-string', () => {
    const doc = document({ name: 'notes.md', text: '# Notes' })
    const out = messagesToWireInput([userMsg([doc])])
    expect(out[0].content).toEqual([
      { type: 'input_text', text: '<document name="notes.md">\n# Notes\n</document>' },
    ])
  })

  it('document + image in one turn preserve order and map to their respective parts', () => {
    const doc = document({ name: 'a.txt', text: 'body' })
    const img = image()
    const out = messagesToWireInput([userMsg([text('look'), doc, img])], {
      targetInputModalities: ['text', 'image'],
    })
    expect(out[0].content).toEqual([
      { type: 'input_text', text: 'look' },
      { type: 'input_text', text: '<document name="a.txt">\nbody\n</document>' },
      { type: 'input_image', image_url: img.dataUrl, detail: 'auto' },
    ])
  })

  it('extractTextContent stays text-only — documents are excluded so framing never leaks to display', () => {
    const doc = document({ name: 'x.pdf', text: 'secret body' })
    expect(extractTextContent([text('prose'), doc])).toBe('prose')
  })

  it('frameDocument strips quotes from the filename to keep the delimiter well-formed', () => {
    expect(frameDocument(document({ name: 'a"b".pdf', text: 't' }))).toBe(
      '<document name="ab.pdf">\nt\n</document>',
    )
  })

  it('frameDocument names a partial view on the tag; unflagged framing is unchanged', () => {
    expect(frameDocument({ ...document({ name: 'a.csv', text: 't' }), view: 'excerpts' })).toBe(
      '<document name="a.csv" view="excerpts">\nt\n</document>',
    )
    expect(frameDocument({ ...document({ name: 'a.csv', text: 't' }), view: 'reference' })).toBe(
      '<document name="a.csv" view="reference">\nt\n</document>',
    )
    expect(frameDocument(document({ name: 'a.csv', text: 't' }))).toBe(
      '<document name="a.csv">\nt\n</document>',
    )
  })

  it('documentsWireText concatenates framed blocks in order and ignores non-document items', () => {
    const out = documentsWireText([
      text('prose'),
      document({ id: 'd1', name: 'a.txt', text: 'one' }),
      document({ id: 'd2', name: 'b.txt', text: 'two' }),
    ])
    expect(out).toBe(
      '<document name="a.txt">\none\n</document>\n\n<document name="b.txt">\ntwo\n</document>',
    )
  })

  it('mixed-shape conversation: text-only earlier turn + image-bearing later turn coexist', () => {
    const img = image()
    const out = messagesToWireInput(
      [
        { role: 'user', items: [text('first turn')] },
        { role: 'assistant', items: [text('reply')] },
        { role: 'user', items: [text('look:'), img] },
      ],
      { targetInputModalities: ['text', 'image'] },
    )
    expect(out).toEqual([
      { role: 'user', content: 'first turn' },
      {
        role: 'assistant',
        type: 'message',
        id: 't',
        status: 'completed',
        content: [{ type: 'output_text', text: 'reply', annotations: [] }],
      },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'look:' },
          { type: 'input_image', image_url: img.dataUrl, detail: 'auto' },
        ],
      },
    ])
  })

  it('user-turn image + text-only target: bytes suppressed, IMAGE_OMITTED_NOTE marker emitted inline', () => {
    // The tester's failure: a pasted image on a USER turn rode forward to a
    // text-only model (glm-4.5-flash) and hard-rejected (1210). On a target
    // that does not declare image input, the bytes are dropped and an inline
    // text marker keeps the turn coherent — no `input_image` reaches the wire.
    const img = image()
    const out = messagesToWireInput([userMsg([text("what's this?"), img])], {
      targetInputModalities: ['text'],
    })
    expect(out).toEqual([
      {
        role: 'user',
        content: [{ type: 'input_text', text: `what's this?\n${IMAGE_OMITTED_NOTE}` }],
      },
    ])
    expect(JSON.stringify(out)).not.toContain('input_image')
  })

  it('user-turn image-only + text-only target: degrades to a single input_text marker part', () => {
    const img = image()
    const out = messagesToWireInput([userMsg([img])], { targetInputModalities: ['text'] })
    expect(out).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: IMAGE_OMITTED_NOTE }] },
    ])
    expect(JSON.stringify(out)).not.toContain('input_image')
  })

  it('user-turn image + empty/undefined modalities suppress (fail toward suppression)', () => {
    // Same asymmetry as the assistant carry: a false-emit hard-rejects (1210)
    // while a false-suppress is recoverable, so unknown/empty modalities are not
    // a positive declaration and the bytes are dropped.
    const img = image()
    for (const targetInputModalities of [[], undefined]) {
      const out = messagesToWireInput([userMsg([text('see this'), img])], {
        targetInputModalities,
      })
      expect(out).toEqual([
        {
          role: 'user',
          content: [{ type: 'input_text', text: `see this\n${IMAGE_OMITTED_NOTE}` }],
        },
      ])
      expect(JSON.stringify(out)).not.toContain('input_image')
    }
  })

  it('tester repro: pasted image on turn 1 + text follow-up to a text-only target stays alternating, no input_image', () => {
    // The exact diagnostics shape: image/jpeg pasted on the first user turn, an
    // assistant reply, then a plain-text follow-up — all routed to a text-only
    // model. The image bytes are dropped to a marker; roles alternate cleanly.
    const img = image({ id: 'paste1', mime: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,JJJ' })
    const out = messagesToWireInput(
      [
        userMsg([text('look at this photo'), img]),
        { role: 'assistant', items: [text('Nice photo!', 'a1')] },
        userMsg([text('what did I show you?')]),
      ],
      { targetInputModalities: ['text'] },
    )
    expect(out).toEqual([
      {
        role: 'user',
        content: [{ type: 'input_text', text: `look at this photo\n${IMAGE_OMITTED_NOTE}` }],
      },
      {
        role: 'assistant',
        type: 'message',
        id: 'a1',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Nice photo!', annotations: [] }],
      },
      { role: 'user', content: 'what did I show you?' },
    ])
    expect(JSON.stringify(out)).not.toContain('input_image')
    // Strict alternation: user → assistant → user.
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
  })

  it('user-turn image + [text, image] target: bytes ride unchanged (positive declaration)', () => {
    const img = image()
    const out = messagesToWireInput([userMsg([text('describe'), img])], {
      targetInputModalities: ['text', 'image'],
    })
    expect(out).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'describe' },
          { type: 'input_image', image_url: img.dataUrl, detail: 'auto' },
        ],
      },
    ])
  })

  it('no-replay: a docs tool_call on an assistant turn is dropped; only the answer text replays', () => {
    // The zerosignal_docs display item (a `tool_call`) persists on the assistant
    // turn for the UI, but must NOT ride the wire on a later turn — otherwise the
    // retrieval would replay. assistantOutputMessage keeps only text items.
    const out = messagesToWireInput([
      { role: 'user', items: [text('how do I fund with a card?')] },
      { role: 'assistant', items: [toolCall('zerosignal_docs'), text('Use Buy with card.')] },
      { role: 'user', items: [text('thanks')] },
    ])
    expect(out).toEqual([
      { role: 'user', content: 'how do I fund with a card?' },
      {
        role: 'assistant',
        type: 'message',
        id: 'zerosignal_docs',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Use Buy with card.', annotations: [] }],
      },
      { role: 'user', content: 'thanks' },
    ])
  })

  it('output-side items in a user-turn items[] are silently dropped', () => {
    const img = image()
    const out = messagesToWireInput(
      [userMsg([text('q'), reasoning(), toolCall(), zsToolCall(), img])],
      { targetInputModalities: ['text', 'image'] },
    )
    expect(out[0].content).toEqual([
      { type: 'input_text', text: 'q' },
      { type: 'input_image', image_url: img.dataUrl, detail: 'auto' },
    ])
  })

  it("assistant-side image items (source: 'generated') replay as a marker, not their bytes", () => {
    // An assistant turn with a generated image (e.g. from a prior
    // /v1/images/generations) must not feed its data URL back into the
    // next prompt: the model can't see its own past output bytes, and
    // the giant base64 string would blow up token estimation. The image
    // bytes are dropped, but the turn still appears in history as a compact
    // marker (the assistant output-message content can only hold output_text
    // parts) — never as an empty content: [] message.
    const out = messagesToWireInput([
      userMsg([text('draw me a cat')]),
      {
        role: 'assistant',
        items: [image({ id: 'gen1', dataUrl: 'data:image/png;base64,AAAA' })],
      },
      userMsg([text('now make it blue')]),
    ])
    expect(out).toEqual([
      { role: 'user', content: 'draw me a cat' },
      {
        role: 'assistant',
        type: 'message',
        id: 'gen1',
        status: 'completed',
        content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
      },
      { role: 'user', content: 'now make it blue' },
    ])
  })

  it('carryGeneratedImages: replays a generated image as a framed user input_image so a later turn can edit it', () => {
    // Cross-turn editing: the chat path opts in (carryGeneratedImages: true).
    // The image turn emits the assistant `[generated an image]` marker, then the
    // generated image rides forward as a framed user message — the node's
    // zs_image_edit resolves "edit the image we just made" from the latest
    // input_image in input[] (proto/go/tools.LatestResponsesInputImage). The
    // coalesce pass merges the carried note+image into the following user turn so
    // the sequence alternates (no consecutive user roles).
    const out = messagesToWireInput(
      [
        userMsg([text('draw me a cat')]),
        {
          role: 'assistant',
          items: [image({ id: 'gen1', dataUrl: 'data:image/png;base64,AAAA' })],
        },
        userMsg([text('now make it blue')]),
      ],
      // Vision target — positive image-input declaration opts into the carry.
      { carryGeneratedImages: true, targetInputModalities: ['text', 'image'] },
    )
    expect(out).toEqual([
      { role: 'user', content: 'draw me a cat' },
      {
        role: 'assistant',
        type: 'message',
        id: 'gen1',
        status: 'completed',
        content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
      },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
          { type: 'input_text', text: 'now make it blue' },
        ],
      },
    ])
  })

  it('carryGeneratedImages: a turn with text AND an image emits the text output message THEN the framed image', () => {
    const out = messagesToWireInput(
      [
        {
          role: 'assistant',
          items: [
            text('here is your cat', 'tx'),
            image({ id: 'gen1', dataUrl: 'data:image/png;base64,AAAA' }),
          ],
        },
      ],
      { carryGeneratedImages: true, targetInputModalities: ['text', 'image'] },
    )
    expect(out).toEqual([
      {
        role: 'assistant',
        type: 'message',
        id: 'tx',
        status: 'completed',
        content: [{ type: 'output_text', text: 'here is your cat', annotations: [] }],
      },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
        ],
      },
    ])
  })

  it('carryGeneratedImages: multiple images from one turn ride in a single framed message', () => {
    const out = messagesToWireInput(
      [
        {
          role: 'assistant',
          items: [
            image({ id: 'g1', dataUrl: 'data:image/png;base64,AAA' }),
            image({ id: 'g2', dataUrl: 'data:image/png;base64,BBB' }),
          ],
        },
      ],
      { carryGeneratedImages: true, targetInputModalities: ['text', 'image'] },
    )
    expect(out).toEqual([
      {
        role: 'assistant',
        type: 'message',
        id: 'g1',
        status: 'completed',
        content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
      },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
          { type: 'input_image', image_url: 'data:image/png;base64,AAA', detail: 'auto' },
          { type: 'input_image', image_url: 'data:image/png;base64,BBB', detail: 'auto' },
        ],
      },
    ])
  })

  it('carryGeneratedImages: only the most recent image turn carries bytes; earlier image turns keep the marker', () => {
    // The node's zs_image_edit resolves the edit source from the newest
    // input_image, and re-sending every past image would grow cost
    // unboundedly — so only the latest image-producing turn rides forward as
    // bytes. The earlier 'cat' turn stays a compact marker.
    const out = messagesToWireInput(
      [
        userMsg([text('draw a cat')]),
        { role: 'assistant', items: [image({ id: 'cat', dataUrl: 'data:image/png;base64,CAT' })] },
        userMsg([text('now draw a dog')]),
        { role: 'assistant', items: [image({ id: 'dog', dataUrl: 'data:image/png;base64,DOG' })] },
        userMsg([text('make it blue')]),
      ],
      { carryGeneratedImages: true, targetInputModalities: ['text', 'image'] },
    )
    expect(out).toEqual([
      { role: 'user', content: 'draw a cat' },
      {
        role: 'assistant',
        type: 'message',
        id: 'cat',
        status: 'completed',
        content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
      },
      { role: 'user', content: 'now draw a dog' },
      {
        role: 'assistant',
        type: 'message',
        id: 'dog',
        status: 'completed',
        content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
      },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
          { type: 'input_image', image_url: 'data:image/png;base64,DOG', detail: 'auto' },
          { type: 'input_text', text: 'make it blue' },
        ],
      },
    ])
  })

  it('carryGeneratedImages: target declaring text-only input suppresses the byte carry, keeps the marker + IMAGE_HISTORY_NOTE', () => {
    // Real session: a text model with an image tool generated an image, then
    // the user sends a plain-text follow-up. The model's input modalities
    // positively exclude 'image', so inlining the bytes would hard-reject
    // (`messages.content.type is invalid, allowed values: ['text']`). Degrade
    // to the `[generated an image]` marker plus a text-only IMAGE_HISTORY_NOTE
    // so the model keeps the regenerate framing without the rejected bytes.
    const out = messagesToWireInput(
      [
        userMsg([text('draw me a corgi')]),
        {
          role: 'assistant',
          items: [image({ id: 'gen1', dataUrl: 'data:image/png;base64,AAAA' })],
        },
        userMsg([text('give him a hat')]),
      ],
      { carryGeneratedImages: true, targetInputModalities: ['text'] },
    )
    expect(out).toEqual([
      { role: 'user', content: 'draw me a corgi' },
      {
        role: 'assistant',
        type: 'message',
        id: 'gen1',
        status: 'completed',
        content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
      },
      // The text-only IMAGE_HISTORY_NOTE coalesces with the following user turn
      // so the sequence alternates (assistant → single user), which is what the
      // strict per-model chat template requires.
      {
        role: 'user',
        content: [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
          { type: 'input_text', text: 'give him a hat' },
        ],
      },
    ])
    // No input_image part anywhere — the bytes were dropped.
    expect(JSON.stringify(out)).not.toContain('input_image')
  })

  it('carryGeneratedImages: target declaring [text, image] input carries the bytes', () => {
    const out = messagesToWireInput(
      [
        {
          role: 'assistant',
          items: [image({ id: 'gen1', dataUrl: 'data:image/png;base64,AAAA' })],
        },
      ],
      { carryGeneratedImages: true, targetInputModalities: ['text', 'image'] },
    )
    expect(out).toEqual([
      {
        role: 'assistant',
        type: 'message',
        id: 'gen1',
        status: 'completed',
        content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
      },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
        ],
      },
    ])
  })

  it('carryGeneratedImages: empty or undefined input modalities suppress the byte carry (opt-in gate, fails toward suppression)', () => {
    // The carry is opt-in: bytes ride only on a POSITIVE image-input
    // declaration. Unknown/empty/undefined modalities are not a declaration, so
    // they degrade to the marker — a false-carry would hard-reject (1210) on a
    // text-only endpoint (the `glm-5.2` hole) while a false-suppress is
    // recoverable.
    const msgs: SliceMessageForWire[] = [
      {
        role: 'assistant',
        items: [image({ id: 'gen1', dataUrl: 'data:image/png;base64,AAAA' })],
      },
    ]
    const suppressed = [
      {
        role: 'assistant',
        type: 'message',
        id: 'gen1',
        status: 'completed',
        content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
      },
      // Marker + text-only regenerate framing; no input_image bytes.
      { role: 'user', content: IMAGE_HISTORY_NOTE },
    ]
    expect(
      messagesToWireInput(msgs, { carryGeneratedImages: true, targetInputModalities: [] }),
    ).toEqual(suppressed)
    expect(
      messagesToWireInput(msgs, { carryGeneratedImages: true, targetInputModalities: undefined }),
    ).toEqual(suppressed)
    expect(
      JSON.stringify(
        messagesToWireInput(msgs, { carryGeneratedImages: true, targetInputModalities: [] }),
      ),
    ).not.toContain('input_image')
  })

  it('text-less, image-less assistant turns are dropped — never emitted as content: []', () => {
    // A completed assistant turn can carry only display-only items
    // (reasoning / tool_call) or nothing at all (aborted / errored stream
    // that seated the slot but never produced text). None of those replay
    // upstream, so the turn is dropped rather than sent as an empty
    // content: [] output message that strict backends reject. Dropping the
    // assistant turns leaves the surrounding user turns adjacent, so the
    // coalesce pass folds them into one user message — which is exactly the
    // alternation normalization strict per-model templates require (four
    // consecutive user roles would otherwise reject).
    const out = messagesToWireInput([
      userMsg([text('q1')]),
      { role: 'assistant', items: [reasoning()] },
      userMsg([text('q2')]),
      { role: 'assistant', items: [toolCall()] },
      userMsg([text('q3')]),
      { role: 'assistant', items: [] },
      userMsg([text('q4')]),
    ])
    expect(out).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'q1' },
          { type: 'input_text', text: 'q2' },
          { type: 'input_text', text: 'q3' },
          { type: 'input_text', text: 'q4' },
        ],
      },
    ])
    // No empty content: [] assistant message anywhere — the dropped turns
    // never reach the wire.
    expect(out).toHaveLength(1)
  })

  it('mime values pass through (image/png, image/jpeg, image/webp, image/gif)', () => {
    const png = image({ id: '1', mime: 'image/png' })
    const jpg = image({ id: '2', mime: 'image/jpeg' })
    const webp = image({ id: '3', mime: 'image/webp' })
    const gif = image({ id: '4', mime: 'image/gif' })
    // The wire helper only forwards the dataUrl; the mime constraint
    // lives on the type. Confirm all four discriminants compile and the
    // image_url is forwarded verbatim.
    const out = messagesToWireInput([userMsg([png, jpg, webp, gif])], {
      targetInputModalities: ['text', 'image'],
    })
    expect(
      (out[0].content as Array<{ type: string; image_url?: string }>).map((p) => p.image_url),
    ).toEqual([png.dataUrl, jpg.dataUrl, webp.dataUrl, gif.dataUrl])
  })
})

// Regression coverage for the wire role-alternation normalization: a
// generated-image turn followed by a text turn must not emit consecutive `user`
// roles, which strict per-model vLLM chat templates (e.g. medgemma) reject with
// `Conversation roles must alternate (...)`. The fix always emits the assistant
// `[generated an image]` marker on the carry path and coalesces adjacent
// same-role wire messages.
describe('messagesToWireInput role-alternation normalization', () => {
  // Returns true if any two adjacent wire messages share a role.
  const hasConsecutiveSameRole = (out: ReturnType<typeof messagesToWireInput>): boolean =>
    out.some((m, i) => i > 0 && out[i - 1].role === m.role)

  it('text-only target after an image-gen turn → alternates, marker present, note+question merged', () => {
    const out = messagesToWireInput(
      [
        userMsg([text('draw me a corgi')]),
        {
          role: 'assistant',
          items: [image({ id: 'gen1', dataUrl: 'data:image/png;base64,AAAA' })],
        },
        userMsg([text('give him a hat')]),
      ],
      { carryGeneratedImages: true, targetInputModalities: ['text'] },
    )
    expect(hasConsecutiveSameRole(out)).toBe(false)
    expect(out).toEqual([
      { role: 'user', content: 'draw me a corgi' },
      {
        role: 'assistant',
        type: 'message',
        id: 'gen1',
        status: 'completed',
        content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
      },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
          { type: 'input_text', text: 'give him a hat' },
        ],
      },
    ])
  })

  it('vision target after an image-gen turn → marker present, note+input_image+question merged', () => {
    const out = messagesToWireInput(
      [
        userMsg([text('draw me a cat')]),
        {
          role: 'assistant',
          items: [image({ id: 'gen1', dataUrl: 'data:image/png;base64,AAAA' })],
        },
        userMsg([text('now make it blue')]),
      ],
      { carryGeneratedImages: true, targetInputModalities: ['text', 'image'] },
    )
    expect(hasConsecutiveSameRole(out)).toBe(false)
    expect(out).toEqual([
      { role: 'user', content: 'draw me a cat' },
      {
        role: 'assistant',
        type: 'message',
        id: 'gen1',
        status: 'completed',
        content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
      },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
          { type: 'input_text', text: 'now make it blue' },
        ],
      },
    ])
  })

  it('medgemma repro: image-gen then a document/text question → fully alternating', () => {
    const out = messagesToWireInput(
      [
        userMsg([text('draw me a corgi')]),
        {
          role: 'assistant',
          items: [image({ id: 'gen1', dataUrl: 'data:image/png;base64,AAAA' })],
        },
        userMsg([text('summarize this'), document({ name: 'report.pdf', text: 'body text' })]),
      ],
      { carryGeneratedImages: true, targetInputModalities: ['text'] },
    )
    expect(hasConsecutiveSameRole(out)).toBe(false)
    // The carried note and the document/text question collapse into one user
    // turn whose framed `<document>` part survives intact.
    const last = out[out.length - 1]
    expect(last.role).toBe('user')
    expect(last.content).toEqual([
      { type: 'input_text', text: IMAGE_HISTORY_NOTE },
      { type: 'input_text', text: 'summarize this' },
      {
        type: 'input_text',
        text: frameDocument(document({ name: 'report.pdf', text: 'body text' })),
      },
    ])
  })

  it('coalesce is a no-op for an already-alternating text-only conversation', () => {
    const msgs: SliceMessageForWire[] = [
      userMsg([text('hello')]),
      { role: 'assistant', items: [text('hi there', 'a1')] },
      userMsg([text('how are you')]),
      { role: 'assistant', items: [text('great', 'a2')] },
    ]
    const out = messagesToWireInput(msgs)
    expect(hasConsecutiveSameRole(out)).toBe(false)
    // Byte-identical to the pre-coalesce shape: bare strings stay bare strings,
    // assistant turns are untouched.
    expect(out).toEqual([
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        type: 'message',
        id: 'a1',
        status: 'completed',
        content: [{ type: 'output_text', text: 'hi there', annotations: [] }],
      },
      { role: 'user', content: 'how are you' },
      {
        role: 'assistant',
        type: 'message',
        id: 'a2',
        status: 'completed',
        content: [{ type: 'output_text', text: 'great', annotations: [] }],
      },
    ])
  })
})

describe('ambient-fact date seed', () => {
  it('todayUtcLong formats date in long form using UTC', () => {
    // Friday 2026-05-08 at noon UTC.
    const fixed = new Date('2026-05-08T12:00:00Z')
    expect(todayUtcLong(fixed)).toBe('Friday, May 8, 2026')
  })

  it('todayUtcLong respects timeZone: UTC across local DST boundaries', () => {
    // 2026-05-08T23:30:00-04:00 == 2026-05-09T03:30:00Z (Saturday UTC).
    // A naive local-tz formatter would emit "Friday, May 8, 2026"; the
    // UTC-pinned formatter must emit the next day.
    const localLate = new Date('2026-05-08T23:30:00-04:00')
    expect(todayUtcLong(localLate)).toBe('Saturday, May 9, 2026')
  })

  it('todayUtcIso emits YYYY-MM-DD form in UTC', () => {
    const fixed = new Date('2026-05-08T12:00:00Z')
    expect(todayUtcIso(fixed)).toBe('2026-05-08')
  })

  it('todayUtcIso respects timeZone: UTC across local DST boundaries', () => {
    // Same boundary as the long-form test — 2026-05-08T23:30:00-04:00 is
    // 2026-05-09T03:30:00Z, the next UTC day.
    const localLate = new Date('2026-05-08T23:30:00-04:00')
    expect(todayUtcIso(localLate)).toBe('2026-05-09')
  })

  it('defaultDeveloperContext returns the YYYY-MM-DD form for new conversations', () => {
    const fixed = new Date('2026-05-08T12:00:00Z')
    expect(defaultDeveloperContext(fixed)).toBe('2026-05-08')
  })
})

describe('buildConversationContextSystem', () => {
  it('emits date-only when no summary is provided', () => {
    const msg = buildConversationContextSystem({ currentDate: '2026-05-08' })
    expect(msg).toEqual({
      role: 'system',
      content:
        '<conversation_context>\n<current_date>2026-05-08</current_date>\n</conversation_context>',
    })
  })

  it('emits date + summary in fixed section order (current_date first)', () => {
    const msg = buildConversationContextSystem({
      currentDate: '2026-05-08',
      previousConversationSummary: 'rollup of earlier turns',
    })
    expect(msg).toEqual({
      role: 'system',
      content:
        '<conversation_context>\n' +
        '<current_date>2026-05-08</current_date>\n' +
        '<previous_conversation_summary>\n' +
        'rollup of earlier turns\n' +
        '</previous_conversation_summary>\n' +
        '</conversation_context>',
    })
  })

  it('omits the previous_conversation_summary section entirely when summary is absent (no empty tag pair)', () => {
    const msg = buildConversationContextSystem({
      currentDate: '2026-05-08',
      previousConversationSummary: '',
    })
    expect(msg?.content).not.toMatch(/previous_conversation_summary/)
  })

  it('omits the current_date section entirely when date is absent (defensive)', () => {
    const msg = buildConversationContextSystem({
      previousConversationSummary: 'rollup',
    })
    expect(msg?.content).not.toMatch(/current_date/)
    expect(msg?.content).toMatch(/<previous_conversation_summary>/)
  })

  it('returns null when both sections are empty (no system message at all)', () => {
    expect(buildConversationContextSystem({})).toBeNull()
    expect(
      buildConversationContextSystem({
        currentDate: '',
        previousConversationSummary: '',
      }),
    ).toBeNull()
  })

  it('trims whitespace from inputs (a date string with surrounding spaces still composes cleanly)', () => {
    const msg = buildConversationContextSystem({
      currentDate: '  2026-05-08  ',
      previousConversationSummary: '  rollup  ',
    })
    expect(msg?.content).toContain('<current_date>2026-05-08</current_date>')
    expect(msg?.content).toContain('>\nrollup\n<')
  })

  it('appends the title_instruction block only when includeTitleInstruction is set', () => {
    const without = buildConversationContextSystem({ currentDate: '2026-05-08' })
    expect(without?.content).not.toMatch(/title_instruction/)

    const withInstr = buildConversationContextSystem({
      currentDate: '2026-05-08',
      includeTitleInstruction: true,
    })
    const body = typeof withInstr?.content === 'string' ? withInstr.content : ''
    expect(body).toMatch(/<title_instruction>/)
    expect(body).toContain('<<<ZS_TITLE:')
    // The context block still leads; the instruction is a sibling after it.
    expect(body.indexOf('<conversation_context>')).toBeLessThan(body.indexOf('<title_instruction>'))
  })

  it('still returns a message carrying the instruction when date and summary are empty', () => {
    const msg = buildConversationContextSystem({ includeTitleInstruction: true })
    expect(msg).not.toBeNull()
    expect(msg?.content).toMatch(/<title_instruction>/)
    expect(msg?.content).not.toMatch(/conversation_context/)
  })

  it('emits all four sections in most-stable-first order (platform → active_model → current_date → summary)', () => {
    const msg = buildConversationContextSystem({
      platform: '<zerosignal_platform>P</zerosignal_platform>',
      activeModel: '<active_model>M</active_model>',
      currentDate: '2026-05-08',
      previousConversationSummary: 'rollup',
    })
    expect(msg).toEqual({
      role: 'system',
      content:
        '<conversation_context>\n' +
        '<zerosignal_platform>P</zerosignal_platform>\n' +
        '<active_model>M</active_model>\n' +
        '<current_date>2026-05-08</current_date>\n' +
        '<previous_conversation_summary>\n' +
        'rollup\n' +
        '</previous_conversation_summary>\n' +
        '</conversation_context>',
    })
  })

  it('places platform before active_model before current_date (byte order)', () => {
    const msg = buildConversationContextSystem({
      platform: '<zerosignal_platform>P</zerosignal_platform>',
      activeModel: '<active_model>M</active_model>',
      currentDate: '2026-05-08',
    })
    const body = typeof msg?.content === 'string' ? msg.content : ''
    expect(body.indexOf('<zerosignal_platform>')).toBeLessThan(body.indexOf('<active_model>'))
    expect(body.indexOf('<active_model>')).toBeLessThan(body.indexOf('<current_date>'))
  })

  it('omits active_model when absent but keeps platform (unconditional-platform chat path)', () => {
    const msg = buildConversationContextSystem({
      platform: '<zerosignal_platform>P</zerosignal_platform>',
      activeModel: null,
      currentDate: '2026-05-08',
    })
    const body = typeof msg?.content === 'string' ? msg.content : ''
    expect(body).toMatch(/<zerosignal_platform>/)
    expect(body).not.toMatch(/active_model/)
    expect(body).toMatch(/<current_date>/)
  })

  it('emits a system message from the platform section alone (fresh conversation, no date)', () => {
    const msg = buildConversationContextSystem({
      platform: '<zerosignal_platform>P</zerosignal_platform>',
    })
    expect(msg).not.toBeNull()
    expect(msg?.content).toBe(
      '<conversation_context>\n<zerosignal_platform>P</zerosignal_platform>\n</conversation_context>',
    )
  })

  it('places user_instructions between active_model and current_date (five-section order)', () => {
    const msg = buildConversationContextSystem({
      platform: '<zerosignal_platform>P</zerosignal_platform>',
      activeModel: '<active_model>M</active_model>',
      userInstructions: 'Be concise.',
      currentDate: '2026-05-08',
      previousConversationSummary: 'rollup',
    })
    expect(msg).toEqual({
      role: 'system',
      content:
        '<conversation_context>\n' +
        '<zerosignal_platform>P</zerosignal_platform>\n' +
        '<active_model>M</active_model>\n' +
        '<user_instructions>\n' +
        'Be concise.\n' +
        '</user_instructions>\n' +
        '<current_date>2026-05-08</current_date>\n' +
        '<previous_conversation_summary>\n' +
        'rollup\n' +
        '</previous_conversation_summary>\n' +
        '</conversation_context>',
    })
  })

  it('places docs_context last — after previous_conversation_summary (least-stable section)', () => {
    const msg = buildConversationContextSystem({
      platform: '<zerosignal_platform>P</zerosignal_platform>',
      currentDate: '2026-05-08',
      previousConversationSummary: 'rollup',
      docsContext: '<zerosignal_docs_context>\nexcerpt\n</zerosignal_docs_context>',
    })
    expect(msg).toEqual({
      role: 'system',
      content:
        '<conversation_context>\n' +
        '<zerosignal_platform>P</zerosignal_platform>\n' +
        '<current_date>2026-05-08</current_date>\n' +
        '<previous_conversation_summary>\n' +
        'rollup\n' +
        '</previous_conversation_summary>\n' +
        '<zerosignal_docs_context>\n' +
        'excerpt\n' +
        '</zerosignal_docs_context>\n' +
        '</conversation_context>',
    })
  })

  it('omits docs_context entirely when null/empty (byte-identical to no injection)', () => {
    const base = {
      platform: '<zerosignal_platform>P</zerosignal_platform>',
      currentDate: '2026-05-08',
    }
    const withNull = buildConversationContextSystem({ ...base, docsContext: null })
    const withEmpty = buildConversationContextSystem({ ...base, docsContext: '   ' })
    const without = buildConversationContextSystem(base)
    expect(withNull).toEqual(without)
    expect(withEmpty).toEqual(without)
    expect(withNull?.content).not.toMatch(/zerosignal_docs_context/)
  })

  it('emits a system message from the docs_context section alone', () => {
    const msg = buildConversationContextSystem({
      docsContext: '<zerosignal_docs_context>\nexcerpt\n</zerosignal_docs_context>',
    })
    expect(msg?.content).toBe(
      '<conversation_context>\n' +
        '<zerosignal_docs_context>\n' +
        'excerpt\n' +
        '</zerosignal_docs_context>\n' +
        '</conversation_context>',
    )
  })

  it('orders active_model < user_instructions < current_date (byte order)', () => {
    const msg = buildConversationContextSystem({
      activeModel: '<active_model>M</active_model>',
      userInstructions: 'x',
      currentDate: '2026-05-08',
    })
    const body = typeof msg?.content === 'string' ? msg.content : ''
    expect(body.indexOf('<active_model>')).toBeLessThan(body.indexOf('<user_instructions>'))
    expect(body.indexOf('<user_instructions>')).toBeLessThan(body.indexOf('<current_date>'))
  })

  it('omits user_instructions entirely when empty/whitespace (opt-in, no empty tag pair)', () => {
    expect(
      buildConversationContextSystem({ currentDate: '2026-05-08', userInstructions: '' })?.content,
    ).not.toMatch(/user_instructions/)
    expect(
      buildConversationContextSystem({ currentDate: '2026-05-08', userInstructions: '   ' })
        ?.content,
    ).not.toMatch(/user_instructions/)
  })

  it('emits user_instructions from that section alone (summariser inclusion shape)', () => {
    const msg = buildConversationContextSystem({
      currentDate: '2026-05-08',
      userInstructions: 'You are a terse assistant.',
    })
    expect(msg?.content).toBe(
      '<conversation_context>\n' +
        '<user_instructions>\n' +
        'You are a terse assistant.\n' +
        '</user_instructions>\n' +
        '<current_date>2026-05-08</current_date>\n' +
        '</conversation_context>',
    )
  })

  it('carries whatever effective value the caller resolved (override replaces global at the call site)', () => {
    // The section is value-agnostic: the caller passes the already-resolved
    // effective prompt (override else global). This asserts the section renders
    // exactly the string it is given, with no concatenation.
    const msg = buildConversationContextSystem({ userInstructions: 'OVERRIDE ONLY' })
    expect(msg?.content).toContain('<user_instructions>\nOVERRIDE ONLY\n</user_instructions>')
    expect(msg?.content).not.toContain('GLOBAL')
  })
})

describe('deriveHeuristicTitle', () => {
  const text = (t: string): TextItem => ({ type: 'text', id: 't', text: t, annotations: [] })

  it('truncates to 40 chars', () => {
    expect(deriveHeuristicTitle([text('x'.repeat(60))])).toBe('x'.repeat(40))
  })

  it('trims surrounding whitespace after truncation', () => {
    expect(deriveHeuristicTitle([text('  hello world  ')])).toBe('hello world')
  })

  it('returns null for whitespace-only / empty content', () => {
    expect(deriveHeuristicTitle([text('     ')])).toBeNull()
    expect(deriveHeuristicTitle([])).toBeNull()
  })
})

describe('extractTitleSentinel', () => {
  it('extracts a well-formed trailing sentinel and returns the reply without it', () => {
    const out = extractTitleSentinel('Here is your answer.\n<<<ZS_TITLE: Weather in Paris>>>')
    expect(out).toEqual({ title: 'Weather in Paris', rest: 'Here is your answer.' })
  })

  it('tolerates trailing whitespace/newlines after the sentinel', () => {
    const out = extractTitleSentinel('Reply body\n<<<ZS_TITLE: A Title>>>\n\n  ')
    expect(out?.title).toBe('A Title')
    expect(out?.rest).toBe('Reply body')
  })

  it('returns null when no sentinel is present', () => {
    expect(extractTitleSentinel('just a normal reply with no marker')).toBeNull()
  })

  it('returns null for a malformed / empty sentinel', () => {
    expect(extractTitleSentinel('reply\n<<<ZS_TITLE: >>>')).toBeNull()
    expect(extractTitleSentinel('reply\n<<<ZS_TITLE incomplete')).toBeNull()
  })

  it('recovers a title when the closing >>> is missing (model dropped the closer)', () => {
    // Regression for the reported leak: the model emitted the opener + title but
    // never closed the sentinel, so the raw marker reached the UI.
    expect(extractTitleSentinel('reply\n<<<ZS_TITLE: A Title')).toEqual({
      title: 'A Title',
      rest: 'reply',
    })
    expect(extractTitleSentinel('Body.\n<<<ZS_TITLE: Chimney Repointing Touch-Up Costs')).toEqual({
      title: 'Chimney Repointing Touch-Up Costs',
      rest: 'Body.',
    })
  })

  it('recovers a title with a partial closer (>> or >)', () => {
    expect(extractTitleSentinel('reply\n<<<ZS_TITLE: A Title>>')?.title).toBe('A Title')
    expect(extractTitleSentinel('reply\n<<<ZS_TITLE: A Title>')?.title).toBe('A Title')
  })

  it('still rejects an empty title whether or not the closer is present', () => {
    expect(extractTitleSentinel('reply\n<<<ZS_TITLE:')).toBeNull()
    expect(extractTitleSentinel('reply\n<<<ZS_TITLE: ')).toBeNull()
  })

  it('only matches at end-of-string (a sentinel mid-reply is ignored)', () => {
    expect(extractTitleSentinel('<<<ZS_TITLE: Early>>>\nmore text after')).toBeNull()
    // Unclosed mid-reply must also stay ignored: trailing prose after a newline
    // blocks the end anchor, so the lenient closer cannot over-match here.
    expect(extractTitleSentinel('<<<ZS_TITLE: Early\nmore text after')).toBeNull()
  })
})

describe('extractTitleSentinel (lenient, first-turn recovery)', () => {
  it('matches the strict result for a well-formed sentinel', () => {
    expect(
      extractTitleSentinel('Here is your answer.\n<<<ZS_TITLE: Weather in Paris>>>', {
        lenient: true,
      }),
    ).toEqual({ title: 'Weather in Paris', rest: 'Here is your answer.' })
  })

  it('recovers a well-formed sentinel followed by trailing junk (glm-5.2 case)', () => {
    // The model closed the sentinel correctly but hallucinated a tool-results
    // block after it, so it was no longer the final line and leaked whole.
    const leaked =
      'Want me explain more? Me help.\n\n<<<ZS_TITLE: What is ZeroSignal and payment>>>\n\n<function_results>*\n</function_results>'
    expect(extractTitleSentinel(leaked, { lenient: true })).toEqual({
      title: 'What is ZeroSignal and payment',
      rest: 'Want me explain more? Me help.',
    })
    // Strict (always-on display path) leaves it — it is not end-anchored.
    expect(extractTitleSentinel(leaked)).toBeNull()
  })

  it('recovers a label-less bare sentinel (Qwen fine-tune case)', () => {
    const leaked = 'To generate an image, use the model picker.\n\n<<<Generate calico cat image>>>'
    expect(extractTitleSentinel(leaked, { lenient: true })).toEqual({
      title: 'Generate calico cat image',
      rest: 'To generate an image, use the model picker.',
    })
    // Strict never matches the label-less form.
    expect(extractTitleSentinel(leaked)).toBeNull()
  })

  it('strips from the LAST label occurrence to end-of-string', () => {
    const out = extractTitleSentinel(
      'The token <<<ZS_TITLE: is internal.\nReply body\n<<<ZS_TITLE: Real Title>>>',
      { lenient: true },
    )
    expect(out?.title).toBe('Real Title')
    expect(out?.rest).toBe('The token <<<ZS_TITLE: is internal.\nReply body')
  })

  it('does not treat an empty labeled sentinel as a bare one', () => {
    // `<<<ZS_TITLE: >>>` must not fall through and match the bare regex with
    // title "ZS_TITLE:" — the label guard blocks that.
    expect(extractTitleSentinel('reply\n<<<ZS_TITLE: >>>', { lenient: true })).toBeNull()
    expect(extractTitleSentinel('reply\n<<<ZS_TITLE:', { lenient: true })).toBeNull()
  })

  it('does not match git-conflict markers or 4+ brackets as a bare sentinel', () => {
    expect(extractTitleSentinel('a\n<<<<<<< HEAD', { lenient: true })).toBeNull()
    expect(extractTitleSentinel('a\n<<<<not a title>>>>', { lenient: true })).toBeNull()
  })

  it('does not match an over-long bare bracket block', () => {
    const long = `reply\n<<<${'x'.repeat(90)}>>>`
    expect(extractTitleSentinel(long, { lenient: true })).toBeNull()
  })
})

describe('normalizeGeneratedTitle', () => {
  it('strips surrounding quotes and a trailing period', () => {
    expect(normalizeGeneratedTitle('"My Conversation".')).toBe('My Conversation')
    expect(normalizeGeneratedTitle('“Curly Quoted”')).toBe('Curly Quoted')
  })

  it('caps at ~60 chars', () => {
    expect(normalizeGeneratedTitle('y'.repeat(80))).toBe('y'.repeat(60))
  })

  it('returns null when nothing survives', () => {
    expect(normalizeGeneratedTitle('   ')).toBeNull()
    expect(normalizeGeneratedTitle('""')).toBeNull()
  })
})

describe('stripTitleSentinel', () => {
  it('removes a complete trailing sentinel', () => {
    expect(stripTitleSentinel('Body text\n<<<ZS_TITLE: A Title>>>')).toBe('Body text')
  })

  it('suppresses a partial in-flight opener (>= 3 angle brackets) at end-of-string', () => {
    expect(stripTitleSentinel('Body text\n<<<ZS_TIT')).toBe('Body text\n')
    expect(stripTitleSentinel('Body text\n<<<')).toBe('Body text\n')
  })

  it('hides an unterminated trailing sentinel (title streamed, closer missing)', () => {
    // Once the title text follows the colon it is no longer a prefix of the
    // opener, so the partial-opener suppressor cannot catch it — the relaxed
    // closer in extractTitleSentinel does, preventing the title from flashing.
    expect(stripTitleSentinel('Body text\n<<<ZS_TITLE: A Title')).toBe('Body text')
  })

  it('does not clobber ordinary prose ending in one or two angle brackets', () => {
    expect(stripTitleSentinel('5 <')).toBe('5 <')
    expect(stripTitleSentinel('a <<')).toBe('a <<')
    expect(stripTitleSentinel('no markers here')).toBe('no markers here')
  })
})

describe('stripInlineReasoningTags', () => {
  it('returns text unchanged when there is no inline reasoning tag', () => {
    expect(stripInlineReasoningTags('hello world')).toBe('hello world')
    expect(stripInlineReasoningTags('')).toBe('')
  })

  it('removes a closed <thought>…</thought> block and trailing whitespace', () => {
    // The captured Gemma leak: a full `<thought>…</thought>` precedes the
    // actual reply text. Strip should leave only the visible reply.
    const leaked =
      '<thought>\nThe user wants an image. Plan: call zs_image_generation.\n</thought>Finally, a goddamn request with some actual personality.'
    expect(stripInlineReasoningTags(leaked)).toBe(
      'Finally, a goddamn request with some actual personality.',
    )
  })

  it('removes <think>…</think> (Qwen / DeepSeek-R1) and <thinking>…</thinking> (older Claude) variants too', () => {
    expect(stripInlineReasoningTags('<think>scratchpad</think>visible')).toBe('visible')
    expect(stripInlineReasoningTags('<thinking>scratchpad</thinking>visible')).toBe('visible')
  })

  it('matches tags case-insensitively', () => {
    expect(stripInlineReasoningTags('<Thought>X</Thought>visible')).toBe('visible')
    expect(stripInlineReasoningTags('<THINK>X</THINK>visible')).toBe('visible')
  })

  it('hides text from an unclosed open tag to end (streaming partial)', () => {
    // Mid-stream the model has emitted `<thought>` but no `</thought>` yet.
    // The strip must hide everything from the open tag so the in-flight
    // scratchpad never flashes on screen.
    expect(stripInlineReasoningTags('intro <thought>partial scratch')).toBe('intro ')
    // The same applies when the open tag is the very first thing emitted.
    expect(stripInlineReasoningTags('<thought>partial')).toBe('')
  })

  it('strips multiple closed blocks in one string', () => {
    expect(stripInlineReasoningTags('<thought>a</thought>visible <think>b</think>more')).toBe(
      'visible more',
    )
  })

  it('preserves recognized tags inside fenced code blocks (documentation example)', () => {
    // A code fence demonstrating the tag literal should NOT be stripped —
    // the user is showing the leak, not exhibiting it. Code-span skipping
    // mirrors the same protection citation rewriting has.
    const text = 'See this example:\n```xml\n<thought>not real scratchpad</thought>\n```\nafter'
    expect(stripInlineReasoningTags(text)).toBe(text)
  })

  it('preserves recognized tags inside inline code spans', () => {
    const text = 'Use `<thought>literal</thought>` in your prompt.'
    expect(stripInlineReasoningTags(text)).toBe(text)
  })

  it('is idempotent — re-stripping already-stripped text is a no-op', () => {
    const once = stripInlineReasoningTags('<thought>x</thought>visible')
    expect(stripInlineReasoningTags(once)).toBe(once)
  })
})

describe('stripToolCallDelimiters', () => {
  // DeepSeek native tool-call template control tokens. The delimiters use
  // U+FF5C (fullwidth vertical line) and U+2581 (lower one eighth block), so
  // build them from escapes rather than pasted glyphs to keep the codepoints
  // unambiguous in source.
  const OPEN = '<｜tool▁calls▁begin｜>'
  const CLOSE = '<｜tool▁calls▁end｜>'
  const CALL_OPEN = '<｜tool▁call▁begin｜>'
  const SEP = '<｜tool▁sep｜>'
  const CALL_CLOSE = '<｜tool▁call▁end｜>'

  it('returns text unchanged when there are no delimiters', () => {
    expect(stripToolCallDelimiters('Just a normal answer.')).toBe('Just a normal answer.')
    expect(stripToolCallDelimiters('')).toBe('')
  })

  it('removes a full closed tool-call block, keeping the prose before it', () => {
    const leaked =
      'Let me look that up.' +
      OPEN +
      CALL_OPEN +
      'function' +
      SEP +
      'zs_web_search' +
      CALL_CLOSE +
      CLOSE
    expect(stripToolCallDelimiters(leaked)).toBe('Let me look that up.')
  })

  it('removes the block including the fenced JSON args (fence not protected)', () => {
    // The captured DeepSeek-R1 leak: the operator parsed the tool call but left
    // the raw delimiter span — with the args in a ``` fence — in the text
    // channel. The whole span must go, fence and all.
    const leaked =
      "I'll check the latest information on Micron stock for you. One moment." +
      OPEN +
      CALL_OPEN +
      'function' +
      SEP +
      'zs_web_search\n' +
      '```json\n{"query": "Micron MU stock $975 short-term outlook", "max_results": 5}\n```\n' +
      CALL_CLOSE +
      CLOSE
    expect(stripToolCallDelimiters(leaked)).toBe(
      "I'll check the latest information on Micron stock for you. One moment.",
    )
  })

  it('hides an unclosed opener to end (streaming partial)', () => {
    // Mid-stream the opener has arrived but the closer has not. Everything from
    // the opener must be hidden so the raw tokens / partial args never flash.
    const streaming = 'One moment.' + OPEN + CALL_OPEN + 'function' + SEP + 'zs_web'
    expect(stripToolCallDelimiters(streaming)).toBe('One moment.')
  })

  it('tolerates the inner markers being absent', () => {
    expect(stripToolCallDelimiters('Hi.' + OPEN + 'noise' + CLOSE)).toBe('Hi.')
  })

  it('strips multiple closed blocks in one string', () => {
    expect(stripToolCallDelimiters('a' + OPEN + '1' + CLOSE + 'b' + OPEN + '2' + CLOSE)).toBe('ab')
  })

  it('is idempotent — re-stripping already-stripped text is a no-op', () => {
    const once = stripToolCallDelimiters('Answer.' + OPEN + CALL_CLOSE + CLOSE)
    expect(stripToolCallDelimiters(once)).toBe(once)
  })
})

describe('extractInlineReasoning', () => {
  it('returns empty when there is no inline reasoning', () => {
    expect(extractInlineReasoning('')).toBe('')
    expect(extractInlineReasoning('just a plain answer')).toBe('')
  })

  it('extracts an UNCLOSED trailing <think> to end-of-string (the glm-5.2 case)', () => {
    // A reasoning model spends its whole output budget inside a `<think>` and
    // hits the token cap before closing it — the strip renders '' (blank
    // bubble), so this must surface the thinking. Complement of the strip's
    // unclosed-tag cut.
    expect(extractInlineReasoning('<think>reasoning that never finished')).toBe(
      'reasoning that never finished',
    )
    expect(stripInlineReasoningTags('<think>reasoning that never finished')).toBe('')
  })

  it('extracts the inner text of a closed block with no visible remainder', () => {
    expect(extractInlineReasoning('<thought>all thought, no answer</thought>')).toBe(
      'all thought, no answer',
    )
  })

  it('matches tags case-insensitively', () => {
    expect(extractInlineReasoning('<THINK>x')).toBe('x')
    expect(extractInlineReasoning('<Thinking>y</Thinking>')).toBe('y')
  })

  it('joins multiple reasoning segments (closed blocks + a trailing open)', () => {
    expect(extractInlineReasoning('<think>a</think>mid<think>b')).toBe('a\n\nb')
  })

  it('does not treat a reasoning tag inside a code span as reasoning', () => {
    expect(extractInlineReasoning('Use `<think>literal</think>` in your prompt.')).toBe('')
  })
})

describe('extractTextContent inline-reasoning hygiene', () => {
  it('strips <thought> leaks per-item before joining', () => {
    const items: ResponseItem[] = [
      {
        type: 'text',
        id: 't1',
        text: '<thought>plan</thought>Hold your horses, let me conjure up your little furry overlord.',
        annotations: [],
      },
      {
        type: 'text',
        id: 't2',
        text: '<thought>second think</thought>Look at that little goddamn legend.',
        annotations: [],
      },
    ]
    expect(extractTextContent(items)).toBe(
      'Hold your horses, let me conjure up your little furry overlord.\n\nLook at that little goddamn legend.',
    )
  })

  it('returns empty when every TextItem is purely a (still-streaming) open `<thought>`', () => {
    // During the first token of a Gemma leak, the only text streamed is
    // `<thought>` itself. extractTextContent should resolve to '' so the
    // upstream `isPending` derivation can keep showing the pending
    // indicator instead of an empty rendered block.
    const items: ResponseItem[] = [{ type: 'text', id: 't1', text: '<thought>', annotations: [] }]
    expect(extractTextContent(items)).toBe('')
  })
})

describe('messagesToWireInput inline-reasoning hygiene', () => {
  it('strips <thought> leaks from the assistant output message replayed to the model', () => {
    // Without the strip the model would see its own (or another model's)
    // past inline scratchpad as part of the replayed assistant turn —
    // canonical reasoning history lives in the reasoning channel; the
    // inline copy is the duplicate that we also hide from the user.
    const out = messagesToWireInput([
      {
        role: 'assistant',
        items: [
          {
            type: 'text',
            id: 't',
            text: '<thought>plan</thought>The real reply.',
            annotations: [],
          },
        ],
      },
    ])
    expect(out).toEqual([
      {
        role: 'assistant',
        type: 'message',
        id: 't',
        status: 'completed',
        content: [{ type: 'output_text', text: 'The real reply.', annotations: [] }],
      },
    ])
  })

  it('drops an assistant turn whose only TextItem was purely a `<thought>` block (no visible reply)', () => {
    // A text-less, image-less turn must not emit `content: []` to the
    // wire — assistantOutputMessage already returns null in that case.
    // With the strip in place, a turn whose sole TextItem reduces to ''
    // after stripping behaves the same as a turn with no TextItem at all.
    const out = messagesToWireInput([
      { role: 'user', items: [{ type: 'text', id: 'u', text: 'hi', annotations: [] }] },
      {
        role: 'assistant',
        items: [
          {
            type: 'text',
            id: 'leak-only',
            text: '<thought>only scratch</thought>',
            annotations: [],
          },
        ],
      },
      { role: 'user', items: [{ type: 'text', id: 'u2', text: 'still there?', annotations: [] }] },
    ])
    // Dropping the leak-only assistant turn leaves the two user turns adjacent,
    // so the coalesce pass folds them into one user message (keeping the
    // sequence alternating for strict per-model templates).
    expect(out).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'hi' },
          { type: 'input_text', text: 'still there?' },
        ],
      },
    ])
  })
})

describe('saved client-tool results (tabular route)', () => {
  const call = (output?: string, n = 1): ResponseItem => ({
    type: 'tool_call',
    id: `fc-${n}`,
    name: 'query_table',
    arguments: `{"table":"s${n}.csv"}`,
    ...(output !== undefined ? { callId: `call_${n}`, output } : {}),
  })
  const answer = (t: string, id = 't'): ResponseItem => ({
    type: 'text',
    id,
    text: t,
    annotations: [],
  })
  const user = (t: string): SliceMessageForWire => ({ role: 'user', items: [answer(t, 'u')] })
  const record =
    '<app_record tool="query_table">\nThe app ran this call and recorded its result; it was not written by the user.\ncall: {"table":"s1.csv"}\nresult:\nsum(kwh)\n4\n</app_record>'

  it('frames a record with the call, its output and who wrote it', () => {
    expect(
      frameToolRecord({
        name: 'query_table',
        arguments: '{"table":"s1.csv"}',
        output: 'sum(kwh)\n4',
      }),
    ).toBe(record)
    expect(toolRecordFramingLength('query_table', '{"table":"s1.csv"}')).toBe(
      record.length - 'sum(kwh)\n4'.length,
    )
  })

  it('replays saved calls as real pairs — calls, then outputs — before the answer written from them', () => {
    const wire = messagesToWireInput([
      user('total?'),
      {
        role: 'assistant',
        items: [
          { type: 'reasoning', id: 'r', text: 'thinking' },
          call('sum(kwh)\n4', 1),
          call('count\n9', 2),
          answer('The total is 4 over 9 rows.'),
        ],
      },
    ])
    expect(wire.slice(1)).toEqual([
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'query_table',
        arguments: '{"table":"s1.csv"}',
      },
      {
        type: 'function_call',
        call_id: 'call_2',
        name: 'query_table',
        arguments: '{"table":"s2.csv"}',
      },
      { type: 'function_call_output', call_id: 'call_1', output: 'sum(kwh)\n4' },
      { type: 'function_call_output', call_id: 'call_2', output: 'count\n9' },
      {
        role: 'assistant',
        type: 'message',
        id: 'r',
        status: 'completed',
        content: [{ type: 'output_text', text: 'The total is 4 over 9 rows.', annotations: [] }],
      },
    ])
  })

  it('never puts a saved result in assistant text', () => {
    const wire = messagesToWireInput([
      { role: 'assistant', items: [call('4'), answer('It is 4.')] },
    ])
    const assistant = wire.find((m) => m.role === 'assistant')!
    expect(JSON.stringify(assistant.content)).not.toMatch(/app_record|tool_result|result:/)
  })

  it('drops an unsaved tool call from replay, as before', () => {
    const wire = messagesToWireInput([{ role: 'assistant', items: [call(), answer('answer')] }])
    expect(wire).toHaveLength(1)
    expect(wire[0].content).toEqual([{ type: 'output_text', text: 'answer', annotations: [] }])
  })

  it('a turn with saved results and no answer gets the no-answer marker, not a bare tool output', () => {
    const wire = messagesToWireInput([
      user('q'),
      { role: 'assistant', items: [call('4')] },
      user('again'),
    ])
    expect(wire.map((m) => m.type ?? m.role)).toEqual([
      'user',
      'function_call',
      'function_call_output',
      'message',
      'user',
    ])
    expect(wire[3].content).toEqual([
      { type: 'output_text', text: NO_ANSWER_MARKER, annotations: [] },
    ])
  })

  it('a turn with nothing replayable still emits nothing', () => {
    expect(messagesToWireInput([{ role: 'assistant', items: [call()] }])).toEqual([])
  })

  it('never merges adjacent role-less items', () => {
    const wire = messagesToWireInput([
      { role: 'assistant', items: [call('a', 1), call('b', 2), answer('x')] },
    ])
    expect(wire.filter((m) => m.type === 'function_call')).toHaveLength(2)
    expect(wire.every((m) => m.role !== undefined || m.type !== undefined)).toBe(true)
  })

  it('a call id two turns share replays under a distinct id, so each output pairs with its own call', () => {
    const turn = (n: number, output: string): ResponseItem => ({
      type: 'tool_call',
      id: `fc-${n}`,
      name: 'query_table',
      arguments: `{"n":${n}}`,
      callId: 'functions.query_table:0',
      output,
    })
    const wire = messagesToWireInput([
      user('q1'),
      { role: 'assistant', items: [turn(1, 'ONE'), answer('one', 'a1')] },
      user('q2'),
      { role: 'assistant', items: [turn(2, 'TWO'), answer('two', 'a2')] },
    ])
    expect(wire.filter((m) => m.type === 'function_call').map((m) => m.call_id)).toEqual([
      'functions.query_table:0',
      'functions.query_table:0_2',
    ])
    const records = demoteUnofferedToolCalls(wire, new Set())
      .filter((m) => m.role === 'user')
      .flatMap((m) => (m.content as Array<{ text: string }>).map((p) => p.text))
    expect(records).toContain(
      frameToolRecord({ name: 'query_table', arguments: '{"n":1}', output: 'ONE' }),
    )
    expect(records).toContain(
      frameToolRecord({ name: 'query_table', arguments: '{"n":2}', output: 'TWO' }),
    )
  })

  it('never puts the result in the display text', () => {
    expect(extractTextContent([call('4'), answer('x')])).toBe('x')
  })
})

describe('demoteUnofferedToolCalls', () => {
  const saved = (n: number, output: string, name = 'query_table'): ResponseItem => ({
    type: 'tool_call',
    id: `fc-${n}`,
    name,
    arguments: `{"q":${n}}`,
    callId: `call_${n}`,
    output,
  })
  const text = (t: string, id = 't'): ResponseItem => ({
    type: 'text',
    id,
    text: t,
    annotations: [],
  })
  const convo: SliceMessageForWire[] = [
    { role: 'user', items: [text('total?', 'u1')] },
    { role: 'assistant', items: [saved(1, 'sum\n4'), text('It is 4.', 'a1')] },
    { role: 'user', items: [text('are you sure?', 'u2')] },
  ]

  it('leaves the input itself untouched when every call is offered', () => {
    const wire = messagesToWireInput(convo)
    expect(demoteUnofferedToolCalls(wire, new Set(['query_table']))).toBe(wire)
  })

  it('an unoffered call becomes an app record folded into the user turn that asked', () => {
    const out = demoteUnofferedToolCalls(messagesToWireInput(convo), new Set())
    expect(out).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'total?' },
          {
            type: 'input_text',
            text: frameToolRecord({ name: 'query_table', arguments: '{"q":1}', output: 'sum\n4' }),
          },
        ],
      },
      {
        role: 'assistant',
        type: 'message',
        id: 'fc-1',
        status: 'completed',
        content: [{ type: 'output_text', text: 'It is 4.', annotations: [] }],
      },
      { role: 'user', content: 'are you sure?' },
    ])
  })

  it('stands alone as a user message when no user turn precedes it (compacted out)', () => {
    const out = demoteUnofferedToolCalls(messagesToWireInput(convo.slice(1)), new Set())
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(out[0].content).toEqual([
      {
        type: 'input_text',
        text: frameToolRecord({ name: 'query_table', arguments: '{"q":1}', output: 'sum\n4' }),
      },
    ])
  })

  it('demotes by tool name and keeps the offered pairs in place', () => {
    const wire = messagesToWireInput([
      { role: 'user', items: [text('q', 'u')] },
      {
        role: 'assistant',
        items: [saved(1, 'one'), saved(2, 'two', 'other_tool'), text('done')],
      },
    ])
    const out = demoteUnofferedToolCalls(wire, new Set(['query_table']))
    expect(out.map((m) => m.type ?? m.role)).toEqual([
      'user',
      'function_call',
      'function_call_output',
      'message',
    ])
    expect(out.find((m) => m.type === 'function_call')).toMatchObject({ call_id: 'call_1' })
    expect(JSON.stringify(out[0].content)).toContain('other_tool')
    expect(JSON.stringify(out[0].content)).not.toContain('"q\\":1')
  })

  it('demotes a run of pairs that ends the input', () => {
    const out = demoteUnofferedToolCalls(
      [
        { role: 'user', content: 'q' },
        { type: 'function_call', call_id: 'c1', name: 'query_table', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'R' },
      ],
      new Set(),
    )
    expect(out).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'q' },
          {
            type: 'input_text',
            text: frameToolRecord({ name: 'query_table', arguments: '{}', output: 'R' }),
          },
        ],
      },
    ])
  })

  it('never merges two replayed assistant answers', () => {
    const out = messagesToWireInput([
      { role: 'assistant', items: [text('one', 'a1')] },
      { role: 'assistant', items: [text('two', 'a2')] },
    ])
    expect(out).toHaveLength(2)
    expect(out.every((m) => m.type === 'message')).toBe(true)
  })

  it('keeps roles alternating and leaves no function_call behind', () => {
    const out = demoteUnofferedToolCalls(
      messagesToWireInput([
        ...convo,
        { role: 'assistant', items: [saved(2, 'x')] },
        { role: 'user', items: [text('next', 'u3')] },
      ]),
      new Set(),
    )
    expect(out.some((m) => m.type === 'function_call' || m.type === 'function_call_output')).toBe(
      false,
    )
    const roles = out.map((m) => m.role)
    expect(roles.every((r, i) => i === 0 || r !== roles[i - 1])).toBe(true)
  })
})

describe('saved results: the estimator', () => {
  const items: ResponseItem[] = [
    {
      type: 'tool_call',
      id: 'fc',
      name: 'query_table',
      arguments: '{"table":"s.csv"}',
      callId: 'c',
      output: 'sum(kwh)\n4',
    },
    { type: 'text', id: 't', text: 'The total is 4.', annotations: [] },
  ]
  const convo: SliceMessageForWire[] = [
    { role: 'user', items: [{ type: 'text', id: 'u', text: 'total?', annotations: [] }] },
    { role: 'assistant', items },
  ]

  it('prices the pairs exactly as the items shape does', () => {
    expect(estimateProjectedTokens(messagesToWireInput(convo))).toBe(estimateProjectedTokens(convo))
    expect(estimateProjectedTokens([{ items }])).toBeGreaterThan(
      estimateProjectedTokens([{ items: items.slice(1) }]),
    )
  })

  it('prices the demoted record the same, give or take rounding', () => {
    const pairs = estimateProjectedTokens(messagesToWireInput(convo))
    const demoted = estimateProjectedTokens(
      demoteUnofferedToolCalls(messagesToWireInput(convo), new Set()),
    )
    expect(Math.abs(pairs - demoted)).toBeLessThanOrEqual(1)
  })

  it('prices the no-answer marker on both shapes', () => {
    const bare = [items[0]]
    expect(toolResultsWireText(bare)).toBe(
      frameToolRecord({
        name: 'query_table',
        arguments: '{"table":"s.csv"}',
        output: 'sum(kwh)\n4',
      }) + NO_ANSWER_MARKER,
    )
    expect(estimateProjectedTokens(messagesToWireInput([{ role: 'assistant', items: bare }]))).toBe(
      estimateProjectedTokens([{ items: bare }]),
    )
  })

  it('prices an imitating answer as it replays, not with the invented block', () => {
    const fake = `So:\n<tool_result>${'9'.repeat(4000)}</tool_result> total 9.`
    const convo: SliceMessageForWire[] = [
      { role: 'assistant', items: [{ type: 'text', id: 't', text: fake, annotations: [] }] },
    ]
    expect(estimateProjectedTokens(convo)).toBe(estimateProjectedTokens(messagesToWireInput(convo)))
    expect(estimateProjectedTokens(convo)).toBeLessThan(100)
    // A user's text is priced in full, whatever it holds.
    expect(estimateProjectedTokens([{ role: 'user', items: convo[0].items }])).toBeGreaterThan(1000)
  })

  it('a pair is priced inside the answer that follows it — one rounding, not two', () => {
    // Pick an output whose record length leaves a remainder that split
    // rounding (answer and pair priced separately) would get wrong.
    const saved = (output: string): ResponseItem => ({ ...items[0], output }) as ResponseItem
    const recordOf = (output: string) =>
      frameToolRecord({ name: 'query_table', arguments: '{"table":"s.csv"}', output })
    const output = ['4', '44', '444', '4444'].find((o) => recordOf(o).length % 4 === 1)!
    const answerLen = 'The total is 4.'.length
    const wire = messagesToWireInput([
      convo[0],
      { role: 'assistant', items: [saved(output), items[1]] },
    ])
    const joint = Math.ceil((answerLen + recordOf(output).length + 4) / 4)
    const split = Math.ceil((answerLen + 4) / 4) + Math.ceil(recordOf(output).length / 4)
    expect(joint).not.toBe(split)
    expect(estimateProjectedTokens(wire)).toBe(Math.ceil(('total?'.length + 4) / 4) + joint)
  })

  it('pinned actuals price the post-floor pairs the same way, without throwing', () => {
    const wire = messagesToWireInput(convo)
    expect(
      projectContextUsage({
        lastActualTokens: 100,
        postActualMessages: wire,
        fallbackMessages: [],
      }),
    ).toEqual({ projected: 100 + estimateProjectedTokens(wire), source: 'actual' })
  })

  it('an image turn with saved results is answered: image marker, no no-answer marker', () => {
    const imageTurn: ResponseItem[] = [
      items[0],
      {
        type: 'image',
        id: 'img',
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,AA==',
        source: 'generated',
      },
    ]
    const wire = messagesToWireInput([{ role: 'assistant', items: imageTurn }])
    expect(wire.find((m) => m.type === 'message')?.content).toEqual([
      { type: 'output_text', text: '[generated an image]', annotations: [] },
    ])
    expect(toolResultsWireText(imageTurn)).toBe(
      frameToolRecord({
        name: 'query_table',
        arguments: '{"table":"s.csv"}',
        output: 'sum(kwh)\n4',
      }),
    )
  })

  it('prices pairs with nothing after them', () => {
    expect(
      estimateProjectedTokens([
        { type: 'function_call', call_id: 'c', name: 'query_table', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c', output: 'x'.repeat(400) },
      ]),
    ).toBe(Math.ceil((toolRecordFramingLength('query_table', '{}') + 400) / 4))
  })
})

describe('imitated tool results', () => {
  it('cuts at the first result block the model wrote, either shape, closed or not', () => {
    expect(
      truncateAtImitatedToolResult(
        'Checked: <tool_result name="query_table" recorded_by="app">made up</tool_result> total 5',
      ),
    ).toEqual({ text: 'Checked: ', imitated: true })
    expect(truncateAtImitatedToolResult('Total 5 <app_record tool="x">half')).toEqual({
      text: 'Total 5 ',
      imitated: true,
    })
    expect(truncateAtImitatedToolResult('<tool_result>x</tool_result>')).toEqual({
      text: '',
      imitated: true,
    })
    expect(truncateAtImitatedToolResult('no block here')).toEqual({
      text: 'no block here',
      imitated: false,
    })
    // Not a result tag: a longer name, or the closing half alone.
    expect(truncateAtImitatedToolResult('see <tool_results> and </tool_result>').imitated).toBe(
      false,
    )
  })

  it('while streaming, hides a trailing opener prefix from 3 chars', () => {
    const cut = (t: string) => truncateAtImitatedToolResult(t, { partialTail: true })
    expect(cut('Total <too')).toEqual({ text: 'Total ', imitated: false })
    expect(cut('Total <app_rec')).toEqual({ text: 'Total ', imitated: false })
    expect(cut('Total <to')).toEqual({ text: 'Total ', imitated: false })
    expect(cut('a < b')).toEqual({ text: 'a < b', imitated: false })
    expect(cut('x <t')).toEqual({ text: 'x <t', imitated: false })
    expect(cut('x <tab')).toEqual({ text: 'x <tab', imitated: false })
    // Only when asked: a settled answer keeps its text.
    expect(truncateAtImitatedToolResult('Total <too')).toEqual({
      text: 'Total <too',
      imitated: false,
    })
  })

  it('replays an imitating answer cut there, with the note, and never the invented numbers', () => {
    const wire = messagesToWireInput([
      {
        role: 'assistant',
        items: [
          {
            type: 'tool_call',
            id: 'f',
            name: 'query_table',
            arguments: '{}',
            callId: 'c',
            output: 'real',
          },
          {
            type: 'text',
            id: 't',
            text: 'Sure.\n<tool_result name="query_table" recorded_by="app">fake 999</tool_result>It is 999.',
            annotations: [],
          },
        ],
      },
    ])
    expect(wire[1]).toEqual({ type: 'function_call_output', call_id: 'c', output: 'real' })
    expect(wire[2].content).toEqual([
      { type: 'output_text', text: `Sure.\n\n${IMITATED_ANSWER_NOTE}`, annotations: [] },
    ])
  })

  it('plain answer text is cut per item with the given note, and equals extractTextContent otherwise', () => {
    const items: ResponseItem[] = [
      { type: 'text', id: 'a', text: 'Before <tool_result>1</tool_result> after', annotations: [] },
      { type: 'text', id: 'b', text: '<think>x</think>Later.', annotations: [] },
    ]
    expect(extractAnswerText(items, '[NOTE]')).toBe('Before\n\n[NOTE]\n\nLater.')
    const plain: ResponseItem[] = [items[1], { type: 'text', id: 'c', text: '', annotations: [] }]
    expect(extractAnswerText(plain, '[NOTE]')).toBe(extractTextContent(plain))
  })

  it('a block mentioned inside inline reasoning is not an imitation', () => {
    const wire = messagesToWireInput([
      {
        role: 'assistant',
        items: [
          {
            type: 'text',
            id: 't',
            text: '<thought>never write a <tool_result> block</thought>The total is 4.',
            annotations: [],
          },
        ],
      },
    ])
    expect(wire[0].content).toEqual([
      { type: 'output_text', text: 'The total is 4.', annotations: [] },
    ])
  })

  it('drops citations anchored past the cut', () => {
    const a = (endIndex: number) => ({ url: `u${endIndex}`, title: 't', startIndex: 0, endIndex })
    const wire = messagesToWireInput([
      {
        role: 'assistant',
        items: [
          {
            type: 'text',
            id: 't',
            text: 'Sales rose.<tool_result>x</tool_result> By 9.',
            annotations: [a(11), a(40)],
          },
        ],
      },
    ])
    expect((wire[0].content as Array<{ annotations: unknown[] }>)[0].annotations).toEqual([a(11)])
  })

  it('an answer that is nothing but an imitation replays as the note alone', () => {
    const wire = messagesToWireInput([
      {
        role: 'assistant',
        items: [
          { type: 'text', id: 't', text: '<tool_result>57,344.56</tool_result>', annotations: [] },
        ],
      },
    ])
    expect(wire[0].content).toEqual([
      { type: 'output_text', text: IMITATED_ANSWER_NOTE, annotations: [] },
    ])
  })
})

describe('uniqueCallId', () => {
  it('keeps counting past a suffix already taken', () => {
    const used = new Set(['call_0', 'call_0_2'])
    expect(uniqueCallId('call_0', used)).toBe('call_0_3')
    expect(used.has('call_0_3')).toBe(true)
    expect(uniqueCallId('call_1', used)).toBe('call_1')
  })
})
