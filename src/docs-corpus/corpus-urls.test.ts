import { describe, expect, it } from 'vitest'

import corpus from './corpus.json'

// The authoritative site paths (sans #anchor): the sitemap.xml the docs build
// emits, minus `/` and `/search`, which the corpus skips. When a docs page is
// added or its slug moves, update this list from that sitemap.
//
// Carried across the GitBook → Docusaurus migration UNCHANGED,
// which is the point: the docs repo pins each page's URL with `slug:` front
// matter precisely so this set survives a renderer swap. Verified against the
// sitemap.xml that build emits.
//
// If regenerating the corpus against a newer docs checkout changes this set,
// update the golden AND re-verify against the live sitemap — a silent drift
// here means dead doc links, both in the app's <DocsLink>s and in the citations
// the `zerosignal_docs` tool shows users.
const SITEMAP_PATHS = [
  '/building-apps/assistant',
  '/building-apps/connect',
  '/building-apps/sdks',
  '/concepts/confidential-compute',
  '/concepts/encryption-and-keys',
  '/concepts/health-and-compatibility',
  '/concepts/life-of-a-request',
  '/concepts/payment-flow',
  '/concepts/relays',
  '/concepts/staking-and-economics',
  '/concepts/verifying-attestation',
  '/for-operators/how-the-network-works',
  '/for-operators/quick-start',
  '/for-operators/what-is-an-operator',
  '/for-users/app-accounts',
  '/for-users/chat',
  '/for-users/connectors',
  '/for-users/conversations',
  '/for-users/funding',
  '/for-users/models',
  '/for-users/passkeys',
  '/for-users/pricing',
  '/for-users/privacy',
  '/for-users/quick-start',
  '/for-users/recovery',
  '/for-users/settings',
  '/for-users/shortcuts',
  '/for-users/syncing',
  '/for-users/the-operator-network',
  '/for-users/tools',
  '/for-users/troubleshooting',
  '/reference/cli',
  '/reference/cli-1',
  '/reference/endpoints',
  '/reference/environment-variables',
  '/reference/monitoring',
  '/reference/routing-preferences',
  '/running-a-node/built-in-tools',
  '/running-a-node/configuration',
  '/running-a-node/image-generation',
  '/running-a-node/installation',
  '/running-a-node/model-integrity',
  '/running-a-node/operations',
  '/running-a-node/privacy-and-retention',
  '/running-a-node/reaching-your-node',
  '/running-a-node/registration',
  '/running-a-node/serving-models',
  '/running-a-node/solana',
  '/running-a-node/tool-pricing',
  '/running-a-node/troubleshooting',
  '/using-the-proxy/configuration',
  '/using-the-proxy/connecting-tools',
  '/using-the-proxy/guides',
  '/using-the-proxy/guides/aider',
  '/using-the-proxy/guides/chatbox',
  '/using-the-proxy/guides/cherry-studio',
  '/using-the-proxy/guides/codex',
  '/using-the-proxy/guides/continue',
  '/using-the-proxy/guides/hermes',
  '/using-the-proxy/guides/librechat',
  '/using-the-proxy/guides/open-webui',
  '/using-the-proxy/guides/openclaw',
  '/using-the-proxy/guides/opencode',
  '/using-the-proxy/guides/pi',
  '/using-the-proxy/guides/sillytavern',
  '/using-the-proxy/mcp',
  '/using-the-proxy/overview',
  '/using-the-proxy/quick-start',
  '/using-the-proxy/running-as-a-service',
  '/using-the-proxy/running-in-docker',
  '/using-the-proxy/spending-grants',
  '/using-the-proxy/wallet-and-funding',
].sort()

describe('committed corpus URL paths', () => {
  const distinctBasePaths = [
    ...new Set(
      corpus.chunks
        .map((c) => c.urlPath)
        .filter((u): u is string => u !== null)
        .map((u) => u.split('#')[0]),
    ),
  ].sort()

  it('exactly matches the authoritative sitemap', () => {
    expect(distinctBasePaths).toEqual(SITEMAP_PATHS)
  })

  // Underscores are allowed: anchors now come from the same github-slugger
  // Docusaurus uses, which keeps them (`#servertlsip_sync` for the
  // `server.tls.ip_sync` heading). The old GitBook-approximating slugifier
  // rewrote them to hyphens, which is why this was `[a-z0-9-]+` before.
  it('anchors, when present, are slug-shaped', () => {
    for (const c of corpus.chunks) {
      if (c.urlPath?.includes('#')) {
        expect(c.urlPath.split('#')[1]).toMatch(/^[a-z0-9_-]+$/)
      }
    }
  })

  it('records docs provenance and non-empty chunks', () => {
    expect(corpus.docsCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(corpus.chunkCount).toBe(corpus.chunks.length)
    expect(corpus.chunks.length).toBeGreaterThan(0)
  })
})
