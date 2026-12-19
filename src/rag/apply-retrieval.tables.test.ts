import { beforeEach, describe, expect, it } from 'vitest'

import {
  frameDocument,
  type DocumentItem,
  type SliceMessageForWire,
} from '../state/conversation/response-item'
import {
  TABLE_CARD_NOTE_PROFILE,
  TABLE_CARD_NOTE_TOOL,
  TABLE_CARD_NOTE_WHOLE,
} from '../tables/card'
import { __clearTableCache, XLSX_MIME } from '../tables/table'
import {
  applyDocumentRetrieval,
  EXCERPT_NOTE,
  STUB_NOTE,
  TABLE_STUB_NOTE,
  TABLE_STUB_NOTE_PROFILE,
  tableDuplicateNote,
  wholeTableNote,
} from './apply-retrieval'
import { RAG_RETRIEVAL_TRIGGER_TOKENS, WHOLE_TABLE_TOOL_MIN_ROWS } from './config'
import { runQueryTable } from '../tables/query'
import { __clearIndexCache } from './index-cache'
import { __clearQueryVecCache } from './retrieve'

const TRIGGER_CHARS = RAG_RETRIEVAL_TRIGGER_TOKENS * 4

function doc(id: string, text: string, mime = 'text/csv', name = `${id}.csv`): DocumentItem {
  return {
    type: 'document',
    id,
    name,
    mime: mime as DocumentItem['mime'],
    text,
    bytes: text.length,
  }
}

function ask(text: string, ...docs: DocumentItem[]): SliceMessageForWire {
  return {
    role: 'user',
    items: [...(text ? [{ type: 'text' as const, id: 't', text, annotations: [] }] : []), ...docs],
  }
}

function answer(text: string): SliceMessageForWire {
  return { role: 'assistant', items: [{ type: 'text', id: 'a', text, annotations: [] }] }
}

function docsAt(messages: SliceMessageForWire[], i: number): DocumentItem[] {
  return messages[i].items.filter((it): it is DocumentItem => it.type === 'document')
}

/** A sensor CSV of roughly `chars` characters. */
function sensorCsv(chars: number, seed = 0): string {
  const rows = ['date,sensor,energy_kwh']
  let len = rows[0].length
  for (let n = 0; len < chars; n++) {
    const day = String((n % 28) + 1).padStart(2, '0')
    const row = `2026-08-${day},plug_${(n % 5) + 1},${((n * 37 + seed) % 500) / 100}`
    rows.push(row)
    len += row.length + 1
  }
  return rows.join('\n')
}

/** A CSV of exactly `n` data rows under a header. */
function rowsCsv(n: number, seed = 0): string {
  const rows = ['date,sensor,energy_kwh']
  for (let r = 0; r < n; r++) {
    rows.push(
      `2026-08-${String((r % 28) + 1).padStart(2, '0')},plug_${(r % 5) + 1},${((r * 37 + seed) % 500) / 100}`,
    )
  }
  return rows.join('\n')
}

const BIG = sensorCsv(TRIGGER_CHARS + 5000)
// Under WHOLE_TABLE_TOOL_MIN_ROWS: a whole table left exactly as it was.
const TINY = sensorCsv(300, 1)

function bigProse(): string {
  const paras: string[] = []
  for (let i = 0; i < 900; i++) paras.push(`Paragraph ${i} covers topic ${i} with filler words.`)
  paras.splice(300, 0, 'The secret password is opensesame.')
  return paras.join('\n\n')
}

beforeEach(() => {
  __clearIndexCache()
  __clearQueryVecCache()
  __clearTableCache()
})

