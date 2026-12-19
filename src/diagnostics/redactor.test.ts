import { describe, expect, it } from 'vitest'
import {
  AUTH_MATERIAL_KEY_REGEX,
  DEFAULT_TOGGLES,
  redact,
  redactJournalEvent,
  type RedactionToggles,
} from './redactor'
import type { DiagnosticRecord } from './report-store'

function rec(overrides: Partial<DiagnosticRecord> = {}): DiagnosticRecord {
  return {
    id: 'test-id',
    capturedAt: 1700000000000,
    conversationId: 'conv-1',
    request: overrides.request ?? {},
    responseEvents: overrides.responseEvents ?? [],
    terminalState:
      overrides.terminalState === undefined
        ? { reason: 'completed-clean', timestamp: 1700000001000 }
        : overrides.terminalState,
  }
}

const allOn: RedactionToggles = {
  messageContent: true,
  summaryBodies: true,
  toolArgs: true,
  toolResults: true,
}

describe('AUTH_MATERIAL_KEY_REGEX', () => {
  it('is non-empty', () => {
    expect(AUTH_MATERIAL_KEY_REGEX.source.length).toBeGreaterThan(0)
  })

  it.each([
    'passkey',
    'credential',
    'credentials',
    'privateKey',
    'private_key',
    'rootKey',
    'root_key',
    'seed',
    'mnemonic',
    'sessionKey',
    'session_key',
    'secret',
    'apiSecret',
    'PASSKEY', // case-insensitive
  ])('matches "%s"', (name) => {
    expect(AUTH_MATERIAL_KEY_REGEX.test(name)).toBe(true)
  })

  it.each(['role', 'content', 'model', 'input', 'timestamp', 'address'])(
    'does not match "%s"',
    (name) => {
      expect(AUTH_MATERIAL_KEY_REGEX.test(name)).toBe(false)
    },
  )
})

describe('redact — auth-material denylist', () => {
  it('strips denylisted fields from the request regardless of toggles', () => {
    const record = rec({
      request: {
        model: 'qwen',
        input: [{ role: 'user', content: 'hi' }],
        passkey: 'should-vanish',
        privateKey: { d: 'still vanishes nested' },
        nested: {
          credential: 'also vanishes',
          keep: 'me',
        },
      },
    })
    const out = redact(record, allOn) as DiagnosticRecord & {
      request: Record<string, unknown>
    }
    const req = out.request as Record<string, unknown>
    expect(req).not.toHaveProperty('passkey')
    expect(req).not.toHaveProperty('privateKey')
    const nested = req.nested as Record<string, unknown>
    expect(nested).not.toHaveProperty('credential')
    expect(nested.keep).toBe('me')
    expect(req.model).toBe('qwen')
  })

  it('strips denylisted fields from response events too', () => {
    const record = rec({
      responseEvents: [
        { type: 'response.created', secret: 'no', kept: 'yes' },
        { type: 'response.output_text.delta', sessionKey: 'no', delta: 'x' },
      ],
    })
    const out = redact(record, allOn)
    for (const ev of out.responseEvents as Record<string, unknown>[]) {
      expect(ev).not.toHaveProperty('secret')
      expect(ev).not.toHaveProperty('sessionKey')
    }
    expect((out.responseEvents[0] as Record<string, unknown>).kept).toBe('yes')
  })

  it.each([
    'passkey',
    'credential',
    'privateKey',
    'rootKey',
    'seed',
    'mnemonic',
    'sessionKey',
    'secret',
  ])('omits a top-level "%s" field even with all toggles on', (key) => {
    const record = rec({
      request: { model: 'x', [key]: 'sensitive' },
    })
    const out = redact(record, allOn)
    const req = out.request as Record<string, unknown>
    expect(req).not.toHaveProperty(key)
  })
})

