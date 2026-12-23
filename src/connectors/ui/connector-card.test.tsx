import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RequestPrompt, ReviewPrompt } from '../approvals/turn-store.ts'
import { turnStore } from '../approvals/turn-store.ts'
import type { RunPhase, RunSegment } from '@/chat/step-run'
import type { ToolCallItem } from '@/state/conversation/response-item'
import { batchRequestTitle, ConnectorPromptCard } from './connector-card'
import {
  ConnectorPromptTail,
  ConnectorStepRun,
  roundPhrase,
  SourceChips,
  summarizeConnectorRun,
} from './connector-activity'

/** A run as the thread holds it: its timeline's open state kept above it. */
function HeldRun(props: Omit<Parameters<typeof ConnectorStepRun>[0], 'open' | 'onOpenChange'>) {
  const [open, setOpen] = useState(false)
  return <ConnectorStepRun {...props} open={open} onOpenChange={setOpen} />
}

/** One run of nothing but lookups, settled, as the thread renders it. */
function ConnectorActivityGroup({
  items,
  ...rest
}: {
  messageId: string
  items: readonly ToolCallItem[]
  messageItems?: readonly ToolCallItem[]
  streaming: boolean
  finished?: boolean
  onAskAgain: (() => void) | null
}) {
  return (
    <HeldRun
      segments={[{ type: 'connector', items: [...items] }]}
      phase={{ kind: 'settled' }}
      liveToolName={null}
      {...rest}
    />
  )
}

afterEach(() => {
  cleanup()
  turnStore.reset()
})

const base = {
  key: 'm:c1',
  messageId: 'm',
  conversationId: 'conv',
  callId: 'c1',
  itemId: 'fc_1',
  vendor: 'linear' as const,
  deadline: Date.now() + 60_000,
}

const request = (over: Partial<RequestPrompt> = {}): RequestPrompt => ({
  ...base,
  stage: 'request',
  tool: 'linear__list_issues',
  args: { assignee: 'me', query: 'q'.repeat(150) },
  ...over,
})

const review = (over: Partial<ReviewPrompt> = {}): ReviewPrompt => ({
  ...base,
  stage: 'review',
  tool: 'linear__list_issues',
  args: {},
  sent: JSON.stringify({
    issues: [{ identifier: 'TST-1', title: 'First', url: 'https://linear.app/x/issue/TST-1' }],
  }),
  attested: null,
  ...over,
})

describe('the request card', () => {
  it('asks in our words, shortens long values, and keeps them whole in Details', () => {
    render(<ConnectorPromptCard prompts={[request()]} onAnswer={vi.fn()} />)
    const card = screen.getByTestId('connector-request-card')
    expect(within(card).getByText('Search your Linear issues?')).toBeTruthy()
    expect(within(card).getByText('you')).toBeTruthy()
    expect(screen.queryByTestId('connector-card-details')).toBeNull()
    fireEvent.click(screen.getByTestId('connector-card-details-toggle'))
    expect(screen.getByTestId('connector-card-details').textContent).toContain('q'.repeat(150))
  })

  it('answers deny and allow once', () => {
    const onAnswer = vi.fn()
    render(<ConnectorPromptCard prompts={[request()]} onAnswer={onAnswer} />)
    fireEvent.click(screen.getByTestId('connector-deny'))
    fireEvent.click(screen.getByTestId('connector-allow'))
    fireEvent.click(screen.getByTestId('connector-always-mobile'))
    fireEvent.click(screen.getByTestId('connector-always-chat-mobile'))
    expect(onAnswer.mock.calls.map(([m]) => [...m.values()][0])).toEqual([
      'deny',
      'allow',
      'always-chat',
    ])
  })

  it('offers no "always" when the card gates a write', () => {
    render(<ConnectorPromptCard prompts={[request()]} onAnswer={vi.fn()} allowAlways={false} />)
    expect(screen.queryByTestId('connector-always')).toBeNull()
    expect(screen.queryByTestId('connector-always-mobile')).toBeNull()
  })

  it('the fallback names the tool and shows raw parameters', () => {
    render(
      <ConnectorPromptCard
        prompts={[request({ tool: 'linear__list_cycles', args: { team: 'ENG' } })]}
        onAnswer={vi.fn()}
      />,
    )
    const card = screen.getByTestId('connector-request-card')
    // The card is the checkpoint for what goes to the vendor, so it names
    // the tool as it is (the thread's rows never do).
    expect(card.textContent).toContain('Run linear__list_cycles in Linear')
    expect(within(card).getByText('team')).toBeTruthy()
  })
})