describe('table route', () => {
  it('a small table stays whole, as today: no card, no tool', async () => {
    const messages = [ask('total?', doc('s', TINY))]
    const r = await applyDocumentRetrieval(messages)
    expect(r.messages).toBe(messages)
    expect(r.tables).toEqual([])
    expect(r.tableMode).toBeNull()
  })

  it('a large table becomes a stub where attached, with its card on the turn and no excerpts', async () => {
    const r = await applyDocumentRetrieval([ask('total for August?', doc('big', BIG))])
    const [stub, card] = docsAt(r.messages, 0)
    expect(stub).toMatchObject({ id: 'big', text: TABLE_STUB_NOTE, view: 'reference' })
    expect(card).toMatchObject({ id: 'big#table-card', name: 'big.csv', view: 'table-card' })
    expect(card.text.startsWith(`${TABLE_CARD_NOTE_TOOL}\ntable "big.csv": `)).toBe(true)
    expect(r.retrieved).toBe(false)
    expect(r.tableMode).toBe('tool')
    expect(r.tables.map((t) => t.id)).toEqual(['big.csv'])
    expect(r.tables[0].rowCount).toBeGreaterThan(1000)
  })

  it('the card rides the latest user turn only', async () => {
    const r = await applyDocumentRetrieval([
      ask('total for August?', doc('big', BIG)),
      answer('It is 42.'),
      ask('are you sure?'),
    ])
    expect(docsAt(r.messages, 0).map((d) => d.view)).toEqual(['reference'])
    expect(docsAt(r.messages, 2).map((d) => d.id)).toEqual(['big#table-card'])
    // Deterministic: the same request rebuilds the same card bytes.
    const again = await applyDocumentRetrieval([
      ask('total for August?', doc('big', BIG)),
      answer('It is 42.'),
      ask('are you sure?'),
    ])
    expect(docsAt(again.messages, 2)[0].text).toBe(docsAt(r.messages, 2)[0].text)
  })

  it('tables never join the prose pool, and prose never gets a card', async () => {
    const r = await applyDocumentRetrieval([
      ask(
        'secret password opensesame',
        doc('p', bigProse(), 'text/plain', 'p.txt'),
        doc('big', BIG),
      ),
    ])
    const docs = docsAt(r.messages, 0)
    expect(docs.map((d) => [d.id, d.view])).toEqual([
      ['p', 'reference'],
      ['big', 'reference'],
      ['p#excerpts', 'excerpts'],
      ['big#table-card', 'table-card'],
    ])
    expect(docs[0].text).toBe(STUB_NOTE)
    expect(docs[1].text).toBe(TABLE_STUB_NOTE)
    expect(docs[2].text.startsWith(EXCERPT_NOTE)).toBe(true)
    expect(r.retrieved).toBe(true)
    expect(r.docs.map((d) => d.id)).toEqual(['p'])
  })

  it('a small table attached after a prose pool exists goes whole, not into the pool', async () => {
    const small = doc('s', TINY)
    const r = await applyDocumentRetrieval([
      ask('password', doc('p', bigProse(), 'text/plain', 'p.txt')),
      answer('ok'),
      ask('and this?', small),
    ])
    expect(r.retrieved).toBe(true)
    expect(docsAt(r.messages, 2).find((d) => d.id === 's')).toEqual(small)
    expect(r.docs.map((d) => d.id)).toEqual(['p'])
    expect(r.tables).toEqual([])
  })

  it('once a table is routed, later tables route too; an earlier whole table stays whole', async () => {
    const early = doc('early', TINY)
    const r = await applyDocumentRetrieval([
      ask('a', early),
      answer('ok'),
      ask('b', doc('big', BIG)),
      answer('ok'),
      ask('c', doc('late', sensorCsv(1500, 2))),
    ])
    expect(docsAt(r.messages, 0)).toEqual([early])
    expect(docsAt(r.messages, 4).map((d) => [d.id, d.view])).toEqual([
      ['late', 'reference'],
      ['big#table-card', 'table-card'],
      ['late#table-card', 'table-card'],
    ])
    expect(r.tables.map((t) => t.id)).toEqual(['big.csv', 'late.csv'])
  })

  it('small tables that together exceed the trigger route together', async () => {
    const half = sensorCsv(TRIGGER_CHARS / 2 + 100, 3)
    const r = await applyDocumentRetrieval([
      ask('x', doc('a', half), doc('b', sensorCsv(TRIGGER_CHARS / 2 + 100, 4))),
    ])
    expect(r.tables.map((t) => t.id)).toEqual(['a.csv', 'b.csv'])
  })

  it('a byte-identical re-attach of a routed table points at it, in the same or a later turn', async () => {
    const r = await applyDocumentRetrieval([
      ask('x', doc('big', BIG), { ...doc('copy1', BIG), name: 'again.csv' }),
      answer('ok'),
      ask('y', { ...doc('copy2', BIG), name: 'again.csv' }),
    ])
    expect(docsAt(r.messages, 0)[1]).toMatchObject({
      id: 'copy1',
      text: tableDuplicateNote('big.csv', 'tool'),
      view: 'reference',
    })
    expect(docsAt(r.messages, 2)[0].text).toBe(tableDuplicateNote('big.csv', 'tool'))
    // One table, one card.
    expect(r.tables).toHaveLength(1)
    expect(docsAt(r.messages, 2).filter((d) => d.view === 'table-card')).toHaveLength(1)
  })

  it('repeated file names get distinct table ids, the earlier keeping its name', async () => {
    const r = await applyDocumentRetrieval([
      ask('x', doc('one', BIG, 'text/csv', 'data.csv')),
      answer('ok'),
      ask('y', doc('two', sensorCsv(TRIGGER_CHARS + 100, 9), 'text/csv', 'data.csv')),
    ])
    expect(r.tables.map((t) => t.id)).toEqual(['data.csv', 'data.csv (2)'])
    expect(docsAt(r.messages, 2)[2].text).toContain('table "data.csv (2)"')
  })

  it('a re-attach pointer names the kept table’s id, not a file name another table shares', async () => {
    const second = sensorCsv(TRIGGER_CHARS + 100, 9)
    const r = await applyDocumentRetrieval([
      ask('x', doc('one', BIG, 'text/csv', 'sales.csv')),
      answer('ok'),
      ask('y', doc('two', second, 'text/csv', 'sales.csv')),
      answer('ok'),
      ask('z', doc('three', second, 'text/csv', 'sales.csv')),
    ])
    expect(docsAt(r.messages, 4)[0].text).toBe(tableDuplicateNote('sales.csv (2)', 'tool'))
  })

  it('a workbook routes one table per sheet under one card', async () => {
    const text = `# Sheet: Readings\n${BIG}\n\n# Sheet: Sensors\nid,room\nplug_1,Kitchen`
    const r = await applyDocumentRetrieval([ask('x', doc('wb', text, XLSX_MIME, 'meter.xlsx'))])
    expect(r.tables.map((t) => t.id)).toEqual(['meter.xlsx [Readings]', 'meter.xlsx [Sensors]'])
    const cards = docsAt(r.messages, 0).filter((d) => d.view === 'table-card')
    expect(cards).toHaveLength(1)
    expect(cards[0].text).toContain('table "meter.xlsx [Sensors]"')
  })
})