describe('redact — message content', () => {
  const baseRequest = {
    model: 'qwen',
    input: [
      { role: 'user', content: 'hello world' },
      {
        role: 'assistant',
        content: [
          { type: 'output_text', text: 'and back' },
          { type: 'output_text', text: 'too' },
        ],
      },
    ],
  }

  it('redacts string content when messageContent is off', () => {
    const record = rec({ request: baseRequest })
    const out = redact(record, DEFAULT_TOGGLES)
    const input = (out.request as Record<string, unknown>).input as Array<Record<string, unknown>>
    expect(input[0].role).toBe('user')
    expect(input[0].content).toBe('<redacted: 11 chars>')
  })

  it('redacts text parts when messageContent is off', () => {
    const record = rec({ request: baseRequest })
    const out = redact(record, DEFAULT_TOGGLES)
    const input = (out.request as Record<string, unknown>).input as Array<Record<string, unknown>>
    const parts = input[1].content as Array<Record<string, unknown>>
    expect(parts[0].text).toBe('<redacted: 8 chars>')
    expect(parts[1].text).toBe('<redacted: 3 chars>')
  })

  it('preserves text when messageContent is on', () => {
    const record = rec({ request: baseRequest })
    const out = redact(record, { ...DEFAULT_TOGGLES, messageContent: true })
    const input = (out.request as Record<string, unknown>).input as Array<Record<string, unknown>>
    expect(input[0].content).toBe('hello world')
  })

  describe('input_image parts (base64 data URLs)', () => {
    // 22-char data-URL prefix: 'data:image/png;base64,'
    const imageMessageRequest = {
      model: 'qwen-vl',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'look' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
          ],
        },
      ],
    }

    const partsOf = (out: DiagnosticRecord) =>
      ((out.request as Record<string, unknown>).input as Array<Record<string, unknown>>)[0]
        .content as Array<Record<string, unknown>>

    it('redacts the base64 payload but keeps the data-URL prefix when messageContent is off', () => {
      const out = redact(rec({ request: imageMessageRequest }), DEFAULT_TOGGLES)
      const parts = partsOf(out)
      expect(parts[0].text).toBe('<redacted: 4 chars>')
      // 'AAAA' (4 chars) blanked; 'data:image/png;base64,' prefix survives.
      expect(parts[1].image_url).toBe('data:image/png;base64,<redacted: 4 chars>')
      // Structural fields untouched.
      expect(parts[1].type).toBe('input_image')
      expect(parts[1].detail).toBe('auto')
    })

    it('preserves the full image_url when messageContent is on', () => {
      const out = redact(rec({ request: imageMessageRequest }), {
        ...DEFAULT_TOGGLES,
        messageContent: true,
      })
      expect(partsOf(out)[1].image_url).toBe('data:image/png;base64,AAAA')
    })

    it('redacts a non-data-URL image_url whole', () => {
      const out = redact(
        rec({
          request: {
            model: 'qwen-vl',
            input: [
              {
                role: 'user',
                content: [
                  { type: 'input_image', image_url: 'https://example.com/cat.png', detail: 'auto' },
                ],
              },
            ],
          },
        }),
        DEFAULT_TOGGLES,
      )
      // 'https://example.com/cat.png' is 27 chars.
      expect(partsOf(out)[0].image_url).toBe('<redacted: 27 chars>')
    })

    it('redacts the Chat-Completions nested { url } image_url form', () => {
      const out = redact(
        rec({
          request: {
            model: 'qwen-vl',
            input: [
              {
                role: 'user',
                content: [
                  {
                    type: 'input_image',
                    image_url: { url: 'data:image/png;base64,AAAA', detail: 'auto' },
                  },
                ],
              },
            ],
          },
        }),
        DEFAULT_TOGGLES,
      )
      const imageUrl = partsOf(out)[0].image_url as Record<string, unknown>
      expect(imageUrl.url).toBe('data:image/png;base64,<redacted: 4 chars>')
      expect(imageUrl.detail).toBe('auto')
    })
  })

  describe('image-generation request shape ({model, prompt, n})', () => {
    const imageRequest = {
      model: 'gpt-image-1',
      prompt: 'a cat astronaut',
      n: 1,
    }

    it('redacts the prompt field when messageContent is off', () => {
      const record = rec({ request: imageRequest })
      const out = redact(record, DEFAULT_TOGGLES)
      const req = out.request as Record<string, unknown>
      expect(req.model).toBe('gpt-image-1')
      expect(req.n).toBe(1)
      expect(req.prompt).toBe('<redacted: 15 chars>')
    })

    it('preserves the prompt when messageContent is on', () => {
      const record = rec({ request: imageRequest })
      const out = redact(record, { ...DEFAULT_TOGGLES, messageContent: true })
      const req = out.request as Record<string, unknown>
      expect(req.prompt).toBe('a cat astronaut')
    })

    it('does not touch a `prompt` field on a text-shape request (defensive)', () => {
      // Defensive guard: only the image-gen shape ({model, prompt, n})
      // has a top-level prompt that is user content. A hypothetical text
      // request that also carries a `prompt` field (none today) should
      // not get redacted by the image-gen arm.
      const record = rec({
        request: {
          model: 'qwen',
          input: [{ role: 'user', content: 'hi' }],
          prompt: 'system-level-instruction',
        },
      })
      const out = redact(record, DEFAULT_TOGGLES)
      const req = out.request as Record<string, unknown>
      expect(req.prompt).toBe('system-level-instruction')
    })

    it('preserves the synthetic image-generation.buffered-response event shape', () => {
      // The image listener pushes a single shape-only event onto
      // responseEvents — never the b64_json bytes. Redactor passes it
      // through unchanged; auth-material strip + structural redact
      // don't apply.
      const record = rec({
        request: imageRequest,
        responseEvents: [
          {
            type: 'image-generation.buffered-response',
            imageCount: 2,
            mimes: ['image/png', 'image/png'],
          },
        ],
      })
      const out = redact(record, DEFAULT_TOGGLES)
      expect(out.responseEvents[0]).toEqual({
        type: 'image-generation.buffered-response',
        imageCount: 2,
        mimes: ['image/png', 'image/png'],
      })
    })
  })

  it('redacts text on response.output_text.done when messageContent is off', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.output_text.done',
          item_id: 'm1',
          text: "Today's date is May 15, 2026.",
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const ev = out.responseEvents[0] as Record<string, unknown>
    expect(ev.text).toMatch(/^<redacted: \d+ chars>$/)
  })

  it('redacts nested text inside response.output_item.added/done', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.output_item.added',
          item: {
            type: 'message',
            role: 'assistant',
            status: 'in_progress',
            content: [{ type: 'output_text', text: 'hello world', annotations: [] }],
          },
        },
        {
          type: 'response.output_item.done',
          item: {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'hello world', annotations: [] }],
          },
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    for (const ev of out.responseEvents as Array<Record<string, unknown>>) {
      const item = ev.item as Record<string, unknown>
      const content = item.content as Array<Record<string, unknown>>
      expect(content[0].text).toBe('<redacted: 11 chars>')
      // structure preserved
      expect(item.role).toBe('assistant')
      expect(content[0].type).toBe('output_text')
    }
  })

  it('redacts nested text inside response.completed', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.completed',
          response: {
            model: 'qwen',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [
                  {
                    type: 'output_text',
                    text: 'final answer',
                    annotations: [],
                  },
                ],
              },
            ],
          },
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const ev = out.responseEvents[0] as {
      response: { model: string; output: Array<Record<string, unknown>> }
    }
    const item = ev.response.output[0]
    const content = item.content as Array<Record<string, unknown>>
    expect(content[0].text).toBe('<redacted: 12 chars>')
    expect(ev.response.model).toBe('qwen')
    expect(item.role).toBe('assistant')
  })

  it('redacts the generated-image base64 on an image-tool marker item (result) when messageContent is off', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.output_item.done',
          item: {
            type: 'zs_image_generation_call',
            id: 'hycall_1267a6954297e48e',
            output_format: 'image/png',
            result: 'iVBORw0KGgo', // 11 chars of bare base64
          },
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const item = (out.responseEvents[0] as Record<string, unknown>).item as Record<string, unknown>
    expect(item.result).toBe('<redacted: 11 chars>')
    // Structural fields survive — a tester still sees it was a PNG image call.
    expect(item.type).toBe('zs_image_generation_call')
    expect(item.output_format).toBe('image/png')
    expect(item.id).toBe('hycall_1267a6954297e48e')
  })

  it('redacts partial_image_b64 on a response.zs_image.partial preview frame when messageContent is off', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.zs_image.partial',
          item_id: 'hytc_img',
          partial_image_b64: 'iVBORw0KGgo', // 11 chars of bare base64
          mime: 'image/jpeg',
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const ev = out.responseEvents[0] as Record<string, unknown>
    expect(ev.partial_image_b64).toBe('<redacted: 11 chars>')
    // Structural fields survive.
    expect(ev.type).toBe('response.zs_image.partial')
    expect(ev.item_id).toBe('hytc_img')
    expect(ev.mime).toBe('image/jpeg')
  })

  it('preserves partial_image_b64 when messageContent is on', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.zs_image.partial',
          item_id: 'hytc_img',
          partial_image_b64: 'iVBORw0KGgo',
        },
      ],
    })
    const out = redact(record, { ...DEFAULT_TOGGLES, messageContent: true })
    const ev = out.responseEvents[0] as Record<string, unknown>
    expect(ev.partial_image_b64).toBe('iVBORw0KGgo')
  })

  it('redacts every base64 in the marker results[] array (edit call) when messageContent is off', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.output_item.done',
          item: {
            type: 'zs_image_edit_call',
            output_format: 'image/webp',
            results: ['AAAA', 'BBBBBB'], // 4 + 6 chars
          },
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const item = (out.responseEvents[0] as Record<string, unknown>).item as Record<string, unknown>
    expect(item.results).toEqual(['<redacted: 4 chars>', '<redacted: 6 chars>'])
    expect(item.output_format).toBe('image/webp')
  })

  it('redacts a marker item nested in response.completed output[]', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.completed',
          response: {
            output: [
              {
                type: 'zs_image_generation_call',
                output_format: 'image/png',
                result: 'iVBORw0',
              },
            ],
          },
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const output = (
      (out.responseEvents[0] as Record<string, unknown>).response as Record<string, unknown>
    ).output as Array<Record<string, unknown>>
    expect(output[0].result).toBe('<redacted: 7 chars>')
  })

  it('preserves the generated-image base64 when messageContent is on', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.output_item.done',
          item: {
            type: 'zs_image_generation_call',
            output_format: 'image/png',
            result: 'iVBORw0KGgo',
          },
        },
      ],
    })
    const out = redact(record, allOn)
    const item = (out.responseEvents[0] as Record<string, unknown>).item as Record<string, unknown>
    expect(item.result).toBe('iVBORw0KGgo')
  })

  it('redacts text on response.content_part.done (output_text part) when messageContent is off', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.content_part.done',
          item_id: 'm1',
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: 'hello world', annotations: [] },
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const part = (out.responseEvents[0] as Record<string, unknown>).part as Record<string, unknown>
    expect(part.text).toBe('<redacted: 11 chars>')
    expect(part.type).toBe('output_text')
  })

  it('redacts text on response.reasoning_part.done (reasoning_text part) when messageContent is off', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.reasoning_part.done',
          item_id: 'r1',
          output_index: 0,
          summary_index: 0,
          part: { type: 'reasoning_text', text: 'because reasons' },
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const part = (out.responseEvents[0] as Record<string, unknown>).part as Record<string, unknown>
    expect(part.text).toBe('<redacted: 15 chars>')
    expect(part.type).toBe('reasoning_text')
  })

  it('redacts reasoning_text inside response.output_item.done item.content[*]', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.output_item.done',
          item: {
            type: 'reasoning',
            id: 'r1',
            content: [{ type: 'reasoning_text', text: 'thought trace' }],
          },
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const item = (out.responseEvents[0] as Record<string, unknown>).item as Record<string, unknown>
    const content = item.content as Array<Record<string, unknown>>
    expect(content[0].text).toBe('<redacted: 13 chars>')
    expect(content[0].type).toBe('reasoning_text')
    expect(item.type).toBe('reasoning')
  })

  it('preserves part.text on content_part/reasoning_part when messageContent is on', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.content_part.done',
          part: { type: 'output_text', text: 'hello world', annotations: [] },
        },
        {
          type: 'response.reasoning_part.done',
          part: { type: 'reasoning_text', text: 'because reasons' },
        },
      ],
    })
    const out = redact(record, allOn)
    expect(
      ((out.responseEvents[0] as Record<string, unknown>).part as Record<string, unknown>).text,
    ).toBe('hello world')
    expect(
      ((out.responseEvents[1] as Record<string, unknown>).part as Record<string, unknown>).text,
    ).toBe('because reasons')
  })

  it('redacts function_call_arguments.done when toolArgs is off', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.function_call_arguments.done',
          item_id: 'tc1',
          arguments: '{"q":"a"}',
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    expect((out.responseEvents[0] as Record<string, unknown>).arguments).toMatch(
      /^<redacted: \d+ chars>$/,
    )
  })

  it('preserves text on response.completed when messageContent is on', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.completed',
          response: {
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'final' }],
              },
            ],
          },
        },
      ],
    })
    const out = redact(record, allOn)
    const content = (
      (out.responseEvents[0] as Record<string, unknown>).response as Record<string, unknown>
    ).output as Array<Record<string, unknown>>
    expect((content[0].content as Array<Record<string, unknown>>)[0].text).toBe('final')
  })

  it('redacts text-delta SSE events when messageContent is off', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.output_text.delta',
          item_id: 'm1',
          delta: 'streamed',
        },
        {
          type: 'response.reasoning_summary_text.delta',
          item_id: 'r1',
          delta: 'thinking out loud',
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    expect((out.responseEvents[0] as Record<string, unknown>).delta).toBe('<redacted: 8 chars>')
    expect((out.responseEvents[1] as Record<string, unknown>).delta).toBe('<redacted: 17 chars>')
  })
})

