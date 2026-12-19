import { describe, expect, it } from 'vitest'

import { LINEAR_EXCERPT_CHARS, compactLinearIssueList } from './linear-output.ts'

// Shaped on the hosted server's `list_issues` (2026-09-28): the key in `id`,
// the UUID in `uuid`, priority as an object, nulls for unset dates.
const ISSUE = {
  id: 'TST-44',
  uuid: 'b85329f0-a6a9-759c-7e29-2267f8a5bae8',
  title: 'Throttle background sync',
  description: 'Sync keeps running.\n\n**Acceptance**\n\n* Below 20 percent, slow down',
  priority: { value: 4, name: 'Low' },
  url: 'https://linear.app/acme/issue/TST-44/throttle-background-sync',
  gitBranchName: 'person/tst-44-throttle',
  createdAt: '2026-09-28T06:04:56.769Z',
  updatedAt: '2026-09-28T06:05:00.000Z',
  archivedAt: null,
  dueDate: '2026-10-01',
  slaBreachesAt: null,
  status: 'In Progress',
  statusType: 'started',
  labels: ['Feature'],
  createdBy: 'Test Person',
  createdById: 'a33320bb-b68e-eb17-78f0-664cf615a4f4',
  assignee: 'Test Person',
  assigneeId: 'a33320bb-b68e-eb17-78f0-664cf615a4f4',
  project: 'Sync v2',
  projectId: '0b48f2fd-d2d3-cea6-19ba-7e5c8192bc2a',
  team: 'Acme',
  teamId: 'eca299e4-fe1e-b760-1db0-7f1004cf0b4d',
}

const page = (issues: unknown[], rest: Record<string, unknown> = { hasNextPage: false }) =>
  JSON.stringify({ issues, ...rest })

describe('compactLinearIssueList', () => {
  it('keeps what a list answer needs, flattens priority, and excerpts the description', () => {
    const out = JSON.parse(compactLinearIssueList(page([ISSUE]))) as { issues: unknown[] }
    expect(out.issues).toEqual([
      {
        id: 'TST-44',
        title: 'Throttle background sync',
        status: 'In Progress',
        priority: 'Low',
        assignee: 'Test Person',
        project: 'Sync v2',
        labels: ['Feature'],
        dueDate: '2026-10-01',
        updatedAt: '2026-09-28T06:05:00.000Z',
        url: 'https://linear.app/acme/issue/TST-44/throttle-background-sync',
        descriptionExcerpt: 'Sync keeps running. **Acceptance** * Below 20 percent, slow down',
      },
    ])
  })

  it('drops unset fields rather than sending nulls', () => {
    const bare = {
      id: 'TST-1',
      title: 'A',
      assignee: null,
      labels: [],
      description: '  \n ',
      dueDate: '',
      status: '',
    }
    const out = JSON.parse(compactLinearIssueList(page([bare]))) as { issues: unknown[] }
    expect(out.issues).toEqual([{ id: 'TST-1', title: 'A' }])
  })

  // One issue with no description must not send the whole page out raw.
  it('projects a page where some issues have no description', () => {
    const text = page([
      ISSUE,
      { ...ISSUE, id: 'TST-2', description: null },
      { id: 'TST-3', title: 'x' },
    ])
    const out = compactLinearIssueList(text)
    expect(out).not.toBe(text)
    const issues = (JSON.parse(out) as { issues: Array<Record<string, unknown>> }).issues
    expect(issues[1]).not.toHaveProperty('descriptionExcerpt')
    expect(issues[2]).toEqual({ id: 'TST-3', title: 'x' })
  })

  it('keeps a priority that is not an object as it came', () => {
    const out = JSON.parse(compactLinearIssueList(page([{ ...ISSUE, priority: 2 }]))) as {
      issues: Array<{ priority: unknown }>
    }
    expect(out.issues[0].priority).toBe(2)
  })

  // The model needs the cursor to ask for the next page.
  it('keeps the paging fields, and anything else beside the issues, verbatim', () => {
    const text = page([ISSUE], { hasNextPage: true, cursor: 'f152d48e', extra: { n: 1 } })
    expect(JSON.parse(compactLinearIssueList(text))).toMatchObject({
      hasNextPage: true,
      cursor: 'f152d48e',
      extra: { n: 1 },
    })
  })

  it('cuts a long description at the excerpt length, by code point', () => {
    const long = `${'a'.repeat(LINEAR_EXCERPT_CHARS - 1)}😀${'b'.repeat(50)}`
    const out = JSON.parse(compactLinearIssueList(page([{ ...ISSUE, description: long }]))) as {
      issues: Array<{ descriptionExcerpt: string }>
    }
    expect(out.issues[0].descriptionExcerpt).toBe(`${'a'.repeat(LINEAR_EXCERPT_CHARS - 1)}😀…`)
    const excerptOf = (description: string) =>
      (
        JSON.parse(compactLinearIssueList(page([{ ...ISSUE, description }]))) as {
          issues: Array<{ descriptionExcerpt: string }>
        }
      ).issues[0].descriptionExcerpt
    const exact = 'c'.repeat(LINEAR_EXCERPT_CHARS)
    expect(excerptOf(exact)).toBe(exact)
    expect(excerptOf(`${exact}c`)).toBe(`${exact}…`)
  })

  it('is much smaller than the vendor text', () => {
    const text = page(Array.from({ length: 20 }, (_, i) => ({ ...ISSUE, id: `TST-${i}` })))
    expect(compactLinearIssueList(text).length).toBeLessThan(text.length * 0.6)
  })

  // A vendor format change degrades to today's capped output, never to an
  // error or a page with issues silently missing.
  it.each([
    ['not JSON', 'Linear is down'],
    ['JSON cut short', page([ISSUE]).slice(0, 40)],
    ['a top-level array', JSON.stringify([ISSUE])],
    ['no issues key', JSON.stringify({ nodes: [ISSUE] })],
    ['issues not an array', JSON.stringify({ issues: { TST: ISSUE } })],
    ['an issue that is not an object', page([ISSUE, 'TST-2'])],
    ['an issue without a string id', page([ISSUE, { ...ISSUE, id: 7 }])],
    ['null', 'null'],
  ])('passes %s through unchanged', (_label, text) => {
    expect(compactLinearIssueList(text)).toBe(text)
  })
})
