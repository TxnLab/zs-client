import { beforeEach, describe, expect, it } from 'vitest'

import { estimateProjectedTokens } from '../chat/context-window'
import {
  documentsWireText,
  frameDocument,
  messagesToWireInput,
  type DocumentItem,
  type SliceMessageForWire,
} from '../state/conversation/response-item'
import {
  applyDocumentRetrieval,
  buildRetrievalQuery,
  duplicateNote,
  EXCERPT_NOTE,
  OPENING_NOTE,
  STUB_NOTE,
} from './apply-retrieval'
import { excerptTurnsForWindow, RAG_EXCERPT_TURNS } from './config'
import { __clearIndexCache } from './index-cache'
import { __clearQueryVecCache, NO_EXCERPT } from './retrieve'

function docItem(id: string, text: string, name = `${id}.txt`): DocumentItem {
  return { type: 'document', id, name, mime: 'text/plain', text, bytes: text.length }
}

function userTurn(items: SliceMessageForWire['items']): SliceMessageForWire {
  return { role: 'user', items }
}

function textItem(text: string, id = 't') {
  return { type: 'text' as const, id, text, annotations: [] }
}

function ask(text: string, ...docs: DocumentItem[]): SliceMessageForWire {
  return userTurn([...(text ? [textItem(text)] : []), ...docs])
}

function answer(text: string): SliceMessageForWire {
  return { role: 'assistant', items: [textItem(text, 'a')] }
}

function docsOf(messages: SliceMessageForWire[]): DocumentItem[] {
  return messages.flatMap((m) => m.items.filter((it): it is DocumentItem => it.type === 'document'))
}

/** The excerpt block carried by message `i` (items with view="excerpts", plus
 *  an unflagged whole-file copy, which is appended after the in-place items). */
function blockOf(messages: SliceMessageForWire[], i: number): DocumentItem[] {
  return messages[i].items.filter(
    (it): it is DocumentItem => it.type === 'document' && it.id.endsWith('#excerpts'),
  )
}

const wireOf = (messages: SliceMessageForWire[]) => JSON.stringify(messagesToWireInput(messages))

// The beta-tester shape: a daily per-sensor CSV well over the trigger, with ISO
// dates, so a question like "total for calendar August" shares no BM25 term
// with any chunk.
function sensorCsv(): string {
  const rows = ['date,sensor,energy_kwh,avg_power_w,peak_power_w,voltage_v,status']
  const start = Date.UTC(2025, 9, 1)
  for (let d = 0; d < 240; d++) {
    const date = new Date(start + d * 86_400_000).toISOString().slice(0, 10)
    for (let s = 1; s <= 5; s++) {
      const r = (d * 7 + s * 13) % 97
      rows.push(`${date},plug_${s},${(r / 10).toFixed(3)},${(r * 3.1).toFixed(2)},${r * 5},120,ok`)
    }
  }
  return rows.join('\n')
}

// A document comfortably over the ~32K-char (8K-token) trigger, with one
// distinctive passage buried in filler.
function bigDoc(): string {
  const paras: string[] = []
  for (let i = 0; i < 600; i++) {
    paras.push(`Paragraph number ${i} discusses assorted topic ${i} with filler words.`)
  }
  paras.splice(300, 0, 'The secret password is opensesame in this clause.')
  return paras.join('\n\n')
}

/** Deterministic stand-in for the embedder: hashed bag of words, normalised.
 *  Different queries rank chunks differently, so selections really shift
 *  between turns — which is what the stability tests need to be meaningful. */
function bagOfWordsEmbed(dim = 64) {
  const calls: string[][] = []
  const embed = async (texts: string[]) => {
    calls.push(texts)
    return texts.map((t) => {
      const v = new Float32Array(dim)
      for (const w of t.toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
        let h = 7
        for (let i = 0; i < w.length; i++) h = (h * 31 + w.charCodeAt(i)) >>> 0
        v[h % dim] += 1
      }
      const norm = Math.hypot(...v) || 1
      return v.map((x) => x / norm)
    })
  }
  return { embed, calls }
}

beforeEach(() => {
  __clearIndexCache()
  __clearQueryVecCache()
})