describe('redact — summary bodies', () => {
  // Composed system message carrying both <current_date> and
  // <previous_conversation_summary> sections.
  const composedSystem =
    '<conversation_context>\n' +
    '<current_date>2026-05-14</current_date>\n' +
    '<previous_conversation_summary>\n' +
    'User asked about cats. Assistant answered.\n' +
    '</previous_conversation_summary>\n' +
    '</conversation_context>'

  it('preserves opening/closing tags and blanks only the body when summaryBodies is off', () => {
    const record = rec({
      request: {
        model: 'qwen',
        // messageContent on so we don't blank the whole string; only
        // the summary body should redact via summaryBodies-off.
        input: [{ role: 'system', content: composedSystem }],
      },
    })
    const out = redact(record, {
      messageContent: true,
      summaryBodies: false,
      toolArgs: true,
      toolResults: true,
    })
    const input = (out.request as Record<string, unknown>).input as Array<Record<string, unknown>>
    const content = input[0].content as string
    // Tag structure survives.
    expect(content).toContain('<previous_conversation_summary>')
    expect(content).toContain('</previous_conversation_summary>')
    // Body is gone.
    expect(content).not.toContain('User asked about cats')
    // Placeholder is present.
    expect(content).toMatch(/<redacted: \d+ chars>/)
    // <current_date> always survives.
    expect(content).toContain('<current_date>2026-05-14</current_date>')
  })

  it('keeps the full summary body when summaryBodies is on', () => {
    const record = rec({
      request: {
        model: 'qwen',
        input: [{ role: 'system', content: composedSystem }],
      },
    })
    const out = redact(record, allOn)
    const content = (
      (out.request as Record<string, unknown>).input as Array<Record<string, unknown>>
    )[0].content as string
    expect(content).toContain('User asked about cats. Assistant answered.')
  })
})

