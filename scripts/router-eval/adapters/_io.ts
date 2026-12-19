// Shared row-loading for dataset adapters.
//
// Adapters read from developer-provided local paths under
// `scripts/router-eval/data/` (gitignored — raw dataset contents are never
// committed; see README's licence discipline). HuggingFace datasets are
// distributed as parquet, but the convenient text-only export is JSON Lines
// (one JSON object per line) or a JSON array, e.g. via the datasets-server
// `/rows` endpoint or `datasets` -> `to_json`. We accept both.

import { readFile } from 'node:fs/promises'

/** Load rows from a `.jsonl` (one object per line) or `.json` (array, or
 *  `{ rows: [...] }`, or `{ rows: [{ row: {...} }] }` datasets-server shape).
 *  Returns a flat array of row objects. */
export async function loadRows(path: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(path, 'utf8')
  const trimmed = raw.trimStart()

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const parsed = JSON.parse(raw) as unknown
    return normaliseRowContainer(parsed)
  }

  // JSON Lines
  const out: Record<string, unknown>[] = []
  for (const line of raw.split('\n')) {
    const t = line.trim()
    if (!t) continue
    out.push(JSON.parse(t) as Record<string, unknown>)
  }
  return out
}

function normaliseRowContainer(parsed: unknown): Record<string, unknown>[] {
  if (Array.isArray(parsed)) {
    // Could be [{...}] or datasets-server [{ row: {...} }].
    return parsed.map((r) =>
      r && typeof r === 'object' && 'row' in r
        ? ((r as { row: Record<string, unknown> }).row ?? (r as Record<string, unknown>))
        : (r as Record<string, unknown>),
    )
  }
  if (parsed && typeof parsed === 'object' && 'rows' in parsed) {
    const rows = (parsed as { rows: unknown[] }).rows
    return normaliseRowContainer(rows)
  }
  throw new Error('Unrecognised JSON container shape; expected array or { rows: [...] }')
}

/** First string-valued field present, by preference order. */
export function pickString(row: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = row[k]
    if (typeof v === 'string' && v.trim().length > 0) return v
  }
  return null
}