describe('applyDocumentRetrieval', () => {
  it('passes through unchanged when there are no documents', async () => {
    const messages = [ask('hello')]
    const result = await applyDocumentRetrieval(messages)
    expect(result.retrieved).toBe(false)
    expect(result.messages).toBe(messages)
  })

  it('leaves a small document as rung-1 whole-text (under the trigger)', async () => {
    const small = 'A short attached note about cats.'
    const messages = [ask('cats', docItem('d1', small))]
    const result = await applyDocumentRetrieval(messages)
    expect(result.retrieved).toBe(false)
    expect(result.messages).toBe(messages)
    const [item] = docsOf(result.messages)
    // Rung-1 framing is untouched: no attribute, no note.
    expect(item.view).toBeUndefined()
    expect(frameDocument(item)).toBe(`<document name="d1.txt">\n${small}\n</document>`)
  })

  it('stubs a retrieved document where it was attached and carries the excerpts with the turn', async () => {
    const messages = [ask('secret password opensesame', docItem('big', bigDoc()))]
    const result = await applyDocumentRetrieval(messages)
    const [stub, block] = docsOf(result.messages)
    expect(stub).toMatchObject({ id: 'big', text: STUB_NOTE, view: 'reference' })
    expect(block.view).toBe('excerpts')
    expect(block.text.startsWith(`${EXCERPT_NOTE}\n\n`)).toBe(true)
    expect(block.text).toContain('opensesame')
    // Text first, then the stub in place, then the turn's block.
    expect(result.messages[0].items.map((it) => it.type)).toEqual(['text', 'document', 'document'])
  })

  it('keeps the honest disclosure for turns beyond the window in the stub', () => {
    expect(STUB_NOTE).toContain('an earlier answer may cite passages that are not visible now')
    expect(EXCERPT_NOTE).toContain('other messages carry their own selections')
  })

  it('prices the disclosed framing — the gate counts what is sent', async () => {
    const messages = [ask('secret password opensesame', docItem('big', bigDoc()))]
    const result = await applyDocumentRetrieval(messages)
    const wire = documentsWireText(result.messages[0].items)
    expect(wire).toContain('<document name="big.txt" view="reference">')
    expect(wire).toContain('<document name="big.txt" view="excerpts">')
    expect(wire).toContain(EXCERPT_NOTE)
    // estimateProjectedTokens prices documentsWireText, so the stub, the block
    // and their notes are in the projection — and the full text is not.
    const projected = estimateProjectedTokens(result.messages)
    expect(projected).toBeGreaterThanOrEqual(Math.ceil(wire.length / 4))
    expect(projected).toBeLessThan(estimateProjectedTokens(messages))
  })

  it('gives a document with no kept passage the placeholder, still flagged', async () => {
    // The embedder likes every chunk of the password doc and none of the
    // gardening doc, so the password doc fills the budget on its own.
    const garden = Array.from(
      { length: 600 },
      (_, i) => `Gardening line ${i} about trowels, rakes and compost heaps.`,
    ).join('\n\n')
    const embed = async (texts: string[]) =>
      texts.map((t) => (/Gardening/.test(t) ? new Float32Array([0, 1]) : new Float32Array([1, 0])))
    const messages = [ask('secret password', docItem('big', bigDoc()), docItem('garden', garden))]
    const result = await applyDocumentRetrieval(messages, { embed })
    const byId = new Map(blockOf(result.messages, 0).map((d) => [d.id, d]))
    expect(byId.get('garden#excerpts')).toMatchObject({ text: NO_EXCERPT, view: 'excerpts' })
    expect(byId.get('big#excerpts')!.text.startsWith(EXCERPT_NOTE)).toBe(true)
  })

  it('sends a pooled document whole and unflagged when every chunk of it was kept', async () => {
    // Combined over the trigger, but the note is small enough to be one chunk:
    // retrieving it keeps the whole file, so "the full document is larger" would
    // be false.
    const note = 'Meeting notes: the secret password was rotated on Tuesday.'
    const messages = [
      ask('secret password opensesame', docItem('big', bigDoc()), docItem('note', note)),
    ]
    const result = await applyDocumentRetrieval(messages)
    const byId = new Map(blockOf(result.messages, 0).map((d) => [d.id, d]))
    expect(byId.get('note#excerpts')!.text).toBe(note)
    expect(byId.get('note#excerpts')!.view).toBeUndefined()
    expect(byId.get('big#excerpts')!.view).toBe('excerpts')
  })

  it('indexes a re-attached identical file once and points the copy at the original', async () => {
    const csv = sensorCsv()
    const messages: SliceMessageForWire[] = [
      ask('total for calendar August', docItem('csv-1', csv, 'sensors.csv')),
      answer('About 412 kWh.'),
      ask('here it is again', docItem('csv-2', csv, 'sensors.csv')),
    ]
    const result = await applyDocumentRetrieval(messages)
    const [, dup] = docsOf(result.messages).filter((d) => !d.id.endsWith('#excerpts'))
    expect(dup).toMatchObject({ text: duplicateNote('sensors.csv', true), view: 'reference' })
    // BM25-only and nothing matched: the block is opening filler, and says so
    // rather than claiming a selection. Only the kept copy is retrieved.
    const [block] = blockOf(result.messages, 2)
    expect(block.text.startsWith(OPENING_NOTE)).toBe(true)
    expect(block.name).toBe('sensors.csv')
    expect(result.docs.map((d) => d.id)).toEqual(['csv-1'])
  })

  it('points a copy attached alongside its original at the excerpts', async () => {
    const csv = sensorCsv()
    const result = await applyDocumentRetrieval([
      ask('total', docItem('first', csv, 'a.csv'), docItem('second', csv, 'b.csv')),
    ])
    expect(result.messages[0].items[2]).toMatchObject({ text: duplicateNote('a.csv', true) })
  })

  it('dedupes files whose text ends in a newline (most real CSV/TXT files)', async () => {
    const csv = `${sensorCsv()}\n`
    const messages = [
      ask('', docItem('first', csv, 'a.csv')),
      ask('', docItem('second', csv, 'a.csv')),
    ]
    const result = await applyDocumentRetrieval(messages)
    expect(result.messages[1].items[0]).toMatchObject({ text: duplicateNote('a.csv', true) })
  })

  it('sizes the trigger over distinct documents: a re-attach keeps a small file whole', async () => {
    // ~6K tokens: whole on its own. Two copies are ~12K, which used to trip
    // retrieval and demote the file to excerpts on the re-attach turn.
    const mid = Array.from({ length: 1000 }, (_, i) => `Row ${i} holds a value.`).join('\n\n')
    expect(mid.length / 4).toBeGreaterThan(4000)
    expect(mid.length / 4).toBeLessThan(8000)
    let upgrades = 0
    const phases: string[] = []
    const messages = [
      ask('row values', docItem('first', mid, 'a.txt')),
      ask('', docItem('second', mid, 'a.txt')),
    ]
    const result = await applyDocumentRetrieval(messages, {
      upgradeEmbedder: async () => {
        upgrades += 1
      },
      embed: async (texts) => texts.map(() => new Float32Array([1, 0])),
      onPhase: (p) => phases.push(p),
    })
    expect(result.retrieved).toBe(false)
    const [kept, dup] = docsOf(result.messages)
    expect(kept.text).toBe(mid)
    expect(kept.view).toBeUndefined()
    expect(dup).toMatchObject({ text: duplicateNote('a.txt'), view: 'reference' })
    // No retrieval work: no embedder upgrade, no on-device phase.
    expect(upgrades).toBe(0)
    expect(phases).toEqual([])
  })

  it('retrieves when documents attached on the same turn together exceed the trigger', async () => {
    const mid = Array.from({ length: 1000 }, (_, i) => `Row ${i} holds a value.`).join('\n\n')
    const other = mid.replace(/Row/g, 'Line')
    const result = await applyDocumentRetrieval([
      ask('row values', docItem('a', mid), docItem('b', other)),
    ])
    expect(result.retrieved).toBe(true)
  })

  it('keeps documents sent whole on earlier turns whole: sub-trigger files never join the pool', async () => {
    // Each under the trigger on its own turn, together over it. Rewriting the
    // first into excerpts on turn 2 would change history under turn 1's answer.
    const mid = Array.from({ length: 1000 }, (_, i) => `Row ${i} holds a value.`).join('\n\n')
    const other = mid.replace(/Row/g, 'Line')
    const messages = [
      ask('row values', docItem('a', mid)),
      answer('ok'),
      ask('lines', docItem('b', other)),
    ]
    const result = await applyDocumentRetrieval(messages)
    expect(result.retrieved).toBe(false)
    expect(result.messages).toBe(messages)
  })

  it('keeps a whole-sent document whole when a later attachment goes to retrieval', async () => {
    const small = 'A short attached note about the secret password rotation.'
    const messages = [
      ask('read this', docItem('note', small)),
      answer('Noted.'),
      ask('secret password opensesame', docItem('big', bigDoc())),
    ]
    const result = await applyDocumentRetrieval(messages)
    expect(result.retrieved).toBe(true)
    expect(result.messages[0]).toBe(messages[0])
    // The pool is the large file only: the note is already in context.
    expect(result.docs.map((d) => d.id)).toEqual(['big'])
    expect(blockOf(result.messages, 2).map((d) => d.id)).toEqual(['big#excerpts'])
  })

  it('calls a passage a selection when the query matched it', async () => {
    // "plug_3" is a BM25 term in the rows, so these chunks were matched.
    const result = await applyDocumentRetrieval([ask('plug_3 energy', docItem('a', sensorCsv()))])
    expect(blockOf(result.messages, 0)[0].text.startsWith(EXCERPT_NOTE)).toBe(true)
  })

  it('calls a passage a selection whenever the embedder ranked it', async () => {
    // No lexical overlap, but the semantic half ran: that is a selection.
    const embed = async (texts: string[]) => texts.map(() => new Float32Array([1, 0]))
    const result = await applyDocumentRetrieval(
      [ask('total for calendar August', docItem('a', sensorCsv()))],
      { embed },
    )
    expect(blockOf(result.messages, 0)[0].text.startsWith(EXCERPT_NOTE)).toBe(true)
  })

  it('names the earlier copy when an identical file is re-attached under a new name', async () => {
    const csv = sensorCsv()
    const messages = [
      ask('', docItem('first', csv, 'a.csv')),
      ask('', docItem('second', csv, 'b.csv')),
    ]
    const result = await applyDocumentRetrieval(messages)
    expect(result.messages[1].items[0]).toMatchObject({ text: duplicateNote('a.csv', true) })
  })

  it('does not treat the same attachment (same id) as its own duplicate', async () => {
    // A small note that is kept whole: a self-pointer would be the only thing
    // the model saw.
    const note = 'Meeting notes: the secret password was rotated on Tuesday.'
    const messages = [ask('', docItem('note', note)), ask('', docItem('note', note))]
    const result = await applyDocumentRetrieval(messages)
    expect(docsOf(result.messages).map((d) => d.text)).toEqual([note, note])
  })

  it('stubs every occurrence of a pooled attachment that shares its id', async () => {
    const doc = docItem('big', bigDoc())
    const result = await applyDocumentRetrieval([ask('', doc), ask('password', doc)])
    expect(result.messages[0].items[0]).toMatchObject({ text: STUB_NOTE })
    expect(result.messages[1].items[1]).toMatchObject({ text: STUB_NOTE })
  })

  it('strips quotes from the kept name in the duplicate pointer', () => {
    expect(duplicateNote('a"b.csv')).toBe(
      '[Identical to the earlier attachment "ab.csv"; see that copy.]',
    )
    expect(duplicateNote('a"b.csv', true)).toBe(
      '[Identical to the earlier attachment "ab.csv"; its excerpts are shown under that name.]',
    )
  })

  it('retrieves two different documents independently (no dedupe)', async () => {
    const csv = sensorCsv()
    const other = csv.replace(/plug_/g, 'meter_')
    const messages = [
      ask('', docItem('a', csv, 'a.csv')),
      ask('total for calendar August', docItem('b', other, 'b.csv')),
    ]
    const result = await applyDocumentRetrieval(messages)
    expect(result.docs.map((d) => d.id)).toEqual(['a', 'b'])
    // A no-overlap query doesn't hand every slot to the first document.
    for (const d of blockOf(result.messages, 1)) {
      expect(d.text.startsWith(OPENING_NOTE)).toBe(true)
    }
  })

  it('keeps a meta follow-up anchored to the question it follows', async () => {
    // Secret near the end, so the no-overlap fallback (opening chunks) would
    // not reach it on its own.
    const paras = Array.from(
      { length: 600 },
      (_, i) => `Paragraph number ${i} discusses assorted topic ${i} with filler words.`,
    )
    paras.splice(590, 0, 'The secret password is opensesame in this clause.')
    const messages: SliceMessageForWire[] = [
      ask('what is the secret password?', docItem('big', paras.join('\n\n'))),
      answer('It is opensesame.'),
      ask('are you sure?'),
    ]
    const result = await applyDocumentRetrieval(messages)
    expect(blockOf(result.messages, 2)[0].text).toContain('opensesame')
  })

  it('windows each turn over queryMessages, including compacted-out rows', async () => {
    const paras = Array.from(
      { length: 600 },
      (_, i) => `Paragraph number ${i} discusses assorted topic ${i} with filler words.`,
    )
    paras.splice(590, 0, 'The secret password is opensesame in this clause.')
    const doc = docItem('big', paras.join('\n\n'))
    const compacted = ask('what is the secret password?')
    const attach = ask('', doc)
    const follow = ask('are you sure?')
    const full = [compacted, answer('It is opensesame.'), attach, follow]
    const slice = [attach, follow]
    const result = await applyDocumentRetrieval(slice, { queryMessages: full })
    expect(blockOf(result.messages, 1)[0].text).toContain('opensesame')
    // Without the full list the compacted question is out of every window.
    __clearIndexCache()
    const sliceOnly = await applyDocumentRetrieval(slice)
    expect(blockOf(sliceOnly.messages, 1)[0].text).not.toContain('opensesame')
  })

  it('does not mutate the input messages', async () => {
    // The listener frames the transient copy and never dispatches it, so the
    // stored DocumentItem must come out untouched — no text swap, no view.
    const full = bigDoc()
    const item = docItem('big', full)
    const messages = [ask('secret password', item)]
    await applyDocumentRetrieval(messages)
    expect(item.text).toBe(full)
    expect(item.view).toBeUndefined()
    expect(messages[0].items).toHaveLength(2)
  })

  it('upgrades the embedder once before retrieval when the trigger fires', async () => {
    let upgradeCalls = 0
    const messages = [ask('secret', docItem('big', bigDoc())), answer('?'), ask('password')]
    await applyDocumentRetrieval(messages, {
      embed: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0])),
      embedDtype: async () => 'fp32',
      upgradeEmbedder: async () => {
        upgradeCalls += 1
      },
    })
    expect(upgradeCalls).toBe(1)
  })

  it('skips the upgrade but still embeds when no upgrader is wired (mobile q8)', async () => {
    // Mirrors the mobile-WebKit call site: `upgradeEmbedder` is null while
    // `embed`/`embedDtype` stay wired. The fp32 upgrade must be skipped, yet
    // semantic retrieval must still run on the existing q8 WASM embedder.
    let embedCalls = 0
    const messages = [ask('secret password opensesame', docItem('big', bigDoc()))]
    const result = await applyDocumentRetrieval(messages, {
      embed: async (texts) => {
        embedCalls += 1
        return texts.map(() => new Float32Array([1, 0, 0, 0]))
      },
      embedDtype: async () => 'q8',
      upgradeEmbedder: null,
    })
    expect(embedCalls).toBeGreaterThan(0)
    expect(result.retrieved).toBe(true)
    expect(result.docs.some((d) => d.usedEmbeddings)).toBe(true)
  })

  it('does not upgrade the embedder for a sub-trigger document', async () => {
    let upgradeCalls = 0
    const messages = [ask('cats', docItem('small', 'A short attached note about cats.'))]
    const result = await applyDocumentRetrieval(messages, {
      embed: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0])),
      embedDtype: async () => 'q8',
      upgradeEmbedder: async () => {
        upgradeCalls += 1
      },
    })
    expect(result.retrieved).toBe(false)
    expect(upgradeCalls).toBe(0)
  })

  it('reports loading-model then indexing when the trigger fires', async () => {
    const phases: string[] = []
    await applyDocumentRetrieval([ask('secret password', docItem('big', bigDoc()))], {
      embed: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0])),
      embedDtype: async () => 'fp32',
      upgradeEmbedder: async () => {},
      onPhase: (phase) => phases.push(phase),
    })
    // loading-model fires before the upgrade, indexing before embedding.
    expect(phases).toEqual(['loading-model', 'indexing'])
  })

  it('does not report any on-device phase for a sub-trigger or no-document turn', async () => {
    const phases: string[] = []
    const deps = {
      embed: async (texts: string[]) => texts.map(() => new Float32Array([1, 0, 0, 0])),
      embedDtype: async () => 'q8',
      upgradeEmbedder: async () => {},
      onPhase: (phase: string) => phases.push(phase),
    }
    await applyDocumentRetrieval([ask('cats', docItem('small', 'A short note about cats.'))], deps)
    await applyDocumentRetrieval([ask('hello')], deps)
    expect(phases).toEqual([])
  })

  it('still reports indexing when no embedder upgrade is wired (BM25-only)', async () => {
    const phases: string[] = []
    await applyDocumentRetrieval([ask('secret password', docItem('big', bigDoc()))], {
      onPhase: (phase) => phases.push(phase),
    })
    expect(phases).toEqual(['indexing'])
  })
})

