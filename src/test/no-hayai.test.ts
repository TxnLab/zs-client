import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Key bases written with the `hayai:` prefix. A key is the base, optionally
// followed by `:` and more; `hayai:theme-changed` is not `hayai:theme`.
const STORAGE_KEYS = [
  'algo-usd-price',
  'algodEndpoint',
  'algodToken',
  'allowStaging',
  'arrival-src',
  'conceal-titles',
  'connectorApprovals',
  'connectorGuard',
  'connectorPrivate',
  'crossSpellingFailover',
  'dev-migrate',
  'diagnostics-discoverability',
  'displayNameEnc',
  'docsTool',
  'favoriteOperators',
  'inactivityDurationMs',
  'inactivityPosture',
  'ipPrivacy',
  'lastRail',
  'maxImagesPerRequest',
  'model-picker',
  'onboarding',
  'onlyFavorites',
  'platformLayer',
  'pubSideSelection',
  'rail',
  'railInvite',
  'reasoningEffort',
  'requireTee',
  'routingSort',
  'teeAttested',
  'temperature',
  'theme',
  'topP',
  'webSearch',
  // Fixtures in tests of the key filters.
  'other',
  'somethingElse',
]

/**
 * The app's old name, hayai, survives only where renaming it would break
 * something that already exists outside this code. Everything else is zs.
 *
 * Each entry below is a spelling a line may hold. It is removed from the line
 * and the rest is checked again, so a second mention riding on an allowed line
 * still fails.
 */
const ALLOWED: Array<[RegExp, string]> = [
  // In users' browsers, or shared with another build's tabs. Renaming any of
  // these strands what is there.
  [new RegExp(`hayai:(?:${STORAGE_KEYS.join('|')})(?![\\w-])`, 'g'), 'storage keys'],
  [/(?<=['"`>])hayai-(?:client|diagnostics|rag|userprompt)\b/g, 'IndexedDB database names'],
  [/aad:hayai/g, 'the AAD tag every stored record is sealed under'],
  [/hayai-session/g, 'the cross-tab channel tabs of two builds share'],
  // Read from chats saved before the protocol's hayai → zs rename.
  [
    /hayai_(?:tool_call|web_search|web_read|image_search|image_generation|image_edit|get_time)\b/g,
    'legacy tool ids',
  ],
  [/\(zs\|hayai\)_/g, 'legacy tool-id prefix'],
  [/hayai → zs\b/g, 'history of that rename'],
  // The deployed Vercel host, until that project is renamed.
  [/hayai-client\.vercel\.app/g, 'the Vercel host'],
  [/no-hayai\.test\.ts/g, 'this guard'],
]

const ROOT = resolve(__dirname, '../..')
const SELF = 'src/test/no-hayai.test.ts'

// Every tracked file, so a new directory or file type is covered without
// editing this list.
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0')
  .filter((f) => f && f !== SELF)

const text = tracked.flatMap((file) => {
  const buf = readFileSync(join(ROOT, file))
  return buf.includes(0) ? [] : [{ file, body: buf.toString('utf8') }]
})

function strip(line: string): string {
  return ALLOWED.reduce((rest, [re]) => rest.replace(re, ''), line)
}

describe('no hayai', () => {
  it('names no file hayai', () => {
    expect(tracked.filter((f) => /hayai/i.test(f))).toEqual([])
  })

  it('holds hayai only in the allowed spellings', () => {
    const hits = text.flatMap(({ file, body }) =>
      body
        .split('\n')
        .flatMap((line, i) =>
          /hayai/i.test(strip(line)) ? [`${file}:${i + 1}: ${line.trim()}`] : [],
        ),
    )
    expect(hits).toEqual([])
  })

  it.each([
    "const KEY = 'hayai:theme' // hayai theme key",
    "const EVENT = 'hayai:theme-changed'",
    "const EVENT = 'hayai:open-settings'",
    'the hayai-client project',
    "const ID = '\\0hayai:server-buffer'",
  ])('fails on %s', (line) => {
    expect(/hayai/i.test(strip(line))).toBe(true)
  })

  it.each([
    "localStorage.getItem('hayai:theme')",
    '`hayai:onboarding:${cred}`',
    "openDB('hayai-client-' + cred)",
  ])('passes %s', (line) => {
    expect(/hayai/i.test(strip(line))).toBe(false)
  })
})