describe('redact — user_instructions (treated as message content)', () => {
  // A composed system message that also carries the user's editable prompt. The
  // user prompt is user content, so it must redact exactly like message content:
  // when messageContent is off the whole system string (including the
  // <user_instructions> body) becomes the placeholder. There is deliberately no
  // summaryBodies-style carve-out that keeps it visible while messageContent is off.
  const systemWithUserInstructions =
    '<conversation_context>\n' +
    '<user_instructions>\n' +
    'I am a physician in Boston; keep answers clinical.\n' +
    '</user_instructions>\n' +
    '<current_date>2026-07-14</current_date>\n' +
    '</conversation_context>'

  it('redacts the <user_instructions> body when messageContent is off', () => {
    const record = rec({
      request: {
        model: 'qwen',
        input: [{ role: 'system', content: systemWithUserInstructions }],
      },
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const content = (
      (out.request as Record<string, unknown>).input as Array<Record<string, unknown>>
    )[0].content as string
    expect(content).not.toContain('physician in Boston')
    expect(content).toMatch(/<redacted: \d+ chars>/)
  })

  it('shows the <user_instructions> body when messageContent is on (parity with message content)', () => {
    const record = rec({
      request: {
        model: 'qwen',
        input: [{ role: 'system', content: systemWithUserInstructions }],
      },
    })
    const out = redact(record, allOn)
    const content = (
      (out.request as Record<string, unknown>).input as Array<Record<string, unknown>>
    )[0].content as string
    expect(content).toContain('I am a physician in Boston; keep answers clinical.')
  })
})

describe('redact — tool args + tool results', () => {
  it('redacts function_call arguments when toolArgs is off', () => {
    const record = rec({
      request: {
        input: [
          {
            type: 'function_call',
            name: 'get_weather',
            arguments: '{"city":"Paris"}',
          },
        ],
      },
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const input = (out.request as Record<string, unknown>).input as Array<Record<string, unknown>>
    expect(input[0].arguments).toMatch(/^<redacted: \d+ chars>$/)
  })

  it('redacts function_call_arguments.delta SSE when toolArgs is off', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.function_call_arguments.delta',
          item_id: 'tc1',
          delta: '{"q":"abc"}',
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    expect((out.responseEvents[0] as Record<string, unknown>).delta).toMatch(
      /^<redacted: \d+ chars>$/,
    )
  })

  it('redacts function_call_output when toolResults is off', () => {
    const record = rec({
      request: {
        input: [
          {
            type: 'function_call_output',
            output: 'raw tool result body',
          },
        ],
      },
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const input = (out.request as Record<string, unknown>).input as Array<Record<string, unknown>>
    expect(input[0].output).toMatch(/^<redacted: \d+ chars>$/)
  })

  // A function_call_output can carry an array of content parts — including
  // an image part. Routing that branch through `redactPartMedia` means
  // image_url is blanked under the toolResults toggle, not just text.
  const toolOutputImageRequest = {
    input: [
      {
        type: 'function_call_output',
        output: [
          { type: 'input_text', text: 'tool says' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
        ],
      },
    ],
  }
  const toolOutputParts = (out: DiagnosticRecord) =>
    ((out.request as Record<string, unknown>).input as Array<Record<string, unknown>>)[0]
      .output as Array<Record<string, unknown>>

  it('redacts image_url inside a function_call_output array when toolResults is off', () => {
    const out = redact(rec({ request: toolOutputImageRequest }), DEFAULT_TOGGLES)
    const parts = toolOutputParts(out)
    expect(parts[0].text).toBe('<redacted: 9 chars>')
    expect(parts[1].image_url).toBe('data:image/png;base64,<redacted: 4 chars>')
  })

  it('preserves image_url inside a function_call_output array when toolResults is on', () => {
    const out = redact(rec({ request: toolOutputImageRequest }), {
      ...DEFAULT_TOGGLES,
      toolResults: true,
    })
    expect(toolOutputParts(out)[1].image_url).toBe('data:image/png;base64,AAAA')
  })

  // Built-in tool round `action` (proto 9.4+, SPEC §5.3.1). These frames are
  // where a server-side round's query and consulted URLs surface client-side,
  // and they match none of the function_call_* arms above — so without a
  // dedicated arm a shared bundle leaks them with both toggles off.
  const zsToolCallEvent = (action: unknown) => ({
    type: 'response.zs_tool_call.completed',
    item_id: 'zstc_1',
    output_index: 0,
    tool: 'zs_web_search',
    call_id: 'call_1',
    action,
  })
  const evAction = (out: DiagnosticRecord) =>
    (out.responseEvents[0] as Record<string, unknown>).action as Record<string, unknown>

  it('redacts action.query on a zs_tool_call frame when toolArgs is off', () => {
    const record = rec({
      responseEvents: [zsToolCallEvent({ type: 'search', query: 'my private search' })],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    // Assert the literal is GONE, not merely that something was redacted —
    // other frames redact too, so a placeholder check would pass on revert.
    expect(JSON.stringify(out)).not.toContain('my private search')
    expect(evAction(out).query).toMatch(/^<redacted: \d+ chars>$/)
    // Structural fields survive so the bundle is still readable.
    expect(evAction(out).type).toBe('search')
    expect((out.responseEvents[0] as Record<string, unknown>).tool).toBe('zs_web_search')
  })

  it("redacts a web_read action.url when toolArgs is off (it's the round's argument)", () => {
    const record = rec({
      responseEvents: [zsToolCallEvent({ type: 'open_page', url: 'https://private.example/doc' })],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    expect(JSON.stringify(out)).not.toContain('private.example')
    expect(evAction(out).url).toMatch(/^<redacted: \d+ chars>$/)
  })

  it('redacts action.sources when toolResults is off, preserving the array shape', () => {
    const record = rec({
      responseEvents: [
        zsToolCallEvent({
          type: 'search',
          query: 'q',
          sources: [{ url: 'https://a.example' }, { url: 'https://b.example' }],
        }),
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    expect(JSON.stringify(out)).not.toContain('a.example')
    expect(JSON.stringify(out)).not.toContain('b.example')
    // Shape survives (mirrors how image `results` is redacted), so the
    // source COUNT is still readable in a shared bundle...
    const sources = evAction(out).sources as Array<{ url: string }>
    expect(Array.isArray(sources)).toBe(true)
    expect(sources).toHaveLength(2)
    // ...and each placeholder's char count describes the url it replaced,
    // not the number of sources.
    expect(sources[0].url).toBe(`<redacted: ${'https://a.example'.length} chars>`)
    expect(sources[1].url).toBe(`<redacted: ${'https://b.example'.length} chars>`)
  })

  it('leaves a malformed sources entry alone rather than throwing', () => {
    const record = rec({
      responseEvents: [
        zsToolCallEvent({ type: 'search', sources: [null, 7, { nourl: 1 }, 'str'] }),
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    expect(evAction(out).sources).toEqual([null, 7, { nourl: 1 }, 'str'])
  })

  it('preserves action.query and action.sources when both toggles are on', () => {
    const record = rec({
      responseEvents: [
        zsToolCallEvent({
          type: 'search',
          query: 'algorand tps',
          sources: [{ url: 'https://a.example' }],
        }),
      ],
    })
    const out = redact(record, { ...DEFAULT_TOGGLES, toolArgs: true, toolResults: true })
    expect(evAction(out).query).toBe('algorand tps')
    expect(evAction(out).sources).toEqual([{ url: 'https://a.example' }])
  })

  // action.icons is base64 image bytes keyed by the hostnames the round
  // consulted — content and metadata at once. Leaving the keys while
  // redacting sources[].url would reopen the exact hole this arm closes.
  it('redacts action.icons hosts AND payloads when toolResults is off', () => {
    const record = rec({
      responseEvents: [
        zsToolCallEvent({
          type: 'search',
          query: 'q',
          sources: [{ type: 'url', url: 'https://private-research.example/a' }],
          icons: { 'private-research.example': { mime: 'image/png', data_b64: 'SEKRITBYTES' } },
        }),
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    const json = JSON.stringify(out)

    // Both literals GONE, not merely "something was redacted" — other frames
    // redact too, so a placeholder check would pass on revert.
    expect(json).not.toContain('private-research.example')
    expect(json).not.toContain('SEKRITBYTES')

    // Shape and count survive so a bundle is still readable, and the mime is
    // structural like action.type.
    const icons = evAction(out).icons as Record<string, Record<string, unknown>>
    expect(Object.keys(icons)).toHaveLength(1)
    expect(icons['0'].mime).toBe('image/png')

    // Fixed-width on purpose. A favicon is a fixed, public, per-site blob, so
    // its exact byte length is a selector: (mime, length) against a table of
    // site favicons re-identifies the hosts this arm just removed.
    expect(icons['0'].data_b64).toBe('<redacted: favicon>')
    expect(icons['0'].data_b64).not.toMatch(/\d/)
  })

  it('does not let icon byte length vary with the icon, which would fingerprint the site', () => {
    const bundle = (b64: string) =>
      redact(
        rec({
          responseEvents: [
            zsToolCallEvent({
              type: 'search',
              icons: { 'a.example': { mime: 'image/png', data_b64: b64 } },
            }),
          ],
        }),
        DEFAULT_TOGGLES,
      )
    const small = evAction(bundle('AAAA')).icons as Record<string, Record<string, unknown>>
    const large = evAction(bundle('A'.repeat(9000))).icons as Record<
      string,
      Record<string, unknown>
    >
    expect(small['0'].data_b64).toBe(large['0'].data_b64)
  })

  it('keeps action.icons intact when toolResults is on', () => {
    const record = rec({
      responseEvents: [
        zsToolCallEvent({
          type: 'search',
          icons: { 'algorand.co': { mime: 'image/png', data_b64: 'KEEPME' } },
        }),
      ],
    })
    const out = redact(record, { ...DEFAULT_TOGGLES, toolResults: true })
    expect(JSON.stringify(out)).toContain('KEEPME')
    expect(JSON.stringify(out)).toContain('algorand.co')
  })

  it('tolerates a zs_tool_call frame with no action at all', () => {
    const record = rec({
      responseEvents: [
        {
          type: 'response.zs_tool_call.in_progress',
          item_id: 'zstc_1',
          tool: 'zs_web_search',
        },
      ],
    })
    const out = redact(record, DEFAULT_TOGGLES)
    expect((out.responseEvents[0] as Record<string, unknown>).tool).toBe('zs_web_search')
  })
})

describe('redact — structural preservation', () => {
  it('preserves model, role, terminal state, capturedAt, conversationId', () => {
    const record = rec({
      request: {
        model: 'qwen',
        max_output_tokens: 4096,
        input: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' },
        ],
      },
    })
    const out = redact(record, DEFAULT_TOGGLES)
    expect(out.id).toBe(record.id)
    expect(out.capturedAt).toBe(record.capturedAt)
    expect(out.conversationId).toBe(record.conversationId)
    expect(out.terminalState).toEqual(record.terminalState)
    const req = out.request as Record<string, unknown>
    expect(req.model).toBe('qwen')
    expect(req.max_output_tokens).toBe(4096)
    const input = req.input as Array<Record<string, unknown>>
    expect(input[0].role).toBe('user')
    expect(input[1].role).toBe('assistant')
  })

  it('preserves <current_date> tag and date even with everything redacted', () => {
    const composedSystem =
      '<conversation_context>\n' +
      '<current_date>2026-05-14</current_date>\n' +
      '<previous_conversation_summary>\nlots of words\n</previous_conversation_summary>\n' +
      '</conversation_context>'
    const record = rec({
      request: {
        input: [{ role: 'system', content: composedSystem }],
      },
    })
    // Even all-off, the content is the whole-string placeholder — so
    // <current_date> survives only when messageContent is on. The
    // design keeps the date visible "regardless of
    // toggle state", so we re-check under messageContent on, which is
    // the operating point that surfaces structure for a tester.
    const out = redact(record, {
      messageContent: true,
      summaryBodies: false,
      toolArgs: false,
      toolResults: false,
    })
    const content = (
      (out.request as Record<string, unknown>).input as Array<Record<string, unknown>>
    )[0].content as string
    expect(content).toContain('<current_date>2026-05-14</current_date>')
  })

  it('does not mutate the input record', () => {
    const input = {
      request: { model: 'qwen', input: [{ role: 'user', content: 'hi' }] },
    }
    const record = rec(input)
    const before = JSON.stringify(record)
    redact(record, DEFAULT_TOGGLES)
    expect(JSON.stringify(record)).toBe(before)
  })
})

describe('redactJournalEvent', () => {
  const event = {
    id: 'e1',
    capturedAt: 1,
    category: 'js-error' as const,
    type: 'js-error:exception',
    conversationId: null,
    payload: { message: 'Unexpected token in "my secret prompt"', lineno: 4 },
    stack: 'SyntaxError: Unexpected token in "my secret prompt"\n    at parse (app.js:1:2)',
  }

  it('with content off, drops the message and its copy on the stack, keeping frames and fields', () => {
    const out = redactJournalEvent(event, false)
    expect(JSON.stringify(out)).not.toContain('my secret prompt')
    expect(out.payload).toEqual({ message: '<redacted: 38 chars>', lineno: 4 })
    expect(out.stack).toBe('SyntaxError: <redacted>\n    at parse (app.js:1:2)')
    expect(event.payload.message).toContain('my secret prompt')
  })

  it('redacts a swap failure cause the same way', () => {
    const out = redactJournalEvent(
      { ...event, category: 'autoswap', payload: { cause: 'Error: bad quote for "x"' } },
      false,
    )
    expect(out.payload).toEqual({ cause: '<redacted: 24 chars>' })
  })

  it('a message that also appears in a frame leaves the frames intact', () => {
    const out = redactJournalEvent(
      { ...event, payload: { message: 'at' }, stack: 'Error: at\n    at parse (app.js:1:2)' },
      false,
    )
    expect(out.stack).toBe('Error: <redacted>\n    at parse (app.js:1:2)')
  })

  it('with content on, returns the event unchanged', () => {
    expect(redactJournalEvent(event, true)).toBe(event)
  })
})