describe('table route — models without tool calling', () => {
  it('sends the table whole, plus a card with the arithmetic caveat, when it fits the window', async () => {
    const big = doc('big', BIG)
    const r = await applyDocumentRetrieval([ask('total?', big)], {
      toolUse: false,
      contextWindow: 200_000,
    })
    const [whole, card] = docsAt(r.messages, 0)
    expect(whole).toEqual(big)
    expect(card.text.startsWith(TABLE_CARD_NOTE_WHOLE)).toBe(true)
    expect(r.tableMode).toBe('whole')
  })

  it('falls back to a stub and a profile card when the table would take over half the window', async () => {
    const tokens = BIG.length / 4
    const r = await applyDocumentRetrieval([ask('total?', doc('big', BIG))], {
      toolUse: false,
      contextWindow: Math.floor(tokens * 2) - 10,
    })
    const [stub, card] = docsAt(r.messages, 0)
    expect(stub.text).toBe(TABLE_STUB_NOTE_PROFILE)
    expect(card.text.startsWith(TABLE_CARD_NOTE_PROFILE)).toBe(true)
    expect(r.tableMode).toBe('profile')
    // Exactly half fits.
    const edge = await applyDocumentRetrieval([ask('total?', doc('big', BIG))], {
      toolUse: false,
      contextWindow: tokens * 2,
    })
    expect(edge.tableMode).toBe('whole')
  })

  it('an unknown window gets the profile, never the whole table', async () => {
    const r = await applyDocumentRetrieval([ask('total?', doc('big', BIG))], { toolUse: false })
    expect(r.tableMode).toBe('profile')
  })

  it('only an explicit false means no tools', async () => {
    for (const toolUse of [true, null, undefined]) {
      const r = await applyDocumentRetrieval([ask('total?', doc('big', BIG))], { toolUse })
      expect(r.tableMode).toBe('tool')
    }
  })

  it('a re-attach points at the whole copy in whole mode and at the card in profile mode', () => {
    expect(tableDuplicateNote('a.csv', 'whole')).toBe(
      '[Identical to the earlier attachment "a.csv"; see that copy.]',
    )
    expect(tableDuplicateNote('a.csv', 'profile')).toBe(
      '[Identical to the earlier attachment "a.csv"; its table card is carried with the latest message under that name.]',
    )
  })
})