describe('applyDocumentRetrieval — per-turn excerpts across a conversation', () => {
  // The browser-test script: attach, aggregate question, "are you sure?", a
  // different question, then a bare re-attach.
  const csv = sensorCsv()
  const script: SliceMessageForWire[] = [
    ask('what is the total energy_kwh for plug_3?', docItem('csv-1', csv, 'sensors.csv')),
    answer('About 412 kWh.'),
    ask('are you sure?'),
    answer('Yes.'),
    ask('which day had the highest peak_power_w for plug_5?'),
    answer('2026-01-14.'),
    ask('', docItem('csv-2', csv, 'sensors.csv')),
  ]
  const userIdx = [0, 2, 4, 6]

  /** Request k (1-based user turn): history up to and including that user
   *  message, the floor being the assistant answer just before it. */
  async function request(
    k: number,
    embed = bagOfWordsEmbed().embed,
    contextWindow?: number,
    floorContextWindow = contextWindow,
    excerptTurns?: number,
  ) {
    const messages = script.slice(0, userIdx[k - 1] + 1)
    return applyDocumentRetrieval(messages, {
      embed,
      embedDtype: async () => 'fp32',
      contextWindow,
      floorIndex: userIdx[k - 1] - 1,
      floorContextWindow,
      excerptTurns,
    })
  }

  /** The pipeline gate's projection of request k, given the request that
   *  produced its floor: the floor is exactly what that request sent plus its
   *  answer (a stand-in for the pinned actual), corrected by the overcount,
   *  plus the post-floor wire. Returns the projection and what k really sends. */
  function project(
    floorReq: { messages: SliceMessageForWire[] },
    req: { messages: SliceMessageForWire[]; floorOvercountTokens: number },
  ) {
    const last = req.messages.length - 1
    const floor = estimateProjectedTokens(
      messagesToWireInput([...floorReq.messages, script[last - 1]]),
    )
    const tail = estimateProjectedTokens(messagesToWireInput(req.messages.slice(last)))
    const sent = estimateProjectedTokens(messagesToWireInput(req.messages))
    return { projected: floor - req.floorOvercountTokens + tail, uncorrected: floor + tail, sent }
  }

  it('selections really differ between turns (so the stability checks below are not vacuous)', async () => {
    const r2 = await request(2)
    const r3 = await request(3)
    expect(blockOf(r2.messages, 2)[0].text).not.toBe(blockOf(r3.messages, 4)[0].text)
  })

  it("an earlier turn's frame is byte-identical on every later request that carries it", async () => {
    const { embed } = bagOfWordsEmbed()
    const r2 = await request(2, embed)
    const r3 = await request(3, embed)
    // Turn 2 was latest on r2 and is the rebuilt older turn on r3.
    expect(wireOf([r3.messages[2]])).toBe(wireOf([r2.messages[2]]))
    // The attachment message outside the window is the same stub on every
    // request from the one after it aged out.
    const r4 = await request(4, embed)
    expect(wireOf([r4.messages[0]])).toBe(wireOf([r3.messages[0]]))
    expect(r3.messages[0].items.map((it) => ('text' in it ? it.text : ''))).toEqual([
      script[0].items[0].type === 'text' ? script[0].items[0].text : '',
      STUB_NOTE,
    ])
  })

  it('the history prefix up to the aged-out turn is byte-identical between requests', async () => {
    const r3 = await request(3)
    const r4 = await request(4)
    // r4 drops turn 2's block (N = 2): everything before message 2 matches r3.
    expect(wireOf(r4.messages.slice(0, 2))).toBe(wireOf(r3.messages.slice(0, 2)))
    expect(wireOf([r4.messages[2]])).not.toBe(wireOf([r3.messages[2]]))
  })

  it("each rebuilt turn's excerpts match what that turn originally selected", async () => {
    const originals = new Map<number, string>()
    for (let k = 1; k <= 4; k++) {
      // Fresh caches every request: the rebuild is recomputed, not remembered.
      __clearIndexCache()
      __clearQueryVecCache()
      const r = await request(k)
      const latest = userIdx[k - 1]
      originals.set(latest, wireOf([{ role: 'user', items: blockOf(r.messages, latest) }]))
      if (k > 1) {
        const prev = userIdx[k - 2]
        expect(wireOf([{ role: 'user', items: blockOf(r.messages, prev) }])).toBe(
          originals.get(prev),
        )
      }
    }
  })

  it('applies stubs beyond N: only the latest N user turns carry a block', async () => {
    const r4 = await request(4)
    expect(RAG_EXCERPT_TURNS).toBe(2)
    expect(blockOf(r4.messages, 0)).toEqual([])
    expect(blockOf(r4.messages, 2)).toEqual([])
    expect(blockOf(r4.messages, 4)).toHaveLength(1)
    expect(blockOf(r4.messages, 6)).toHaveLength(1)
    // The attachment itself is still a stub, and the re-attach a pointer.
    expect(r4.messages[0].items[1]).toMatchObject({ text: STUB_NOTE, view: 'reference' })
    expect(r4.messages[6].items[0]).toMatchObject({
      text: duplicateNote('sensors.csv', true),
      view: 'reference',
    })
  })

  it('scales N to the context window: a small-window model carries only the latest block', async () => {
    const small = await request(3, undefined, 32_000)
    expect(blockOf(small.messages, 2)).toEqual([])
    expect(blockOf(small.messages, 4)).toHaveLength(1)
    const large = await request(3, undefined, 128_000)
    expect(blockOf(large.messages, 2)).toHaveLength(1)
  })

  it("a document attached on turn k+1 does not change turn k's rebuilt block", async () => {
    const { embed } = bagOfWordsEmbed()
    const r2 = await request(2, embed)
    const other = csv.replace(/plug_/g, 'meter_')
    const withLater = [
      ...script.slice(0, 3),
      answer('Yes.'),
      ask('compare with the meters', docItem('meters', other, 'meters.csv')),
    ]
    const r = await applyDocumentRetrieval(withLater, { embed, embedDtype: async () => 'fp32' })
    expect(wireOf([r.messages[2]])).toBe(wireOf([r2.messages[2]]))
    // The later turn ranks over both documents.
    expect(blockOf(r.messages, 4).map((d) => d.name)).toEqual(['sensors.csv', 'meters.csv'])
  })

  it('the gate prices what is sent: the aged-out block comes off the pinned floor', async () => {
    const { embed } = bagOfWordsEmbed()
    const r3 = await request(3, embed)
    const r4 = await request(4, embed)
    // Turn 2's block was on r3's wire and is not on r4's.
    const aged = blockOf(r3.messages, 2)
    expect(aged.length).toBeGreaterThan(0)
    expect(r4.floorOvercountTokens).toBe(
      Math.round(aged.map(frameDocument).reduce((n, f) => n + f.length, 0) / 4),
    )
    // With the correction the projection matches r4's own wire (to
    // per-message rounding); without it, it overcounts by the aged-out block.
    const { projected, uncorrected, sent } = project(r3, r4)
    expect(Math.abs(projected - sent)).toBeLessThanOrEqual(r4.messages.length)
    expect(uncorrected - sent).toBeGreaterThan(1000)
  })

  it('prices nothing when the floor request carried no block that aged out', async () => {
    expect((await request(1)).floorOvercountTokens).toBe(0)
    expect((await request(2)).floorOvercountTokens).toBe(0)
  })

  it("sizes the floor request's window by the floor turn's own context window (N grew)", async () => {
    // Floor answered on a small-window model (N = 1: only turn 2's block was
    // sent); this request runs on a large one (N = 2). Turn 1's block was never
    // in the floor, so nothing retires — today's N would wrongly retire it and
    // undercount the gate.
    const { embed } = bagOfWordsEmbed()
    const r2 = await request(2, embed, 32_000)
    const r3 = await request(3, embed, 128_000, 32_000)
    expect(r3.floorOvercountTokens).toBe(0)
    const { projected, sent } = project(r2, r3)
    expect(Math.abs(projected - sent)).toBeLessThanOrEqual(r3.messages.length)
    const wrong = await request(3, embed, 128_000, 128_000)
    expect(wrong.floorOvercountTokens).toBeGreaterThan(1000)
  })

  it("sizes the floor request's window by the floor turn's own context window (N shrank)", async () => {
    // Floor sent turns 1 and 2 (N = 2); this request sends only turn 3 (N = 1),
    // so both earlier blocks come off.
    const { embed } = bagOfWordsEmbed()
    const r2 = await request(2, embed, 128_000)
    const r3 = await request(3, embed, 32_000, 128_000)
    const { projected, uncorrected, sent } = project(r2, r3)
    expect(Math.abs(projected - sent)).toBeLessThanOrEqual(r3.messages.length)
    expect(uncorrected - sent).toBeGreaterThan(2000)
  })

  it('adds a pre-floor block the floor request never carried (N grew past the floor turn)', async () => {
    // N = 3 now, but the floor turn answered at N = 1: turn 2's block is on
    // this wire, before the floor, and in neither the floor nor the tail.
    const { embed } = bagOfWordsEmbed()
    const r3 = await request(3, embed, 32_000, 32_000, 3)
    const r4 = await request(4, embed, undefined, 32_000, 3)
    expect(blockOf(r4.messages, 2)).toHaveLength(1)
    expect(r4.floorOvercountTokens).toBeLessThan(-1000)
    const { projected, sent } = project(r3, r4)
    expect(Math.abs(projected - sent)).toBeLessThanOrEqual(r4.messages.length)
  })

  it('rebuilds from cached query vectors: one new query embed per request', async () => {
    const { embed, calls } = bagOfWordsEmbed()
    await request(2, embed)
    const before = calls.length
    await request(3, embed)
    // r3 rebuilds turn 2 (cached), prices aged turn 1 (cached) and embeds turn 3.
    const queryCalls = calls.slice(before).filter((c) => c.length === 1 && !c[0].includes(','))
    expect(queryCalls).toHaveLength(1)
    // Each query is embedded alone, as the original turn embedded it.
    expect(calls.every((c) => c.length === 1 || c.every((t) => t.includes(',')))).toBe(true)
  })
})