describe('the review card', () => {
  it('counts what is sent and shows exactly it under Full result', () => {
    const prompt = review()
    render(<ConnectorPromptCard prompts={[prompt]} onAnswer={vi.fn()} />)
    expect(screen.getByTestId('connector-review-count').textContent).toBe(
      `1 issue · ${prompt.sent.length} characters`,
    )
    expect(screen.queryByTestId('connector-review-full')).toBeNull()
    fireEvent.click(screen.getByTestId('connector-review-full-toggle'))
    expect(screen.getByTestId('connector-review-full').textContent).toBe(prompt.sent)
    expect(screen.getByText('The operator you route to will see this.')).toBeTruthy()
  })

  it('extraction failure: says so, opens Full result, and Send still works', () => {
    const onAnswer = vi.fn()
    render(<ConnectorPromptCard prompts={[review({ sent: 'garbled' })]} onAnswer={onAnswer} />)
    expect(screen.getByTestId('connector-review-extraction-failed')).toBeTruthy()
    expect(screen.getByTestId('connector-review-full').textContent).toBe('garbled')
    fireEvent.click(screen.getByTestId('connector-send'))
    fireEvent.click(screen.getByTestId('connector-dont-send'))
    expect(onAnswer.mock.calls.map(([m]) => [...m.values()][0])).toEqual(['send', 'dont-send'])
  })

  it('names the lookup it reviews, so parallel cards can be told apart', () => {
    render(
      <ConnectorPromptCard
        prompts={[
          review({ tool: 'folder__search', vendor: 'folder', args: { query: 'cafe plans' } }),
        ]}
        onAnswer={vi.fn()}
      />,
    )
    expect(screen.getByTestId('connector-review-call').textContent).toBe(
      'Search your folder · “cafe plans”',
    )
    fireEvent.click(screen.getByTestId('connector-card-details-toggle'))
    expect(screen.getByTestId('connector-card-details').textContent).toContain('cafe plans')
  })

  it('says the operator will see it on a node that isn’t attested', () => {
    render(<ConnectorPromptCard prompts={[review()]} onAnswer={vi.fn()} />)
    expect(screen.getByText('The operator you route to will see this.')).toBeTruthy()
    expect(screen.queryByTestId('connector-review-attested')).toBeNull()
  })

  it('drops the operator line on a sealed-local node, and names no host (1i)', () => {
    render(
      <ConnectorPromptCard
        prompts={[review({ attested: { kind: 'sealed-local' } })]}
        onAnswer={vi.fn()}
      />,
    )
    expect(screen.queryByText('The operator you route to will see this.')).toBeNull()
    expect(screen.queryByTestId('connector-review-attested')).toBeNull()
  })

  it('names the upstream host on a passthrough node, in place of the operator line (1i)', () => {
    render(
      <ConnectorPromptCard
        prompts={[review({ attested: { kind: 'passthrough', upstreamHost: 'api.x.ai' } })]}
        onAnswer={vi.fn()}
      />,
    )
    expect(screen.queryByText('The operator you route to will see this.')).toBeNull()
    expect(screen.getByTestId('connector-review-attested').textContent).toBe(
      "Goes to api.x.ai through an attested node. The operator can't read it; the provider " +
        'confirms zero data retention.',
    )
  })

  // Tinfoil is admitted on the node's appraisal of its enclave, not on a
  // retention header, so the card must not say the provider confirms one.
  it('says the node checked the enclave on a Tinfoil passthrough', () => {
    render(
      <ConnectorPromptCard
        prompts={[
          review({ attested: { kind: 'passthrough', upstreamHost: 'inference.tinfoil.sh' } }),
        ]}
        onAnswer={vi.fn()}
      />,
    )
    expect(screen.getByTestId('connector-review-attested').textContent).toBe(
      "Goes to inference.tinfoil.sh through an attested node. The operator can't read it; the " +
        "node checked the provider's enclave before sending.",
    )
  })

  // The gateway only relays, so the card must not say the content goes to it.
  it('says the model’s enclave was checked on a Tinfoil gateway', () => {
    render(
      <ConnectorPromptCard
        prompts={[
          review({
            attested: { kind: 'passthrough', upstreamHost: 'inference-gateway.tinfoil.sh' },
          }),
        ]}
        onAnswer={vi.fn()}
      />,
    )
    expect(screen.getByTestId('connector-review-attested').textContent).toBe(
      'Goes encrypted through inference-gateway.tinfoil.sh to the enclave that runs the model. ' +
        "The operator can't read it; the node checked that enclave before sending.",
    )
  })

  it('gives no reason for a host the gate has no route for', () => {
    render(
      <ConnectorPromptCard
        prompts={[review({ attested: { kind: 'passthrough', upstreamHost: 'example.com' } })]}
        onAnswer={vi.fn()}
      />,
    )
    expect(screen.getByTestId('connector-review-attested').textContent).toBe(
      "Goes to example.com through an attested node. The operator can't read it.",
    )
  })
})

describe('chips', () => {
  it('link out with an arrow when the item has a link, and are plain when it does not', () => {
    render(
      <SourceChips
        vendor="linear"
        items={[
          { id: 'TST-1', title: 'A', link: 'https://linear.app/x/issue/TST-1' },
          { title: 'Sprint 41 retro' },
        ]}
      />,
    )
    const link = screen.getByTestId('connector-chip-link') as HTMLAnchorElement
    expect(link.href).toBe('https://linear.app/x/issue/TST-1')
    expect(link.rel).toBe('noopener noreferrer')
    expect(link.querySelector('svg')).not.toBeNull()
    const plain = screen.getByTestId('connector-chip-plain')
    expect(plain.tagName).toBe('SPAN')
    expect(plain.textContent).toBe('Sprint 41 retro')
  })

  it('none when there are no items', () => {
    render(<SourceChips vendor="folder" items={[]} />)
    expect(screen.queryByTestId('connector-chips')).toBeNull()
  })
})

/**
 * A row as it reads: an outcome row is "Read a file · You denied it" (the
 * dot is decoration, hidden from assistive tech), anything else its text.
 */
function rowText(line: HTMLElement): string {
  const label = line.querySelector('[data-testid="connector-line-label"]')
  const outcome = line.querySelector('[data-testid="connector-outcome-text"]')
  if (!label || !outcome) return line.textContent ?? ''
  const ask = line.querySelector('[data-testid="connector-ask-again"]') ? ' · Ask again' : ''
  return `${label.textContent} · ${outcome.textContent}${ask}`
}
const rowTexts = () => screen.getAllByTestId('connector-line').map(rowText)

