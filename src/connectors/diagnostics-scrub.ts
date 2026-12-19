// Connector call arguments and results kept out of diagnostics.
//
// Diagnostics capture every round's full request body and every SSE event,
// encrypted in IndexedDB and exportable, and a connector's arguments and
// results are third-party workspace data the user never typed. They are
// replaced by their sizes before capture. Anything without a connector call
// comes back as the same object, so docs/table records are unchanged.

import { isConnectorToolName } from './connector-name.ts'

interface WireItem {
  type?: string
  name?: string
  call_id?: string
  arguments?: string
  output?: unknown
}

const ARGS_OMITTED = '[connector arguments omitted]'
const outputOmitted = (output: unknown) =>
  `[connector output omitted: ${typeof output === 'string' ? output.length : 0} chars]`

export function scrubConnectorBody<T extends { input?: unknown }>(body: T): T {
  if (!Array.isArray(body.input)) return body
  const items = body.input as WireItem[]
  const connectorCalls = new Set(
    items
      .filter((i) => i.type === 'function_call' && isConnectorToolName(i.name ?? ''))
      .map((i) => i.call_id),
  )
  if (connectorCalls.size === 0) return body
  return {
    ...body,
    input: items.map((i) => {
      if (i.type === 'function_call' && connectorCalls.has(i.call_id)) {
        return { ...i, arguments: ARGS_OMITTED }
      }
      if (i.type === 'function_call_output' && connectorCalls.has(i.call_id)) {
        return { ...i, output: outputOmitted(i.output) }
      }
      return i
    }),
  }
}

function scrubItem(item: WireItem, ids: Set<string>, id: string | undefined): WireItem {
  if (item.type !== 'function_call' || !isConnectorToolName(item.name ?? '')) return item
  if (id) ids.add(id)
  return { ...item, arguments: '' }
}

/**
 * One SSE event, with a connector call's arguments blanked. `ids` carries the
 * connector calls' item ids across a round, because the argument deltas name
 * only the item, not the tool.
 */
export function scrubConnectorEvent<E>(ev: E, ids: Set<string>): E {
  const e = ev as {
    type?: string
    item?: WireItem & { id?: string }
    item_id?: string
    response?: { output?: Array<WireItem & { id?: string }> }
  }
  switch (e.type) {
    case 'response.output_item.added':
    case 'response.output_item.done': {
      if (!e.item) return ev
      const item = scrubItem(e.item, ids, e.item.id)
      return item === e.item ? ev : ({ ...e, item } as E)
    }
    case 'response.function_call_arguments.delta':
      return e.item_id && ids.has(e.item_id) ? ({ ...e, delta: '' } as E) : ev
    case 'response.function_call_arguments.done':
      return e.item_id && ids.has(e.item_id) ? ({ ...e, arguments: '' } as E) : ev
    case 'response.completed':
    case 'response.incomplete': {
      const output = e.response?.output
      if (!Array.isArray(output)) return ev
      const scrubbed = output.map((i) => scrubItem(i, ids, i.id))
      return scrubbed.every((i, n) => i === output[n])
        ? ev
        : ({ ...e, response: { ...e.response, output: scrubbed } } as E)
    }
    default:
      return ev
  }
}