describe('excerptTurnsForWindow', () => {
  it('keeps N for large or unknown windows and drops to 1 below ~60K', () => {
    expect(excerptTurnsForWindow(null)).toBe(2)
    expect(excerptTurnsForWindow(undefined)).toBe(2)
    expect(excerptTurnsForWindow(0)).toBe(2)
    expect(excerptTurnsForWindow(1_000_000)).toBe(2)
    expect(excerptTurnsForWindow(60_000)).toBe(2)
    expect(excerptTurnsForWindow(59_999)).toBe(1)
    expect(excerptTurnsForWindow(32_000)).toBe(1)
    // Never below 1: the latest turn always carries its excerpts.
    expect(excerptTurnsForWindow(4_000)).toBe(1)
  })
})

describe('buildRetrievalQuery', () => {
  it('puts the latest user message first, then earlier ones', () => {
    const q = buildRetrievalQuery([
      ask('total for calendar August'),
      answer('About 412 kWh.'),
      ask('are you sure?'),
    ])
    expect(q).toBe('are you sure?\ntotal for calendar August')
  })

  it('stops at the window of user turns', () => {
    const q = buildRetrievalQuery(
      ['one', 'two', 'three', 'four'].map((t) => ask(t)),
      3,
    )
    expect(q).toBe('four\nthree\ntwo')
  })

  it('skips assistant text and user turns with no text (a bare re-attach)', () => {
    const q = buildRetrievalQuery(
      [
        ask('total for calendar August'),
        answer('About 412 kWh.'),
        ask('are you sure?'),
        answer('Yes.'),
        ask('', docItem('csv-2', 'a,b\n1,2')),
      ],
      3,
    )
    expect(q).toBe('are you sure?\ntotal for calendar August')
  })

  it('caps each earlier message but keeps the current one whole', () => {
    const longPaste = 'pasted '.repeat(200)
    const longAsk = 'current '.repeat(200)
    const q = buildRetrievalQuery([ask(longPaste), ask(longAsk)], 3, 300)
    const [current, prior] = q.split('\n')
    expect(current).toBe(longAsk.trim())
    // 300 lands exactly after the 43rd word: keep it, don't back off.
    expect(prior).toBe('pasted '.repeat(43).trim())
  })

  it('backs a mid-word cut off to the previous word', () => {
    // 300 = 33 × 9 + 3, so the raw cut ends in "abc".
    const q = buildRetrievalQuery([ask('abcdefgh '.repeat(50)), ask('now')], 3, 300)
    const prior = q.split('\n')[1]
    expect(prior.split(' ').every((w) => w === 'abcdefgh')).toBe(true)
    expect(prior.split(' ')).toHaveLength(33)
  })

  it('keeps an earlier message exactly at the cap whole', () => {
    expect(buildRetrievalQuery([ask('aaa bbb'), ask('now')], 3, 7)).toBe('now\naaa bbb')
  })

  it('leaves no trailing whitespace when the cut lands in a run of spaces', () => {
    // Positions 299 and 300 are both spaces.
    const q = buildRetrievalQuery([ask(`${'a'.repeat(298)}   tail`), ask('now')], 3, 300)
    expect(q).toBe(`now\n${'a'.repeat(298)}`)
  })

  it('leaves no trailing whitespace when backing off past a run of spaces', () => {
    const q = buildRetrievalQuery([ask(`${'a'.repeat(295)}   tailword`), ask('now')], 3, 300)
    expect(q).toBe(`now\n${'a'.repeat(295)}`)
  })

  it('keeps the latest question whole when the newest turn is a bare re-attach', () => {
    const longAsk = 'what was the total '.repeat(30).trim()
    const q = buildRetrievalQuery([ask(longAsk), ask('', docItem('csv-2', 'a,b\n1,2'))])
    expect(q).toBe(longAsk)
  })

  it('caps earlier turns at exactly 300 chars by default', () => {
    // A word ends at char 300, so a 300 cap keeps it and a 299 cap would not.
    const q = buildRetrievalQuery([ask('pasted '.repeat(100)), ask('now')])
    expect(q).toBe(`now\n${'pasted '.repeat(43).trim()}`)
  })

  it('hard-cuts an earlier message with no whitespace (a URL or token)', () => {
    const q = buildRetrievalQuery([ask('x'.repeat(400)), ask('now')], 3, 300)
    expect(q).toBe(`now\n${'x'.repeat(300)}`)
  })

  it('defaults to a three-turn window capping earlier turns at 300 chars', () => {
    const long = (w: string) => `${w} `.repeat(100).trim()
    const q = buildRetrievalQuery(['one', 'two', 'three', 'four'].map((w) => ask(long(w))))
    const parts = q.split('\n')
    expect(parts.map((p) => p.split(' ')[0])).toEqual(['four', 'three', 'two'])
    expect(parts[0]).toBe(long('four'))
    expect(parts[1].length).toBeLessThanOrEqual(300)
    expect(parts[1].length).toBeGreaterThan(290)
  })
})
