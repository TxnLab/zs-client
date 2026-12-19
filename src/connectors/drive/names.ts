// Picked files' names by id, for the request card: a drive__read call carries
// only the id, and "File: Q4 planning memo" is what the user can judge. Filled
// by the Drive session whenever it reads the sealed picked set; import-free, so
// the presenters can ask without loading anything of Drive's.

let names: ReadonlyMap<string, string> = new Map()

export function setPickedNames(files: ReadonlyArray<{ id: string; name: string }>): void {
  names = new Map(files.map((f) => [f.id, f.name]))
}

export function pickedName(id: string): string | undefined {
  return names.get(id)
}