describe('activity lines', () => {
  const item = (over: Partial<ToolCallItem> = {}): ToolCallItem => ({
    type: 'tool_call',
    id: 'fc_1',
    name: 'linear__list_issues',
    arguments: '',
    ...over,
  })

  it('a saved decision reads as it ended, after a reload', () => {
    const onAskAgain = vi.fn()
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[item({ connectorDecision: 'expired' })]}
        streaming={false}
        onAskAgain={onAskAgain}
      />,
    )
    expect(rowTexts()).toEqual(['Search your Linear issues · Not answered in time · Ask again'])
    fireEvent.click(screen.getByTestId('connector-ask-again'))
    expect(onAskAgain).toHaveBeenCalled()
  })

  // #3a: the row keeps the lookup's own mark, dimmed rather than replaced, and
  // trails how it ended with the outcome's icon.
  it.each([
    ['denied', 'You denied it'],
    ['not-sent', 'Not sent'],
    ['expired', 'Not answered in time'],
    ['limit', 'Lookup limit reached'],
    ['budget', 'Reading budget used up'],
    ['not-run', 'Not run'],
  ] as const)(
    'a %s outcome row: the mark at 0.6, the action, then the outcome',
    (decision, text) => {
      render(
        <ConnectorActivityGroup
          messageId="m"
          items={[item({ name: 'notion__search', connectorDecision: decision })]}
          streaming={false}
          onAskAgain={() => {}}
        />,
      )
      const line = screen.getByTestId('connector-line')
      expect(line.getAttribute('data-state')).toBe(decision)
      expect(rowText(line)).toBe(
        `Search your Notion pages · ${text}${decision === 'expired' ? ' · Ask again' : ''}`,
      )
      const mark = line.querySelector('[data-mark="notion"]')
      expect(mark).not.toBeNull()
      expect(mark?.parentElement?.className).toContain('opacity-60')
      expect(within(line).getByTestId('connector-outcome').querySelector('svg')).not.toBeNull()
    },
  )

  // A1: a call a limit kept from running never reads as a completed lookup,
  // live or after a reload, and a stale live state can't override it.
  it.each([
    ['limit', 'Search your Linear issues · Lookup limit reached'],
    ['budget', 'Search your Linear issues · Reading budget used up'],
  ] as const)('a %s decision reads as not run', (decision, text) => {
    turnStore.setActivity({
      key: 'm:c1',
      messageId: 'm',
      callId: 'c1',
      itemId: 'fc_1',
      vendor: 'linear',
      tool: 'linear__list_issues',
      status: 'waiting',
    })
    for (const streaming of [true, false]) {
      const { unmount } = render(
        <ConnectorActivityGroup
          messageId="m"
          items={[item({ connectorDecision: decision })]}
          streaming={streaming}
          onAskAgain={() => {}}
        />,
      )
      const line = screen.getByTestId('connector-line')
      expect(rowText(line)).toBe(text)
      expect(line.getAttribute('data-state')).toBe(decision)
      expect(screen.queryByTestId('connector-ask-again')).toBeNull()
      unmount()
    }
  })

  it('a saved call with no live state shows its done phrase, no chips; a denied one its own line', () => {
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[item({ connectorDecision: 'denied' }), item({ id: 'fc_1:c2' })]}
        streaming={false}
        onAskAgain={null}
      />,
    )
    // In arrival order: the denied lookup keeps its place.
    expect(rowTexts()).toEqual([
      'Search your Linear issues · You denied it',
      'Searched your Linear issues',
    ])
    expect(screen.queryByTestId('connector-chips')).toBeNull()
  })

  it('live chips come from the turn store; an open prompt sits in the call’s place', () => {
    turnStore.setActivity({
      key: 'm:c1',
      messageId: 'm',
      callId: 'c1',
      itemId: 'fc_1',
      vendor: 'linear',
      tool: 'linear__list_issues',
      status: 'done',
      items: [{ id: 'TST-9', title: 't', link: 'https://linear.app/x' }],
      trusted: 'chat',
    })
    render(
      <ConnectorActivityGroup messageId="m" items={[item()]} streaming={false} onAskAgain={null} />,
    )
    const line = screen.getByTestId('connector-line')
    expect(line.textContent).toContain('Searched your Linear issues · allowed in this chat')
    expect(screen.getByTestId('connector-chip-link').textContent).toContain('TST-9')
  })

  it('says a lookup the turn ended before running was not run, and a failed one failed', () => {
    turnStore.setActivity({
      key: 'm:c1',
      messageId: 'm',
      callId: 'c1',
      itemId: 'fc_1',
      vendor: 'linear',
      tool: 'linear__list_issues',
      status: 'waiting',
    })
    turnStore.setActivity({
      key: 'm:c2',
      messageId: 'm',
      callId: 'c2',
      itemId: 'fc_1:c2',
      vendor: 'linear',
      tool: 'linear__get_issue',
      status: 'failed',
    })
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[item(), item({ id: 'fc_1:c2', name: 'linear__get_issue' })]}
        streaming={false}
        onAskAgain={null}
      />,
    )
    expect(rowTexts()).toEqual([
      'Search your Linear issues · Not run',
      'Read a Linear issue · Failed',
    ])
  })

  it('a turn cut off before it recorded an end says interrupted, and can be asked again', () => {
    const onAskAgain = vi.fn()
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[item()]}
        streaming={false}
        finished={false}
        onAskAgain={onAskAgain}
      />,
    )
    expect(rowTexts()).toEqual(['Search your Linear issues · Interrupted · Ask again'])
    fireEvent.click(screen.getByTestId('connector-ask-again'))
    expect(onAskAgain).toHaveBeenCalled()
  })

  it('merges consecutive lookups of one tool into one row, chips combined, five then +N', () => {
    for (const i of [1, 2, 3]) {
      turnStore.setActivity({
        key: `m:c${i}`,
        messageId: 'm',
        callId: `c${i}`,
        itemId: `fc_${i}`,
        vendor: 'linear',
        tool: 'linear__get_issue',
        status: 'done',
        items: [
          { id: `TST-${i}`, title: 't', link: `https://linear.app/x/issue/TST-${i}` },
          { id: `TST-${i}0`, title: 't' },
        ],
      })
    }
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[1, 2, 3].map((i) => item({ id: `fc_${i}`, name: 'linear__get_issue' }))}
        streaming={false}
        onAskAgain={null}
      />,
    )
    const row = screen.getByTestId('connector-line')
    expect(row.getAttribute('data-count')).toBe('3')
    expect(screen.getByTestId('connector-group-summary').textContent).toBe('Read 3 Linear issues')
    const combined = within(row).getAllByTestId('connector-chips')[0]
    expect(combined.parentElement).toBe(row)
    expect(within(combined).getAllByTestId(/connector-chip-/)).toHaveLength(5)
    expect(within(combined).getByTestId('step-chip-more').textContent).toBe('+1')
    // Issue ids read in mono, with the arrow when linked.
    const linked = within(combined).getAllByTestId('connector-chip-link')[0]
    expect(linked.querySelector('.font-mono')?.textContent).toBe('TST-1')
    expect(linked.querySelector('svg')).not.toBeNull()
  })

  it('a merged row tags trust only when all its lookups share it, and shows a shared item once', () => {
    const issue = { id: 'TST-1', title: 't', link: 'https://linear.app/x/issue/TST-1' }
    for (const [i, trusted] of [
      [1, 'all'],
      [2, undefined],
    ] as const) {
      turnStore.setActivity({
        key: `m:c${i}`,
        messageId: 'm',
        callId: `c${i}`,
        itemId: `fc_${i}`,
        vendor: 'linear',
        tool: 'linear__list_issues',
        status: 'done',
        items: [issue],
        ...(trusted ? { trusted } : {}),
      })
    }
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[1, 2].map((i) => item({ id: `fc_${i}` }))}
        streaming={false}
        onAskAgain={null}
      />,
    )
    // One was approved once: the row can't claim "allowed in every chat".
    expect(screen.getByTestId('connector-group-summary').textContent).toBe(
      'Searched your Linear issues · 2 lookups',
    )
    const row = screen.getByTestId('connector-line')
    const combined = within(row).getAllByTestId('connector-chips')[0]
    expect(within(combined).getAllByTestId('connector-chip-link')).toHaveLength(1)
  })

  it('a search merged with another of its kind says how many', () => {
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[item(), item({ id: 'fc_2' })]}
        streaming={false}
        onAskAgain={null}
      />,
    )
    expect(screen.getByTestId('connector-group-summary').textContent).toBe(
      'Searched your Linear issues · 2 lookups',
    )
  })

  it('summarizes a run generically', () => {
    expect(
      summarizeConnectorRun([
        item(),
        item({ id: 'b', name: 'linear__get_issue' }),
        item({ id: 'c', name: 'notion__fetch' }),
      ]),
    ).toBe('3 lookups · Linear, Notion')
  })
})

