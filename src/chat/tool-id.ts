// Kept import-free so the connectors graph can use it without pulling in the
// tool table's icons and tool modules (chat/tool-vocabulary.ts).

/**
 * A tool id as words: "zs_image_generation" → "image generation",
 * "vendor__list_items" → "list items". Prefixes say who runs the tool, which
 * the row's icon already does.
 */
export function humanizeToolId(id: string): string {
  const bare = id
    .replace(/^(zs|hayai)_/, '')
    .replace(/^[a-z0-9]+__/, '')
    .replace(/[_\-.]+/g, ' ')
    .trim()
  return bare.length > 0 ? bare.toLowerCase() : 'a tool'
}
