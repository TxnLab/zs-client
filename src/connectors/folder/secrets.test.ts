import { entropyToMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { isSecretFileName, REDACTED, redactSecrets } from './secrets.ts'

// Fakes in each format's shape. Built from pieces so this file itself doesn't
// trip a secret scanner.
const AWS_KEY_ID = 'AKIA' + 'IOSFODNN7EXAMPLE'
const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/' + 'bPxRfiCYEXAMPLEKEY'
const GITHUB_CLASSIC = 'ghp_' + 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5'
const GITHUB_FINE =
  'github_pat_' + '11ABCDEFG0123456789abc_' + 'x'.repeat(30) + 'Y9z8W7v6U5t4S3r2Q1p0o9N8m7L'
const GITLAB = 'glpat-' + 'xY9zW8vU7tS6rQ5pO4nM'
const SLACK_BOT = 'xoxb-' + '123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx'
const SLACK_USER =
  'xoxp-' + '123456789012-123456789012-123456789012-abcdef0123456789abcdef0123456789'
const SLACK_APP = 'xapp-1-' + 'A01B2C3D4E5-1234567890123-abcdef0123456789'
const SLACK_HOOK =
  'https://hooks.slack.com/services/' + 'T01ABCDEF/B02GHIJKL/aBcDeFgHiJkLmNoPqRsTuVwX'
const OPENAI = 'sk-' + 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE1fG3'
const OPENAI_PROJ = 'sk-proj-' + 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5z_A7bC9dE-1fG3'
const ANTHROPIC = 'sk-ant-api03-' + 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE1fG3hI5jK7'
const STRIPE_LIVE = 'sk_live_' + '51H8aBcDeFgHiJkLmNoPqRsTu'
const STRIPE_RESTRICTED = 'rk_test_' + '51H8aBcDeFgHiJkLmNoPqRsTu'
const GOOGLE = 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'
const NPM = 'npm_' + 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5'
const JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' +
  '.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkphbmUifQ' +
  '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
const PEM_RSA = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEpAIBAAKCAQEA1c7+9z5Pad7OejecsQ0bu3aumJSODRqwTzgmr2oWyTqgWQ8y',
  'ZqCCqkAD6WMq1tA0LfGWvxNQf8vFkWrqKsNm2yWmeVtN3qFmSuFeSXbWPo5PhSJm',
  'wX3zj0ttDRKbV2gmSCDzvRBXbw7GXE5AvTx2Qm0hK7nfuh1Mgk2B2/tUbTjI',
  '-----END RSA PRIVATE KEY-----',
].join('\n')
const PEM_OPENSSH = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
  'QyNTUxOQAAACDMHWEzm3aQcG7N7c+tBhoCtL7WlrGYPRxDpN4d6J1s3gAAAJgAAAAAAAAA',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n')
const PGP = [
  '-----BEGIN PGP PRIVATE KEY BLOCK-----',
  'Comment: exported',
  '',
  'lQOYBGE0k7sBCAC4h3tWDPe3q0b8+8oTnDl0bVbRtMyFZRz0W0pqaBsT7ym3tWDP',
  '=Ab3d',
  '-----END PGP PRIVATE KEY BLOCK-----',
].join('\n')

const ONE_LINE: Array<[string, string]> = [
  ['an AWS access key id', AWS_KEY_ID],
  ['a GitHub classic token', GITHUB_CLASSIC],
  ['a GitHub fine-grained token', GITHUB_FINE],
  ['a GitLab token', GITLAB],
  ['a Slack bot token', SLACK_BOT],
  ['a Slack user token', SLACK_USER],
  ['a Slack app token', SLACK_APP],
  ['a Slack webhook URL', SLACK_HOOK],
  ['an OpenAI key', OPENAI],
  ['an OpenAI project key', OPENAI_PROJ],
  ['an Anthropic key', ANTHROPIC],
  ['a Stripe live secret key', STRIPE_LIVE],
  ['a Stripe restricted test key', STRIPE_RESTRICTED],
  ['a Google API key', GOOGLE],
  ['an npm token', NPM],
  ['a JWT', JWT],
]