describe('the batched request card (v3)', () => {
  const read = (i: number, over: Partial<RequestPrompt> = {}): RequestPrompt =>
    request({
      key: `m:r${i}`,
      callId: `r${i}`,
      itemId: `fc_r${i}`,
      vendor: 'folder',
      tool: 'folder__read',
      args: { path: `Notes/${i}.md` },
      ...over,
    })
  const answersOf = (onAnswer: ReturnType<typeof vi.fn>) =>
    Object.fromEntries(onAnswer.mock.calls.at(-1)![0] as Map<string, string>)

  it('titles a round by its tool, its connector, or neither', () => {
    const { unmount } = render(
      <ConnectorPromptCard prompts={[0, 1, 2, 3, 4, 5].map((i) => read(i))} onAnswer={vi.fn()} />,
    )
    expect(screen.getByText('Read 6 files?')).toBeTruthy()
    unmount()
    const linear = [
      request({ key: 'm:a', callId: 'a', itemId: 'fc_a' }),
      request({
        key: 'm:b',
        callId: 'b',
        itemId: 'fc_b',
        tool: 'linear__get_issue',
        args: { id: 'TST-1' },
      }),
    ]
    const second = render(<ConnectorPromptCard prompts={linear} onAnswer={vi.fn()} />)
    expect(screen.getByText('Allow 2 Linear lookups?')).toBeTruthy()
    second.unmount()
    render(
      <ConnectorPromptCard
        prompts={[
          linear[0],
          request({
            key: 'm:n',
            callId: 'n',
            itemId: 'fc_n',
            vendor: 'notion',
            tool: 'notion__fetch',
            args: { id: 'Roadmap' },
          }),
        ]}
        onAnswer={vi.fn()}
      />,
    )
    expect(screen.getByText('Allow 2 lookups?')).toBeTruthy()
    expect(screen.getByText('Read a Notion page · Roadmap')).toBeTruthy()
  })

  it('an unchecked line won’t run; the rest are allowed, and the count follows', () => {
    const onAnswer = vi.fn()
    render(<ConnectorPromptCard prompts={[0, 1, 2].map((i) => read(i))} onAnswer={onAnswer} />)
    fireEvent.click(screen.getAllByTestId('connector-card-line-check')[1])
    expect(screen.getAllByTestId('connector-card-line-off').map((l) => l.textContent)).toEqual([
      "Won't run",
    ])
    expect(screen.getByTestId('connector-allow').textContent).toBe('Allow 2')
    fireEvent.click(screen.getByTestId('connector-allow'))
    expect(answersOf(onAnswer)).toEqual({ 'm:r0': 'allow', 'm:r1': 'deny', 'm:r2': 'allow' })
    fireEvent.click(screen.getByTestId('connector-deny'))
    expect(answersOf(onAnswer)).toEqual({ 'm:r0': 'deny', 'm:r1': 'deny', 'm:r2': 'deny' })
  })

  it('a line opens to its arguments and the exact JSON', () => {
    render(<ConnectorPromptCard prompts={[0, 1].map((i) => read(i))} onAnswer={vi.fn()} />)
    expect(screen.queryByTestId('connector-card-args')).toBeNull()
    fireEvent.click(screen.getAllByTestId('connector-card-line-toggle')[1])
    expect(screen.getByTestId('connector-card-args').textContent).toContain('Notes/1.md')
    fireEvent.click(screen.getByTestId('connector-card-details-toggle'))
    expect(screen.getByTestId('connector-card-details').textContent).toContain(
      '"path": "Notes/1.md"',
    )
  })

  it('above eight lines, shows six; the folded ones never run until shown', () => {
    const onAnswer = vi.fn()
    render(
      <ConnectorPromptCard
        prompts={[...Array(9).keys()].map((i) => read(i))}
        onAnswer={onAnswer}
      />,
    )
    expect(screen.getAllByTestId('connector-card-line')).toHaveLength(6)
    expect(screen.getByTestId('connector-allow').textContent).toBe('Allow 6')
    fireEvent.click(screen.getByTestId('connector-allow'))
    expect(answersOf(onAnswer)).toMatchObject({ 'm:r5': 'allow', 'm:r6': 'deny', 'm:r8': 'deny' })
    fireEvent.click(screen.getByTestId('connector-card-show-more'))
    expect(screen.getAllByTestId('connector-card-line')).toHaveLength(9)
    // Shown now: checked, like the rest.
    expect(screen.getByTestId('connector-allow').textContent).toBe('Allow 9')
  })

  it('a folded review line is never sent until shown', () => {
    const onAnswer = vi.fn()
    const prompts = [...Array(9).keys()].map((i) =>
      review({ key: `m:v${i}`, callId: `v${i}`, itemId: `fc_v${i}`, sent: `r${i}` }),
    )
    render(<ConnectorPromptCard prompts={prompts} onAnswer={onAnswer} />)
    expect(screen.getByTestId('connector-send').textContent).toBe('Send 6')
    fireEvent.click(screen.getByTestId('connector-send'))
    expect(answersOf(onAnswer)).toMatchObject({ 'm:v0': 'send', 'm:v8': 'dont-send' })
  })

  it('the mobile sheet grants a scope for the checked connectors only', () => {
    const onAnswer = vi.fn()
    render(
      <ConnectorPromptCard
        prompts={[
          request({ key: 'm:a', callId: 'a', itemId: 'fc_a' }),
          request({
            key: 'm:n',
            callId: 'n',
            itemId: 'fc_n',
            vendor: 'notion',
            tool: 'notion__fetch',
            args: { id: 'R' },
          }),
        ]}
        onAnswer={onAnswer}
      />,
    )
    fireEvent.click(screen.getAllByTestId('connector-card-line-check')[1])
    fireEvent.click(screen.getByTestId('connector-always-mobile'))
    const sheet = screen.getByTestId('connector-always-sheet')
    expect(sheet.textContent).toContain('Always allow Linear')
    expect(sheet.textContent).not.toContain('Notion')
    expect(sheet.textContent).toContain('In every chat')
    fireEvent.click(screen.getByTestId('connector-always-reply-mobile'))
    expect(answersOf(onAnswer)).toEqual({ 'm:a': 'always-reply', 'm:n': 'deny' })
  })

  it('the menu names every checked connector', () => {
    render(
      <ConnectorPromptCard
        prompts={[
          request({ key: 'm:a', callId: 'a', itemId: 'fc_a' }),
          request({
            key: 'm:n',
            callId: 'n',
            itemId: 'fc_n',
            vendor: 'notion',
            tool: 'notion__fetch',
            args: { id: 'R' },
          }),
        ]}
        onAnswer={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('connector-always-mobile'))
    expect(screen.getByTestId('connector-always-sheet').textContent).toContain(
      'Always allow Linear and Notion',
    )
  })

  it('with nothing checked, neither Allow nor Always allow can be chosen', () => {
    render(<ConnectorPromptCard prompts={[0, 1].map((i) => read(i))} onAnswer={vi.fn()} />)
    for (const box of screen.getAllByTestId('connector-card-line-check')) fireEvent.click(box)
    for (const id of [
      'connector-allow',
      'connector-allow-mobile',
      'connector-always',
      'connector-always-mobile',
    ]) {
      expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(true)
    }
    expect((screen.getByTestId('connector-deny') as HTMLButtonElement).disabled).toBe(false)
  })

  it('the single-lookup card offers "for this reply" too', () => {
    const onAnswer = vi.fn()
    render(<ConnectorPromptCard prompts={[request()]} onAnswer={onAnswer} />)
    fireEvent.click(screen.getByTestId('connector-always-mobile'))
    fireEvent.click(screen.getByTestId('connector-always-reply-mobile'))
    expect(answersOf(onAnswer)).toEqual({ 'm:c1': 'always-reply' })
  })
})

describe('the batched review card (v3)', () => {
  const file = (i: number, sent: string, over: Partial<ReviewPrompt> = {}): ReviewPrompt =>
    review({
      key: `m:v${i}`,
      callId: `v${i}`,
      itemId: `fc_v${i}`,
      vendor: 'folder',
      tool: 'folder__read',
      args: { path: `Notes/${i}.md` },
      sent,
      ...over,
    })
  const issues = (n: number) =>
    JSON.stringify({
      issues: [...Array(n).keys()].map((i) => ({ identifier: `TST-${i}`, title: `T${i}` })),
    })

  it('counts the checked lines, and an unchecked one is not sent', () => {
    const onAnswer = vi.fn()
    const a = review({ key: 'm:a', callId: 'a', itemId: 'fc_a', sent: issues(2) })
    const b = review({ key: 'm:b', callId: 'b', itemId: 'fc_b', sent: issues(3) })
    render(<ConnectorPromptCard prompts={[a, b]} onAnswer={onAnswer} />)
    expect(screen.getByText('Send these to the model?')).toBeTruthy()
    expect(screen.getByTestId('connector-review-count').textContent).toBe(
      `5 issues · ${(a.sent.length + b.sent.length).toLocaleString('en-US')} characters`,
    )
    fireEvent.click(screen.getAllByTestId('connector-card-line-check')[0])
    expect(screen.getByTestId('connector-card-line-off').textContent).toBe('Not sent')
    expect(screen.getByTestId('connector-review-count').textContent).toBe(
      `3 issues · ${b.sent.length.toLocaleString('en-US')} characters`,
    )
    fireEvent.click(screen.getByTestId('connector-send'))
    expect(Object.fromEntries(onAnswer.mock.calls[0][0])).toEqual({
      'm:a': 'dont-send',
      'm:b': 'send',
    })
    fireEvent.click(screen.getByTestId('connector-dont-send'))
    expect(Object.fromEntries(onAnswer.mock.calls[1][0])).toEqual({
      'm:a': 'dont-send',
      'm:b': 'dont-send',
    })
  })

  it('opens only the line whose items couldn’t be listed, with its exact text', () => {
    render(
      <ConnectorPromptCard
        prompts={[
          review({ key: 'm:a', callId: 'a', itemId: 'fc_a', sent: issues(1) }),
          review({ key: 'm:b', callId: 'b', itemId: 'fc_b', sent: 'garbled' }),
        ]}
        onAnswer={vi.fn()}
      />,
    )
    expect(screen.getAllByTestId('connector-review-extraction-failed')).toHaveLength(1)
    expect(screen.getAllByTestId('connector-review-full').map((f) => f.textContent)).toEqual([
      'garbled',
    ])
    // The first line opens to "Full result" as exactly what is sent, too.
    fireEvent.click(screen.getAllByTestId('connector-card-line-toggle')[0])
    fireEvent.click(screen.getAllByTestId('connector-review-full-toggle')[0])
    expect(screen.getAllByTestId('connector-review-full')[0].textContent).toBe(issues(1))
  })

  it('says where it goes once per card, and counts results across tools', () => {
    const x = file(0, 'abc')
    const y = review({ key: 'm:y', callId: 'y', itemId: 'fc_y', sent: 'garbled' })
    render(<ConnectorPromptCard prompts={[x, y]} onAnswer={vi.fn()} />)
    expect(screen.getAllByText('The operator you route to will see this.')).toHaveLength(1)
    expect(screen.getByTestId('connector-review-count').textContent).toBe(
      `2 results · ${(x.sent.length + y.sent.length).toLocaleString('en-US')} characters`,
    )
    expect(screen.getByTestId('connector-send').textContent).toBe('Send 2')
  })

  it('nothing checked: Send can’t be chosen, Don’t send can', () => {
    render(<ConnectorPromptCard prompts={[file(0, 'a'), file(1, 'b')]} onAnswer={vi.fn()} />)
    for (const box of screen.getAllByTestId('connector-card-line-check')) fireEvent.click(box)
    expect((screen.getByTestId('connector-send') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('connector-dont-send') as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('the thread, batched (v3)', () => {
  const item = (id: string, over: Partial<ToolCallItem> = {}): ToolCallItem => ({
    type: 'tool_call',
    id,
    name: 'folder__read',
    arguments: '',
    ...over,
  })
  const ask = (i: number, itemId = `fc_${i}`) => {
    const pending = turnStore.ask({
      key: `m:c${i}`,
      messageId: 'm',
      conversationId: 'conv',
      callId: `c${i}`,
      itemId,
      vendor: 'folder',
      tool: 'folder__read',
      args: { path: `N${i}.md` },
      stage: 'request',
    })
    // afterEach's reset stops whatever a test left open.
    pending.catch(() => {})
    return pending
  }

  it('a round’s prompts show as one card in the first call’s place, answered as one', async () => {
    const answers = [ask(1), ask(2), ask(3)]
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[item('fc_1'), item('fc_2'), item('fc_3')]}
        streaming
        onAskAgain={null}
      />,
    )
    expect(screen.getAllByTestId('connector-request-card')).toHaveLength(1)
    expect(screen.getByText('Read 3 files?')).toBeTruthy()
    fireEvent.click(screen.getAllByTestId('connector-card-line-check')[2])
    fireEvent.click(screen.getByTestId('connector-allow'))
    expect(await Promise.all(answers)).toEqual(['allow', 'allow', 'deny'])
  })

  it('a round split into two runs by another item still shows one card', () => {
    void ask(1)
    void ask(2)
    const all = [item('fc_1'), item('fc_2')]
    for (const run of [[all[0]], [all[1]]]) {
      render(
        <ConnectorActivityGroup
          messageId="m"
          items={run}
          messageItems={all}
          streaming
          onAskAgain={null}
        />,
      )
    }
    expect(screen.getAllByTestId('connector-request-card')).toHaveLength(1)
    expect(screen.getAllByTestId('connector-card-line')).toHaveLength(2)
  })

  it('an expired round split into two runs is still one line', () => {
    const all = [1, 2].map((i) => item(`fc_${i}`, { connectorDecision: 'expired' }))
    for (const run of [[all[0]], [all[1]]]) {
      render(
        <ConnectorActivityGroup
          messageId="m"
          items={run}
          messageItems={all}
          streaming={false}
          onAskAgain={() => {}}
        />,
      )
    }
    expect(rowTexts()).toEqual(['Read 2 files · Not answered in time · Ask again'])
  })

  it('the tail shows a round none of whose calls is seated, and only that', () => {
    void ask(1, 'fc_x')
    void ask(2, 'fc_x:c2')
    const { unmount } = render(<ConnectorPromptTail messageId="m" seatedIds={[]} />)
    expect(screen.getByTestId('connector-prompt-tail')).toBeTruthy()
    expect(screen.getAllByTestId('connector-card-line')).toHaveLength(2)
    unmount()
    render(<ConnectorPromptTail messageId="m" seatedIds={['fc_x']} />)
    expect(screen.queryByTestId('connector-prompt-tail')).toBeNull()
  })

  it('an expired round is one line with Ask again', () => {
    const onAskAgain = vi.fn()
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[
          item('fc_0', { name: 'folder__list' }),
          ...[1, 2, 3].map((i) => item(`fc_${i}`, { connectorDecision: 'expired' })),
        ]}
        streaming={false}
        onAskAgain={onAskAgain}
      />,
    )
    expect(rowTexts()).toEqual([
      'Listed your folder',
      'Read 3 files · Not answered in time · Ask again',
    ])
    expect(screen.getAllByTestId('connector-ask-again')).toHaveLength(1)
  })

  it('every lookup keeps its place; a denied one shows its argument as a chip while live', () => {
    for (const [i, status] of [
      [1, 'done'],
      [2, 'not-sent'],
      [3, 'denied'],
    ] as const) {
      turnStore.setActivity({
        key: `m:c${i}`,
        messageId: 'm',
        callId: `c${i}`,
        itemId: `fc_${i}`,
        vendor: 'folder',
        tool: 'folder__read',
        status,
        ...(status === 'denied' ? { arg: 'Infra/Deploy keys.md' } : {}),
      })
    }
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[
          item('fc_1'),
          item('fc_2', { connectorDecision: 'not-sent' }),
          item('fc_3', { connectorDecision: 'denied' }),
          item('fc_4', { connectorDecision: 'limit' }),
        ]}
        streaming={false}
        onAskAgain={null}
      />,
    )
    // Nothing folds: arrival order, a row each.
    expect(rowTexts()).toEqual([
      'Read a file',
      'Read a file · Not sent',
      'Read a file · You denied it',
      'Read a file · Lookup limit reached',
    ])
    const denied = screen
      .getAllByTestId('connector-line')
      .find((l) => l.getAttribute('data-state') === 'denied')!
    expect(within(denied).getByTestId('connector-denied-args').textContent).toBe(
      'Infra/Deploy keys.md',
    )
  })

  it('a lookup run under "for this reply" says so', () => {
    turnStore.setActivity({
      key: 'm:c1',
      messageId: 'm',
      callId: 'c1',
      itemId: 'fc_1',
      vendor: 'folder',
      tool: 'folder__read',
      status: 'done',
      trusted: 'reply',
    })
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[item('fc_1')]}
        streaming={false}
        onAskAgain={null}
      />,
    )
    expect(rowTexts()).toEqual(['Read a file · allowed for this reply'])
  })
})

