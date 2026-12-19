import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { scrubConnectorBody, scrubConnectorEvent } from './diagnostics-scrub.ts'

beforeEach(() => vi.stubEnv('VITE_ZS_CONNECTORS', '1'))
afterEach(() => vi.unstubAllEnvs())

const PATH_ARGS = '{"path":"Private/Diagnosis.md"}'
const NOTE_TEXT = 'Path: Private/Diagnosis.md\n\nthe biopsy came back clear'

describe('diagnostics scrub', () => {
  it.each(['folder__read', 'folder__search', 'linear__get_issue'])(
    'blanks %s arguments and output in a captured request body',
    (name) => {
      const body = {
        model: 'm',
        input: [
          { type: 'message', role: 'user', content: 'hi' },
          { type: 'function_call', name, call_id: 'c1', arguments: PATH_ARGS },
          { type: 'function_call_output', call_id: 'c1', output: NOTE_TEXT },
          { type: 'function_call', name: 'zerosignal_docs', call_id: 'c2', arguments: '{"q":1}' },
          { type: 'function_call_output', call_id: 'c2', output: 'docs text' },
        ],
      }
      const out = JSON.stringify(scrubConnectorBody(body))
      expect(out).not.toContain('Diagnosis')
      expect(out).not.toContain('biopsy')
      expect(out).toContain('[connector arguments omitted]')
      expect(out).toContain(`[connector output omitted: ${NOTE_TEXT.length} chars]`)
      // Not a connector: untouched.
      expect(out).toContain('docs text')
    },
  )

  it('blanks a local-folder call across a round’s SSE events', () => {
    const ids = new Set<string>()
    const added = scrubConnectorEvent(
      {
        type: 'response.output_item.added',
        item: { type: 'function_call', id: 'fc_1', name: 'folder__read', arguments: PATH_ARGS },
      },
      ids,
    )
    const delta = scrubConnectorEvent(
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: PATH_ARGS },
      ids,
    )
    const done = scrubConnectorEvent(
      { type: 'response.function_call_arguments.done', item_id: 'fc_1', arguments: PATH_ARGS },
      ids,
    )
    expect(JSON.stringify([added, delta, done])).not.toContain('Diagnosis')
  })
})