describe('redactSecrets: each format', () => {
  it.each(ONE_LINE)('replaces %s in prose', (_label, secret) => {
    const note = `Setup notes.\nThe token is ${secret} (rotate monthly).\nDone.`
    const out = redactSecrets(note)
    expect(out.text).not.toContain(secret)
    expect(out.text).toBe(`Setup notes.\nThe token is ${REDACTED} (rotate monthly).\nDone.`)
    expect(out.count).toBe(1)
  })

  it.each([
    ['an RSA key', PEM_RSA],
    ['an OpenSSH key', PEM_OPENSSH],
    ['a PGP private key block', PGP],
  ])('replaces %s whole, END line included', (_label, block) => {
    const note = `# Server\nKey below.\n${block}\nAfter the key.`
    const out = redactSecrets(note)
    for (const line of block.split('\n').filter((l) => l.length > 8)) {
      expect(out.text).not.toContain(line)
    }
    expect(out.text).toContain('# Server\nKey below.\n[redacted secret]')
    expect(out.text.endsWith('\nAfter the key.')).toBe(true)
    expect(out.count).toBe(1)
  })

  it('replaces a key block with no END line, through its base64 lines', () => {
    const cut = PEM_RSA.split('\n').slice(0, 3).join('\n')
    const out = redactSecrets(`${cut}\n\nNext paragraph here.`)
    expect(out.text).not.toContain('MIIEpAIBAAKCAQEA')
    expect(out.text).not.toContain('ZqCCqkAD6WMq1tA0')
    expect(out.text).toContain('Next paragraph here.')
  })

  it('replaces only the value of an AWS secret access key beside its name', () => {
    for (const line of [
      `aws_secret_access_key = ${AWS_SECRET}`,
      `AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`,
      `"aws_secret_access_key": "${AWS_SECRET}"`,
    ]) {
      const out = redactSecrets(line)
      expect(out.text).not.toContain(AWS_SECRET)
      expect(out.text).toContain(REDACTED)
      expect(out.text.toLowerCase()).toContain('aws_secret_access_key')
      expect(out.count).toBe(1)
    }
  })

  // What `aws iam create-access-key` and `aws sts assume-role` print.
  it('replaces the secret key and session token in the AWS CLI’s JSON', () => {
    const token =
      'IQoJb3JpZ2luX2VjEFAaCXVzLWVhc3QtMSJHMEUCIQD' + 'Fake0Token/Only+ForTests'.repeat(6)
    const json = JSON.stringify(
      { AccessKeyId: AWS_KEY_ID, SecretAccessKey: AWS_SECRET, SessionToken: token },
      null,
      2,
    )
    const out = redactSecrets(json)
    expect(out.text).not.toContain(AWS_KEY_ID)
    expect(out.text).not.toContain(AWS_SECRET)
    expect(out.text).not.toContain(token)
    expect(out.count).toBe(3)
    expect(out.text).toContain('"SecretAccessKey": "[redacted secret]"')
    for (const line of [`aws_session_token = ${token}`, `AWS_SESSION_TOKEN=${token}`]) {
      expect(redactSecrets(line).text).not.toContain(token)
    }
  })

  // A truncated key pasted into a code block, a quote, or with trailing spaces.
  it.each([
    ['indented', (l: string) => `    ${l}`],
    ['quoted', (l: string) => `> ${l}`],
    ['trailing-space', (l: string) => `${l}  `],
  ])('replaces a %s key block with no END line', (_label, shape) => {
    const cut = PEM_RSA.split('\n').slice(0, 3).map(shape).join('\n')
    const out = redactSecrets(`Key:\n\n${cut}\n\nNext paragraph here.`)
    expect(out.text).not.toContain('MIIEpAIBAAKCAQEA')
    expect(out.text).not.toContain('ZqCCqkAD6WMq1tA0')
    expect(out.text).toContain('Next paragraph here.')
    expect(out.text.split('\n')).toHaveLength(
      `Key:\n\n${cut}\n\nNext paragraph here.`.split('\n').length,
    )
  })

  it('replaces two keys in one note separately, the first with no END line', () => {
    const cut = PEM_RSA.split('\n').slice(0, 2).join('\n')
    const note = `${cut}\nprose between\n${PEM_OPENSSH}\ntail`
    const out = redactSecrets(note)
    expect(out.count).toBe(2)
    expect(out.text).toContain('prose between')
    expect(out.text.endsWith('\ntail')).toBe(true)
  })

  // Each BEGIN's END search stops at the next BEGIN: linear, not quadratic.
  it('scans a file of bare BEGIN lines in linear time', () => {
    const note = '-----BEGIN PRIVATE KEY-----\nnot base64 at all\n'.repeat(20_000)
    const t0 = performance.now()
    const out = redactSecrets(note)
    expect(performance.now() - t0).toBeLessThan(1000)
    expect(out.count).toBe(20_000)
  })

  it('counts every secret, and keeps the note’s line count', () => {
    const note = [
      '# Keys',
      `aws: ${AWS_KEY_ID}`,
      PEM_RSA,
      `gh: ${GITHUB_CLASSIC} and slack ${SLACK_BOT}`,
      PGP,
      'end',
    ].join('\n')
    const out = redactSecrets(note)
    expect(out.count).toBe(5)
    expect(out.text.split('\n')).toHaveLength(note.split('\n').length)
    expect(out.text.split('\n').at(-1)).toBe('end')
    // Each redacted block keeps its first line's place.
    expect(out.text.split('\n')[2]).toBe(REDACTED)
  })

  it('keeps CRLF notes’ line count too', () => {
    const note = PEM_RSA.replaceAll('\n', '\r\n') + '\r\nafter'
    const out = redactSecrets(note)
    expect(out.text.split('\n')).toHaveLength(note.split('\n').length)
    expect(out.text).not.toContain('MIIEpAIBAAKCAQEA')
  })
})