describe('pins from the mutation run (batched)', () => {
  const req = (key: string, tool: string, over: Partial<RequestPrompt> = {}): RequestPrompt =>
    request({ key, callId: key, itemId: `fc_${key}`, tool, args: { id: 'X' }, ...over })
  const tc = (name: string, id = name): ToolCallItem => ({
    type: 'tool_call',
    id,
    name,
    arguments: '',
  })
  const ask = (over: Partial<RequestPrompt>) => {
    const pending = turnStore.ask({ ...request(), ...over })
    pending.catch(() => {})
    return pending
  }

  it('a plural title only when every lookup is that tool', () => {
    expect(
      batchRequestTitle([req('a', 'linear__get_issue'), req('b', 'linear__list_issues')]),
    ).toBe('Allow 2 Linear lookups?')
    expect(roundPhrase([tc('folder__read', 'a'), tc('folder__search', 'b')])).toBe(
      '2 lookups · Local folder',
    )
    expect(roundPhrase([tc('linear__list_issues', 'a'), tc('notion__search', 'b')])).toBe(
      '2 lookups · Linear, Notion',
    )
  })

  it('a card holds only its own message’s prompts, and answers only them', () => {
    void ask({ key: 'm1:a', messageId: 'm1', callId: 'a', itemId: 'fc_a', args: { query: 'mine' } })
    const theirs = ask({
      key: 'm2:b',
      messageId: 'm2',
      callId: 'b',
      itemId: 'fc_b',
      args: { query: 'THEIRS' },
    })
    render(
      <ConnectorActivityGroup
        messageId="m1"
        items={[tc('linear__list_issues', 'fc_a')]}
        streaming
        onAskAgain={null}
      />,
    )
    const card = screen.getByTestId('connector-request-card')
    expect(screen.queryAllByTestId('connector-card-line')).toHaveLength(0)
    expect(card.textContent).not.toContain('THEIRS')
    fireEvent.click(screen.getByTestId('connector-allow'))
    expect(turnStore.getSnapshot().prompts.map((p) => p.key)).toEqual(['m2:b'])
    void theirs
  })

  it('a round whose first call isn’t seated yet shows its card at the first one that is', () => {
    void ask({ key: 'm:x', callId: 'x', itemId: 'fc_x' })
    void ask({ key: 'm:y', callId: 'y', itemId: 'fc_y' })
    render(
      <ConnectorActivityGroup
        messageId="m"
        items={[tc('linear__list_issues', 'fc_y')]}
        messageItems={[tc('linear__list_issues', 'fc_y')]}
        streaming
        onAskAgain={null}
      />,
    )
    expect(screen.getAllByTestId('connector-request-card')).toHaveLength(1)
    expect(screen.getAllByTestId('connector-card-line')).toHaveLength(2)
  })

  it('exactly eight lines all show, none folded', () => {
    const prompts = [...Array(8).keys()].map((i) =>
      req(`r${i}`, 'folder__read', { vendor: 'folder' }),
    )
    render(<ConnectorPromptCard prompts={prompts} onAnswer={vi.fn()} />)
    expect(screen.getAllByTestId('connector-card-line')).toHaveLength(8)
    expect(screen.queryByTestId('connector-card-show-more')).toBeNull()
    expect(screen.getByTestId('connector-allow').textContent).toBe('Allow 8')
  })

  it('mobile Send can’t be chosen with nothing checked', () => {
    const prompts = [0, 1].map((i) =>
      review({ key: `m:v${i}`, callId: `v${i}`, itemId: `fc_v${i}`, sent: `r${i}` }),
    )
    render(<ConnectorPromptCard prompts={prompts} onAnswer={vi.fn()} />)
    for (const box of screen.getAllByTestId('connector-card-line-check')) fireEvent.click(box)
    expect((screen.getByTestId('connector-send-mobile') as HTMLButtonElement).disabled).toBe(true)
  })

  it('the tail’s next round is a fresh card: a long one folds again', () => {
    const first = [0, 1].map((i) => ask({ key: `m:a${i}`, callId: `a${i}`, itemId: `fc_t:a${i}` }))
    render(<ConnectorPromptTail messageId="m" seatedIds={[]} />)
    fireEvent.click(screen.getByTestId('connector-allow'))
    void first
    for (let i = 0; i < 10; i++) void ask({ key: `m:b${i}`, callId: `b${i}`, itemId: `fc_t:b${i}` })
    return Promise.resolve().then(() => {
      expect(screen.getByTestId('connector-card-show-more').textContent).toBe('Show 4 more')
    })
  })
})

