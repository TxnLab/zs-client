// MBPP adapter — text-code.
//
// MBPP (google-research-datasets/mbpp, CC-BY-4.0) is human-authored "write a
// function to …" programming tasks. We take ONLY the natural-language task
// description (`text`, or `prompt` in the sanitized split); the `code`,
// `test_list`, and `test_setup_code` fields are reference solutions / harness
// and are discarded (user-prompts-only). Phrasing is terse ("Write a python
// function to …"), which is itself a useful realism check on the text-code
// route.

import type { EvalRecord } from '../types.ts'
import { loadRows, pickString } from './_io.ts'

export async function adaptMbpp(
  path: string,
  opts: { limit?: number } = {},
): Promise<EvalRecord[]> {
  const rows = await loadRows(path)
  const out: EvalRecord[] = []
  for (const row of rows) {
    const text = pickString(row, ['text', 'prompt'])
    if (!text) continue
    out.push({
      prompt: text,
      expectedRoute: 'text-code',
      source: 'mbpp',
    })
    if (opts.limit && out.length >= opts.limit) break
  }
  return out
}