// Normal notes must read exactly as written: a false positive corrupts them.
describe('redactSecrets: near misses in ordinary prose', () => {
  it.each([
    'I use sk-learn and scikit-learn for the model.',
    'A task-based plan: sk-skills-for-the-new-hire-onboarding-week.',
    'The sk-proj-roadmap-for-q3-and-the-launch-plan doc is in Drive.',
    'AKIA is the prefix AWS uses for long-term access key ids.',
    'AKIAshort is not a key.',
    'The header starts eyJ when base64-encoded.',
    'eyJhbGciOiJIUzI1NiJ9 is only a header, with no payload after it.',
    'Tokens start ghp_ for classic GitHub PATs.',
    'xoxo, see you soon! xoxo-gossip-girl-fans-unite',
    'xoxb- is the bot token prefix.',
    'Check the Slack webhook docs at https://api.slack.com/messaging/webhooks.',
    'The pk_live_51H8aBcDeFgHiJkLmNoPqRsTu publishable key is public.',
    'AIza is how Google API keys begin.',
    'npm_config_cache is an npm environment variable.',
    'glpat- tokens are GitLab personal access tokens.',
    'The secret_access_key field goes in ~/.aws/credentials.',
    'aws_secret_access_key = <paste yours here>',
    'Run `ssh-keygen -t ed25519` to make a key.',
    '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END PUBLIC KEY-----',
    '-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIEAgAAuTANBgkqhkiG9w0BAQUFADBa\n-----END CERTIFICATE-----',
    'We discussed private key management: BEGIN with rotation, END with revocation.',
    'Git SHAs like 3f9a1c2e7b8d4f6a0c1e2b3d4f5a6b7c8d9e0f1a are not secrets.',
    'A UUID 123e4567-e89b-12d3-a456-426614174000 is not either.',
  ])('leaves this alone: %s', (prose) => {
    expect(redactSecrets(prose)).toEqual({ text: prose, count: 0 })
  })
})

describe('isSecretFileName', () => {
  it.each([
    'server.pem',
    'TLS.KEY',
    'cert.p12',
    'id_rsa',
    'id_ed25519.pub',
    'credentials',
    'credentials.json',
    'secrets.yaml',
    'terraform.tfstate.backup',
    'kubeconfig',
  ])('skips %s', (name) => expect(isSecretFileName(name)).toBe(true))

  it.each([
    'Secrets of the Nile.md',
    'secrets.md',
    'my-credentials-checklist.md',
    'keys.md',
    'monkey.txt',
    '.key',
    'Keynote notes.md',
    'id_card.md',
  ])('keeps %s', (name) => expect(isSecretFileName(name)).toBe(false))
})