describe('rows while the reply goes on', () => {
  const item = (id: string, over: Partial<ToolCallItem> = {}): ToolCallItem => ({
    type: 'tool_call',
    id,
    name: 'folder__read',
    arguments: '',
    ...over,
  })
  const activity = (i: number, status: 'running' | 'done' | 'not-sent') =>
    turnStore.setActivity({
      key: `m:c${i}`,
      messageId: 'm',
      callId: `c${i}`,
      itemId: `fc_${i}`,
      vendor: 'folder',
      tool: 'folder__read',
      status,
    })
  const group = (n: number) => (
    <ConnectorActivityGroup
      messageId="m"
      items={[...Array(n).keys()].map((i) => item(`fc_${i}`))}
      streaming
      onAskAgain={null}
    />
  )

  it('lookups show as they finish, sharing a row once they are one kind', () => {
    for (const i of [0, 1, 2]) activity(i, 'running')
    const { rerender } = render(group(3))
    // Nothing finished: no row yet (the run's live line says "Checking…").
    expect(screen.queryAllByTestId('connector-line')).toHaveLength(0)
    activity(0, 'done')
    rerender(group(3))
    expect(rowTexts()).toEqual(['Read a file'])
    activity(1, 'done')
    activity(2, 'done')
    rerender(group(3))
    expect(screen.getByTestId('connector-group-summary').textContent).toBe('Read 3 files')
  })

  it('a round’s unsent results are one line, live or saved', () => {
    for (const i of [0, 1, 2]) activity(i, 'not-sent')
    render(group(3))
    expect(rowTexts()).toEqual(['Read 3 files · Not sent'])
    cleanup()
    render(
      <ConnectorActivityGroup
        messageId="saved"
        items={[0, 1].map((i) => item(`fc_${i}`, { connectorDecision: 'not-sent' }))}
        streaming={false}
        onAskAgain={() => {}}
      />,
    )
    expect(rowTexts()).toEqual(['Read 2 files · Not sent'])
    expect(screen.queryByTestId('connector-ask-again')).toBeNull()
  })

  it('unsent results of two rounds are two lines', () => {
    render(
      <ConnectorActivityGroup
        messageId="saved"
        items={[
          item('a', { connectorDecision: 'not-sent' }),
          item('b', { connectorDecision: 'not-sent' }),
          item('c', { name: 'folder__list' }),
          item('d', { connectorDecision: 'not-sent' }),
        ]}
        streaming={false}
        onAskAgain={null}
      />,
    )
    expect(
      screen
        .getAllByTestId('connector-line')
        .filter((l) => l.getAttribute('data-state') === 'not-sent')
        .map(rowText),
    ).toEqual(['Read 2 files · Not sent', 'Read a file · Not sent'])
  })
})

