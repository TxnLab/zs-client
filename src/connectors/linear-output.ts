// Linear's `list_issues` result, cut down to what a list answer needs.
//
// The hosted server returns every issue with its full description, UUIDs,
// branch name, SLA timestamps and creator/assignee/team ids: about 1.2k
// characters an issue, so a default page of 50 is ~60–125 KB against the 12k
// output cap, and the cap cut it mid-JSON. This runs on the vendor's text
// BEFORE the cap (formatConnectorResult), so the text the review card shows,
// the text the presenter parses and the text the model is sent stay one and
// the same. The full issue is one linear__get_issue away, which stays
// unprojected.
//
// Measured on the test workspace's 44-issue page (2026-09-28): raw 52.6k;
// projected with this excerpt, ~475 an issue, largest 565, so the default
// page of LINEAR_LIST_DEFAULT_LIMIT is ~9.5k.

/** Characters of description kept per issue, before the ellipsis. */
export const LINEAR_EXCERPT_CHARS = 160

/** The page size when the model gives none (Linear's own default is 50). */
export const LINEAR_LIST_DEFAULT_LIMIT = 20

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function excerpt(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const flat = v.replace(/\s+/g, ' ').trim()
  if (flat === '') return undefined
  // By code point, so an emoji is never split into a lone surrogate.
  const chars = Array.from(flat)
  if (chars.length <= LINEAR_EXCERPT_CHARS) return flat
  return `${chars.slice(0, LINEAR_EXCERPT_CHARS).join('').trimEnd()}…`
}

function present(v: unknown): boolean {
  return v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0)
}

function compactIssue(issue: Record<string, unknown>): Record<string, unknown> {
  const priority = isRecord(issue.priority) ? issue.priority.name : issue.priority
  const fields: Record<string, unknown> = {
    id: issue.id,
    title: issue.title,
    status: issue.status,
    priority,
    assignee: issue.assignee,
    project: issue.project,
    labels: issue.labels,
    dueDate: issue.dueDate,
    updatedAt: issue.updatedAt,
    url: issue.url,
    descriptionExcerpt: excerpt(issue.description),
  }
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => present(v)))
}

/**
 * The compact page, or `text` unchanged when it isn't the shape this knows
 * (not JSON, no `issues` array, an issue without a string `id`): a vendor
 * format change must degrade to today's capped output, never to an error or
 * to a page with issues silently missing.
 */
export function compactLinearIssueList(text: string): string {
  try {
    const page: unknown = JSON.parse(text)
    if (!isRecord(page) || !Array.isArray(page.issues)) return text
    const issues: unknown[] = page.issues
    if (!issues.every((i) => isRecord(i) && typeof i.id === 'string')) return text
    // Everything beside the issues is paging (`hasNextPage`, `cursor`) and is
    // kept verbatim: the model needs the cursor to ask for the next page.
    return JSON.stringify({
      ...page,
      issues: (issues as Record<string, unknown>[]).map(compactIssue),
    })
  } catch {
    return text
  }
}