// Pins from the mutation run: each shape below leaked under a one-character
// change to its pattern while the suite above stayed green.
describe('redactSecrets: the shapes each pattern must cover', () => {
  const B64 = 'MIIEowIBAAKCAQEAzQwErTyUiOpAsDfGhJkLzXcVbNm0123456789abcdefghij'

  it.each([
    ['with Windows line endings', `-----BEGIN RSA PRIVATE KEY-----\r\n${B64}\r\nQWERTY==\r\n`],
    [
      'encrypted, with its armor headers',
      '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n' +
        `DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF\n\n${B64}\n`,
    ],
    [
      'PGP, with a blank line after BEGIN',
      `-----BEGIN PGP PRIVATE KEY BLOCK-----\n\n${B64}\n=abcd\n`,
    ],
  ])('replaces a key block cut off before END, %s', (_label, block) => {
    const out = redactSecrets(`${block}\nThe end.`)
    expect(out.text).not.toContain(B64)
    expect(out.text).toContain('The end.')
    expect(out.text.split('\n')).toHaveLength(`${block}\nThe end.`.split('\n').length)
  })

  const tail36 = 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5'
  it.each([
    ...['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'].map((p) => [p + tail36]),
    ...['xoxa', 'xoxb', 'xoxp', 'xoxr', 'xoxs', 'xoxe', 'xoxc', 'xoxd'].map((p) => [
      `${p}-1234-5678-abc`,
    ]),
    ...['AKIA', 'ASIA', 'ABIA', 'ACCA'].map((p) => [`${p}IOSFODNN7EXAMPLE`]),
    ['glpat-ab_cd-EFGHijklMNOPqrst'],
    // Unsigned: an empty signature after the second dot.
    ['eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjM0NTY3ODkwIn0.'],
  ])('replaces %s whole', (secret) => {
    const out = redactSecrets(`token ${secret} end`)
    expect(out.text).toBe(`token ${REDACTED} end`)
  })

  it('replaces an aws_secret_key value, keeping its name', () => {
    const secret = 'wJalrXUtnFEMI/K7MDENG/' + 'bPxRfiCYEXAMPLEKEY'
    expect(redactSecrets(`aws_secret_key = ${secret}`).text).toBe(`aws_secret_key = ${REDACTED}`)
  })

  // Each at exactly its shortest accepted length.
  it.each([
    ['an sk- key of 20', 'sk-' + 'aB3dE5fG7hI9jK1lM3nO'],
    ['a Stripe key of 16', 'sk_live_' + 'aB3dE5fG7hI9jK1l'],
    ['a JWT with 8-character parts', 'eyJ' + 'abcdefgh' + '.eyJ' + 'abcdefgh' + '.sig'],
  ])('replaces %s', (_label, secret) => {
    expect(redactSecrets(`x ${secret} y`).text).toBe(`x ${REDACTED} y`)
  })

  it('replaces a session token of exactly 100 characters, and not 99', () => {
    const token = 'A'.repeat(50) + 'b'.repeat(50)
    expect(redactSecrets(`SessionToken: ${token}`).text).toBe(`SessionToken: ${REDACTED}`)
    const short = token.slice(1)
    expect(redactSecrets(`SessionToken: ${short}`).count).toBe(0)
  })

  // A longer run is some other value, not a key cut from it.
  it('leaves a value one character longer than the key it resembles', () => {
    const aws41 = 'wJalrXUtnFEMI/K7MDENG/' + 'bPxRfiCYEXAMPLEKEYX'
    expect(redactSecrets(`aws_secret_access_key = ${aws41}`).count).toBe(0)
    const google36 = 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Qx'
    expect(redactSecrets(`key ${google36}`).count).toBe(0)
  })

  it.each([
    // Upper case only after the prefix: not random enough to be a key.
    'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    // No digit.
    'sk-AbcdEfghIjklMnopQrstUvwx',
    // A Slack-looking slug with no numeric segment.
    'xoxb-release-notes-draft',
    // Glued to a longer word.
    'XAKIAIOSFODNN7EXAMPLE',
  ])('leaves %s alone', (text) => {
    expect(redactSecrets(text)).toEqual({ text, count: 0 })
  })

  it('matches SSH key names only from the start of the name', () => {
    expect(isSecretFileName('paid_rsa_invoices.md')).toBe(false)
    expect(isSecretFileName('backup-id_rsa.md')).toBe(false)
  })
})