describe('runs with lookups (adaptive grouping)', () => {
  const at = (sec: number) => new Date(Date.UTC(2026, 9, 8, 12, 0, sec)).toISOString()
  const call = (id: string, name: string, over: Partial<ToolCallItem> = {}): ToolCallItem => ({
    type: 'tool_call',
    id,
    name,
    arguments: '',
    ...over,
  })
  const ran = (from: number, to: number) => ({ startedAt: at(from), endedAt: at(to) })
  const run = (segments: RunSegment[], phase: RunPhase = { kind: 'settled' }) => (
    <HeldRun
      segments={segments}
      phase={phase}
      liveToolName={phase.kind === 'live' ? 'folder__read' : null}
      messageId="m"
      streaming={phase.kind !== 'settled'}
      onAskAgain={null}
    />
  )
  const lookups = (...items: ToolCallItem[]): RunSegment => ({ type: 'connector', items })
  const stack = () => screen.getByTestId('step-stack')
  const children = () =>
    [...stack().children].map((el) =>
      [el.getAttribute('data-testid'), el.getAttribute('data-state')].filter(Boolean).join(':'),
    )

  it('a long run folds to one summary row, its outcome rows after it', () => {
    render(
      run([
        lookups(
          call('a', 'linear__get_issue', ran(0, 2)),
          call('b', 'folder__read', { connectorDecision: 'denied' }),
          call('c', 'notion__fetch', ran(2, 3)),
          call('d', 'folder__read', ran(5, 6)),
          call('e', 'linear__list_issues', ran(6, 9)),
        ),
      ]),
    )
    expect(stack().getAttribute('data-run')).toBe('folded')
    expect(children()).toEqual(['step-run-summary:closed', 'connector-line:denied'])
    expect(screen.getByTestId('step-run-summary-label').textContent).toBe(
      'Read a Linear issue, a Notion page and 2 more',
    )
    // One mark per connector, first seen first: Linear's two tools share one.
    const trigger = screen.getByTestId('step-run-summary-trigger')
    expect(
      [...trigger.querySelectorAll('[data-mark]')].map((m) => m.getAttribute('data-mark')),
    ).toEqual(['linear', 'notion', 'folder'])
    // The lookups that ran, overlaps once, gaps not at all; the denial never ran.
    expect(screen.getByTestId('step-run-duration').textContent).toBe('7s')
    // The timeline holds the four rows that ran; the denial isn't repeated there.
    const timeline = screen.getByTestId('step-timeline')
    expect(within(timeline).getAllByTestId('step-timeline-step')).toHaveLength(4)
    expect(within(timeline).queryByText('You denied it')).toBeNull()
  })

  it('a short run stays open, outcome rows in their place', () => {
    render(
      run([
        lookups(
          call('a', 'linear__get_issue'),
          call('b', 'folder__read', { connectorDecision: 'denied' }),
          call('c', 'notion__fetch'),
          call('d', 'folder__read', { connectorDecision: 'expired' }),
        ),
      ]),
    )
    expect(stack().getAttribute('data-run')).toBe('open')
    expect(rowTexts()).toEqual([
      'Read a Linear issue',
      'Read a file · You denied it',
      'Read a Notion page',
      'Read a file · Not answered in time',
    ])
  })

  it('a waiting card sits below the run’s last settled row, the last thing in the run', () => {
    turnStore.setActivity({
      key: 'm:c1',
      messageId: 'm',
      callId: 'c1',
      itemId: 'fc_1',
      vendor: 'linear',
      tool: 'linear__get_issue',
      status: 'done',
    })
    void turnStore
      .ask({
        key: 'm:c2',
        messageId: 'm',
        conversationId: 'conv',
        callId: 'c2',
        itemId: 'fc_2',
        vendor: 'folder',
        tool: 'folder__read',
        args: { path: 'N.md' },
        stage: 'request',
      })
      .catch(() => {})
    // A thought arrived after the round's first lookup: it waits inside the
    // run too, not below the card.
    const thought = {
      model: { key: 'r-1', kind: null, count: 1, spans: [] },
      icon: null,
      row: <div data-testid="thought-row" />,
    }
    render(
      run(
        [
          lookups(call('fc_1', 'linear__get_issue'), call('fc_2', 'folder__read')),
          { type: 'steps', steps: [thought] },
        ],
        { kind: 'waiting' },
      ),
    )
    expect(stack().getAttribute('data-run')).toBe('waiting')
    expect(children()).toEqual(['thought-row', 'connector-request-card'])
    expect(screen.queryByTestId('step-run-line')).toBeNull()
  })

  it('while live it is one line, the lookup’s mark on it; the rows wait in its timeline', () => {
    turnStore.setActivity({
      key: 'm:c1',
      messageId: 'm',
      callId: 'c1',
      itemId: 'fc_1',
      vendor: 'folder',
      tool: 'folder__read',
      status: 'done',
    })
    render(
      run([lookups(call('fc_1', 'folder__read'), call('fc_2', 'folder__read'))], {
        kind: 'live',
        step: { key: 'x', icon: null, label: 'Checking your folder…', since: null },
      }),
    )
    expect(children()).toEqual(['step-run-line:closed', 'step-run-live-region'])
    expect(screen.getByTestId('step-run-live-label').textContent).toBe('Checking your folder…')
    const trigger = screen.getByTestId('step-run-line-trigger')
    expect(trigger.querySelector('[data-slot="step-icon"] svg')).not.toBeNull()
    expect(
      within(screen.getByTestId('step-timeline')).getAllByTestId('connector-line'),
    ).toHaveLength(1)
  })
})