describe('table route — gate floor', () => {
  it('counts the card the floor request carried on its own latest turn', async () => {
    const first = await applyDocumentRetrieval([ask('total for August?', doc('big', BIG))])
    const floorCard = docsAt(first.messages, 0).find((d) => d.view === 'table-card')!
    const r = await applyDocumentRetrieval(
      [ask('total for August?', doc('big', BIG)), answer('42'), ask('are you sure?')],
      { floorIndex: 1 },
    )
    expect(r.floorOvercountTokens).toBe(Math.round(frameDocument(floorCard).length / 4))
  })

  it('counts nothing without a floor, or for a table routed after it', async () => {
    const noFloor = await applyDocumentRetrieval([
      ask('total?', doc('big', BIG)),
      answer('42'),
      ask('are you sure?'),
    ])
    expect(noFloor.floorOvercountTokens).toBe(0)
    const later = await applyDocumentRetrieval(
      [ask('hi'), answer('hello'), ask('total?', doc('big', BIG))],
      { floorIndex: 1 },
    )
    expect(later.floorOvercountTokens).toBe(0)
  })

  it('rebuilds the floor card from the tables routed by then only', async () => {
    const first = await applyDocumentRetrieval([ask('a', doc('big', BIG))])
    const floorCard = docsAt(first.messages, 0).find((d) => d.view === 'table-card')!
    const r = await applyDocumentRetrieval(
      [ask('a', doc('big', BIG)), answer('ok'), ask('b', doc('late', sensorCsv(1500, 2)))],
      { floorIndex: 1 },
    )
    expect(r.floorOvercountTokens).toBe(Math.round(frameDocument(floorCard).length / 4))
  })
})