// Recovery phrases, generated here from made-up entropy: real formats, nobody's wallet.
describe('redactSecrets: seed phrases', () => {
  const entropy = (n: number, step: number) =>
    Uint8Array.from({ length: n }, (_, i) => (i * step + 11) % 256)
  const BIP39_12 = entropyToMnemonic(entropy(16, 37), wordlist)
  const BIP39_24 = entropyToMnemonic(entropy(32, 53), wordlist)
  const ALGORAND_25 = algosdk.mnemonicFromSeed(entropy(32, 29))
  // Constant entropy repeats words: the worst case for the distinct-word guard.
  const LOW_ENTROPY_25 = algosdk.mnemonicFromSeed(new Uint8Array(32).fill(7))
  const LOW_ENTROPY_24 = entropyToMnemonic(new Uint8Array(32).fill(0xa5), wordlist)

  it('generates phrases of the lengths under test', () => {
    expect(BIP39_12.split(' ')).toHaveLength(12)
    expect(BIP39_24.split(' ')).toHaveLength(24)
    expect(ALGORAND_25.split(' ')).toHaveLength(25)
  })

  it.each([
    ['a 12-word BIP-39 phrase', BIP39_12],
    ['a 24-word BIP-39 phrase', BIP39_24],
    ['a 25-word Algorand phrase', ALGORAND_25],
    ['a low-entropy 25-word phrase', LOW_ENTROPY_25],
    ['a low-entropy 24-word phrase', LOW_ENTROPY_24],
  ])('replaces %s with one marker', (_label, phrase) => {
    const out = redactSecrets(`Backup:\n${phrase}\nStored offline.`)
    expect(out).toEqual({ text: `Backup:\n${REDACTED}\nStored offline.`, count: 1 })
  })

  const words = ALGORAND_25.split(' ')
  it.each([
    ['one per line', words.join('\n')],
    ['comma-separated', words.join(', ')],
    ['numbered "1."', words.map((w, i) => `${i + 1}. ${w}`).join('\n')],
    ['numbered "1)" on one line', words.map((w, i) => `${i + 1}) ${w}`).join(' ')],
    ['in capitals', words.map((w) => w.toUpperCase()).join(' ')],
  ])('replaces a phrase written %s, keeping the line count', (_label, phrase) => {
    const note = `My wallet:\n\n${phrase}\n\nDone.`
    const out = redactSecrets(note)
    expect(out.count).toBe(1)
    for (const w of new Set(words))
      expect(out.text.toLowerCase()).not.toMatch(new RegExp(`\\b${w}\\b`))
    expect(out.text.split('\n')).toHaveLength(note.split('\n').length)
    // A leading "1." / "1)" stays: the number isn't the secret.
    expect(out.text).toMatch(/^My wallet:\n\n(1[.)] )?\[redacted secret\]/)
    expect(out.text.endsWith('\n\nDone.')).toBe(true)
  })

  // Decided: a longer run is redacted whole. A phrase pasted beside another
  // listed word ("note" on the next line) makes one, and must not leak.
  it('replaces a 26-word run whole, and a 12-word phrase with a listed word beside it', () => {
    expect(wordlist).toContain('note')
    const run26 = `${ALGORAND_25} note`
    expect(redactSecrets(run26)).toEqual({ text: REDACTED, count: 1 })
    const note = `${BIP39_12}\nnote`
    expect(redactSecrets(note)).toEqual({ text: `${REDACTED}\n`, count: 1 })
  })

  it('leaves a run of 11 listed words', () => {
    const eleven = BIP39_24.split(' ').slice(0, 11).join(' ')
    expect(redactSecrets(`${eleven}.`)).toEqual({ text: `${eleven}.`, count: 0 })
  })

  it('leaves 25 words of ordinary English', () => {
    const prose =
      'The garden needs water every morning before the sun gets too hot, and the tomatoes ' +
      'should be picked when they turn a deep and even red.'
    expect(prose.split(' ').length).toBeGreaterThanOrEqual(25)
    expect(redactSecrets(prose)).toEqual({ text: prose, count: 0 })
  })

  it('leaves filler that repeats one listed word', () => {
    const filler = 'word '.repeat(500)
    expect(redactSecrets(filler)).toEqual({ text: filler, count: 0 })
  })

  it('breaks a run at punctuation that is not a separator', () => {
    const half = words.slice(0, 13)
    const split = `${half.slice(0, 7).join(' ')}. ${half.slice(7).join(' ')}`
    // "7." between words would be numbering, a bare "." after a word is not.
    expect(redactSecrets(split).count).toBe(0)
  })
})
