// What kind of folder the user picked, detected at index time so they never
// have to say: a note vault, a code project, or both. It only labels the
// folder in phase 1 (code files are counted, not searched); phase 2 will use
// it to decide which tools a folder offers.

export type FolderProfile = 'vault' | 'project' | 'mixed'

/** What the folder's root holds. */
export interface RootMarkers {
  /** `.obsidian/`: an Obsidian vault. */
  obsidian: boolean
  /** `.git`: version control, which vaults use too, so only a weak sign of code. */
  git: boolean
  /** `package.json`, `go.mod`, `Cargo.toml` or `pyproject.toml`: a project. */
  manifest: boolean
}

/** Below this many code files, code is incidental (a script or two in a vault). */
const CODE_FLOOR = 20

export function classifyFolder(
  markers: RootMarkers,
  counts: { notes: number; code: number },
): FolderProfile {
  const { notes, code } = counts
  const share = code + notes === 0 ? 0 : code / (code + notes)
  const codeHeavy = code >= CODE_FLOOR && share >= 0.5
  const codeSome = code >= CODE_FLOOR && share >= 0.2
  if (markers.obsidian && markers.manifest) return 'mixed'
  if (markers.manifest) return 'project'
  if (markers.obsidian) return codeHeavy ? 'mixed' : 'vault'
  if (codeHeavy || (markers.git && codeSome)) return 'project'
  if (codeSome) return 'mixed'
  return 'vault'
}