describe('whole tables — query_table over the row threshold', () => {
  it('a whole table under the threshold is untouched and not queryable', async () => {
    const messages = [ask('total?', doc('m', rowsCsv(WHOLE_TABLE_TOOL_MIN_ROWS - 1)))]
    const r = await applyDocumentRetrieval(messages)
    expect(r.messages).toBe(messages)
    expect(r.queryTables).toEqual([])
  })

  it('at the threshold it stays whole, gains the id note, and gets no card', async () => {
    const text = rowsCsv(WHOLE_TABLE_TOOL_MIN_ROWS)
    const r = await applyDocumentRetrieval([ask('total?', doc('m', text))])
    const docs = docsAt(r.messages, 0)
    expect(docs).toHaveLength(1)
    expect(docs[0].text).toBe(`${wholeTableNote(['m.csv'])}\n\n${text}`)
    expect(docs[0]).not.toHaveProperty('view')
    expect(wholeTableNote(['m.csv'])).toBe(
      '[query_table table id: "m.csv". Use query_table for exact totals, counts and averages over these rows.]',
    )
    expect(r.queryTables.map((t) => [t.id, t.rowCount])).toEqual([
      ['m.csv', WHOLE_TABLE_TOOL_MIN_ROWS],
    ])
    // Not routed: no card, no mode, no floor correction.
    expect(r.tables).toEqual([])
    expect(r.tableMode).toBeNull()
    expect(r.retrieved).toBe(false)
  })

  it('the note is the same on every later request, and costs the gate floor nothing', async () => {
    const text = rowsCsv(40)
    const turns = [ask('total?', doc('m', text)), answer('42'), ask('are you sure?')]
    const first = await applyDocumentRetrieval(turns.slice(0, 1))
    const later = await applyDocumentRetrieval(turns, { floorIndex: 1 })
    expect(docsAt(later.messages, 0)).toEqual(docsAt(first.messages, 0))
    expect(docsAt(later.messages, 2)).toEqual([])
    expect(later.floorOvercountTokens).toBe(0)
  })

  it('a workbook names every sheet once any sheet reaches the threshold', async () => {
    const text = `# Sheet: Readings\n${rowsCsv(WHOLE_TABLE_TOOL_MIN_ROWS)}\n\n# Sheet: Sensors\nid,room\nplug_1,Kitchen\nplug_2,Office`
    const r = await applyDocumentRetrieval([ask('x', doc('wb', text, XLSX_MIME, 'meter.xlsx'))])
    const ids = ['meter.xlsx [Readings]', 'meter.xlsx [Sensors]']
    expect(r.queryTables.map((t) => t.id)).toEqual(ids)
    expect(docsAt(r.messages, 0)[0].text).toBe(`${wholeTableNote(ids)}\n\n${text}`)
    expect(wholeTableNote(ids)).toContain('ids: "meter.xlsx [Readings]", "meter.xlsx [Sensors]".')
    // Every sheet under it: untouched.
    const small = [
      ask('x', doc('wb', `# Sheet: A\n${rowsCsv(5)}\n\n# Sheet: B\n${rowsCsv(19)}`, XLSX_MIME)),
    ]
    const none = await applyDocumentRetrieval(small)
    expect(none.messages).toBe(small)
    expect(none.queryTables).toEqual([])
  })

  it('a routed table and a whole one share one tool, ids in attach order', async () => {
    const early = doc('early', rowsCsv(100))
    const r = await applyDocumentRetrieval([
      ask('a', early),
      answer('ok'),
      ask('b', doc('big', BIG), doc('tiny', TINY)),
    ])
    expect(r.queryTables.map((t) => t.id)).toEqual(['early.csv', 'big.csv', 'tiny.csv'])
    expect(r.tables.map((t) => t.id)).toEqual(['big.csv', 'tiny.csv'])
    expect(r.tableMode).toBe('tool')
    expect(docsAt(r.messages, 0)[0].text.startsWith(wholeTableNote(['early.csv']))).toBe(true)
    // Cards for the routed tables only.
    const cards = docsAt(r.messages, 2).filter((d) => d.view === 'table-card')
    expect(cards.map((d) => d.id)).toEqual(['big#table-card', 'tiny#table-card'])
  })

  it('a whole table under the threshold stays out of a routed conversation’s tool', async () => {
    const tiny = doc('tiny', TINY)
    const r = await applyDocumentRetrieval([
      ask('a', tiny),
      answer('ok'),
      ask('b', doc('big', BIG)),
    ])
    expect(docsAt(r.messages, 0)).toEqual([tiny])
    expect(r.queryTables.map((t) => t.id)).toEqual(['big.csv'])
  })

  it('an earlier whole table keeps its id when a routed one repeats the name', async () => {
    const whole = doc('one', rowsCsv(50), 'text/csv', 'data.csv')
    const first = await applyDocumentRetrieval([ask('x', whole)])
    const r = await applyDocumentRetrieval([
      ask('x', whole),
      answer('ok'),
      ask('y', doc('two', BIG, 'text/csv', 'data.csv')),
    ])
    expect(r.queryTables.map((t) => t.id)).toEqual(['data.csv', 'data.csv (2)'])
    expect(docsAt(r.messages, 0)).toEqual(docsAt(first.messages, 0))
    expect(docsAt(r.messages, 2).at(-1)!.text).toContain('table "data.csv (2)"')
  })

  it('a headerless table qualifies at the threshold too', async () => {
    const text = rowsCsv(WHOLE_TABLE_TOOL_MIN_ROWS).split('\n').slice(1).join('\n')
    const r = await applyDocumentRetrieval([ask('x', doc('h', text))])
    expect(r.queryTables.map((t) => [t.header, t.rowCount])).toEqual([
      [false, WHOLE_TABLE_TOOL_MIN_ROWS],
    ])
  })

  it('a whole table beside a prose pool still gets its note and the tool', async () => {
    const text = rowsCsv(40)
    const r = await applyDocumentRetrieval([
      ask('password', doc('p', bigProse(), 'text/plain', 'p.txt'), doc('m', text)),
    ])
    expect(r.retrieved).toBe(true)
    expect(docsAt(r.messages, 0).find((d) => d.id === 'm')!.text).toBe(
      `${wholeTableNote(['m.csv'])}\n\n${text}`,
    )
    expect(r.queryTables.map((t) => t.id)).toEqual(['m.csv'])
  })

  it('a re-attach of a whole namesake points at its id, not the shared file name', async () => {
    const second = rowsCsv(30, 7)
    const r = await applyDocumentRetrieval([
      ask('x', doc('one', rowsCsv(30), 'text/csv', 'data.csv')),
      answer('ok'),
      ask('y', doc('two', second, 'text/csv', 'data.csv')),
      answer('ok'),
      ask('z', doc('three', second, 'text/csv', 'data.csv')),
    ])
    expect(r.queryTables.map((t) => t.id)).toEqual(['data.csv', 'data.csv (2)'])
    expect(docsAt(r.messages, 4)[0].text).toBe(
      '[Identical to the earlier attachment "data.csv (2)"; see that copy.]',
    )
    // Without the tool there are no ids to point at: the pointer is as before.
    const noTool = await applyDocumentRetrieval(
      [
        ask('x', doc('one', rowsCsv(30), 'text/csv', 'data.csv')),
        answer('ok'),
        ask('y', doc('two', second, 'text/csv', 'data.csv')),
        answer('ok'),
        ask('z', doc('three', second, 'text/csv', 'data.csv')),
      ],
      { toolUse: false },
    )
    expect(docsAt(noTool.messages, 4)[0].text).toBe(
      '[Identical to the earlier attachment "data.csv"; see that copy.]',
    )
  })

  it('a re-attach of a queryable whole table points at the noted copy', async () => {
    const text = rowsCsv(30)
    const r = await applyDocumentRetrieval([
      ask('x', doc('m', text)),
      answer('ok'),
      ask('y', { ...doc('copy', text), name: 'again.csv' }),
    ])
    expect(docsAt(r.messages, 2)[0]).toMatchObject({
      text: '[Identical to the earlier attachment "m.csv"; see that copy.]',
      view: 'reference',
    })
    expect(r.queryTables.map((t) => t.id)).toEqual(['m.csv'])
  })

  it('a model without tool calling gets no note and no queryable table', async () => {
    const messages = [ask('total?', doc('m', rowsCsv(100)))]
    const r = await applyDocumentRetrieval(messages, { toolUse: false, contextWindow: 200_000 })
    expect(r.messages).toBe(messages)
    expect(r.queryTables).toEqual([])
    // Ids don't depend on tool support: the routed namesake is still (2).
    const mixed = await applyDocumentRetrieval(
      [
        ask('x', doc('one', rowsCsv(50), 'text/csv', 'data.csv')),
        answer('ok'),
        ask('y', doc('two', BIG, 'text/csv', 'data.csv')),
      ],
      { toolUse: false, contextWindow: 200_000 },
    )
    expect(mixed.tableMode).toBe('whole')
    expect(mixed.queryTables).toEqual([])
    expect(mixed.tables.map((t) => t.id)).toEqual(['data.csv (2)'])
  })

  it('only an explicit false withholds the tool from a whole table', async () => {
    for (const toolUse of [true, null, undefined]) {
      const r = await applyDocumentRetrieval([ask('total?', doc('m', rowsCsv(30)))], { toolUse })
      expect(r.queryTables).toHaveLength(1)
    }
  })

  it('answers a total and a per-category breakdown exactly over a whole table', async () => {
    // Ground truth from the generator's own whole cents, not from the parser.
    const CATS = ['food', 'rent', 'travel', 'misc']
    let seed = 7
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
    const rows = Array.from({ length: 100 }, (_, i) => ({
      date: `2026-0${(i % 3) + 6}-${String((i % 28) + 1).padStart(2, '0')}`,
      cat: CATS[Math.floor(rnd() * CATS.length)],
      cents: Math.floor(rnd() * 100_000),
    }))
    const text = [
      'date,category,amount',
      ...rows.map((r) => `${r.date},${r.cat},${(r.cents / 100).toFixed(2)}`),
    ].join('\n')
    const totalCents = rows.reduce((sum, r) => sum + r.cents, 0)
    const byCat = new Map(CATS.map((c) => [c, 0]))
    for (const r of rows) byCat.set(r.cat, byCat.get(r.cat)! + r.cents)

    const r = await applyDocumentRetrieval([ask('total?', doc('spend', text))])
    const id = r.queryTables[0].id
    expect(docsAt(r.messages, 0)[0].text).toContain(`"${id}"`)
    const cents = (s: string) => Math.round(Number(s) * 100)

    const total = runQueryTable(
      JSON.stringify({ table: id, aggregates: [{ fn: 'sum', column: 'amount' }] }),
      r.queryTables,
    )
    expect(total.ok, total.output).toBe(true)
    const lines = total.output.split('\n')
    expect(cents(lines[lines.indexOf('sum(amount)') + 1])).toBe(totalCents)

    const grouped = runQueryTable(
      JSON.stringify({
        table: id,
        group_by: [{ column: 'category' }],
        aggregates: [{ fn: 'sum', column: 'amount' }],
      }),
      r.queryTables,
    )
    expect(grouped.ok, grouped.output).toBe(true)
    const out = grouped.output.split('\n')
    const got = new Map<string, number>()
    for (const line of out.slice(out.indexOf('category,sum(amount)') + 1)) {
      const [cat, value] = line.split(',')
      if (!CATS.includes(cat)) break
      got.set(cat, cents(value))
    }
    expect(got).toEqual(byCat)
  })
})
