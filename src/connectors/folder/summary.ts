// The one-line description of an indexed folder that Settings → Connectors and
// the composer's + menu both show beside its name: "1,280 files" for a vault,
// "project · 212 files (code not searched yet)" for a project. Files are notes
// and documents (PDF, Word, HTML); code is counted, not searched.

import type { FolderStats } from './store.ts'

export function folderSummary(stats: Pick<FolderStats, 'notes' | 'profile' | 'skipped'>): string {
  const files = `${stats.notes.toLocaleString()} file${stats.notes === 1 ? '' : 's'}`
  // A vault is what the connector was, so it goes unlabelled.
  if (stats.profile === 'vault') return files
  const code = stats.skipped.code > 0 ? ' (code not searched yet)' : ''
  return `${stats.profile} · ${files}${code}`
}
