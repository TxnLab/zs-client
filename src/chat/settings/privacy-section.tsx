import { useEffect, useMemo, useState } from 'react'
import { Info } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { DocsLink } from '@/components/docs-link'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { defaultAlgodEndpoint } from '../../algorand/algod'
import {
  normalizeAlgodEndpoint,
  normalizeAlgodToken,
  setAlgodEndpointOverride,
  setAlgodTokenOverride,
  useAlgodEndpointOverride,
  useAlgodTokenOverride,
} from '../../algorand/algod-endpoint-pref'
import {
  clearPrivacyOverride,
  setPrivacyEnabled,
  usePrivacyEnabled,
  usePrivacyOverridden,
} from '../../operators/privacy-config'
import { Fieldset, SettingRow } from './setting-row'

// Settings → IP Privacy. Two device-wide knobs that govern what third parties
// can learn about the user's IP:
//   - Relay privacy: routes inference requests through a relay operator so the
//     answering node never sees the client IP (the runtime face of the
//     VITE_ZS_PRIVACY flag — see operators/privacy-config.ts).
//   - Algod endpoint + API token: point on-chain queries at the user's own
//     algod node (with the token it requires) so the node runner can't tie
//     their IP to balance/txn lookups (see algorand/algod-endpoint-pref.ts).
export function PrivacySection() {
  const privacyEnabled = usePrivacyEnabled()
  // The toggle inherits the deployment's default until the user touches it;
  // once pinned, offer the way back — same affordance the two fields below get.
  const privacyOverridden = usePrivacyOverridden()

  // The endpoint field commits on blur / Enter (not per keystroke) so a
  // half-typed URL doesn't churn the algod client cache or get rejected
  // mid-type. `draft` is local; `storedEndpoint` is the persisted raw value.
  const storedEndpoint = useAlgodEndpointOverride()
  const [draft, setDraft] = useState(storedEndpoint)
  useEffect(() => {
    // Re-seed when the stored value changes elsewhere (Reset, another tab, or
    // the normalization that runs on commit).
    setDraft(storedEndpoint)
  }, [storedEndpoint])

  const defaultEndpoint = useMemo(() => defaultAlgodEndpoint(), [])
  const trimmed = draft.trim()
  const invalid = trimmed !== '' && normalizeAlgodEndpoint(trimmed) === null
  const isOverridden = normalizeAlgodEndpoint(storedEndpoint) !== null

  const commit = () => {
    if (invalid) return
    const next = trimmed === '' ? null : trimmed
    // Skip the write (and the client-cache reset) when nothing actually
    // changed — e.g. the user just tabbed through the field.
    if (normalizeAlgodEndpoint(next) === normalizeAlgodEndpoint(storedEndpoint)) return
    setAlgodEndpointOverride(next)
  }

  // The API token mirrors the endpoint field: local draft, commit on blur /
  // Enter so a half-typed token doesn't churn the client cache. No validation —
  // a token is an opaque string.
  const storedToken = useAlgodTokenOverride()
  const [tokenDraft, setTokenDraft] = useState(storedToken)
  useEffect(() => {
    setTokenDraft(storedToken)
  }, [storedToken])
  const tokenOverridden = normalizeAlgodToken(storedToken) !== null

  const commitToken = () => {
    const next = tokenDraft.trim() === '' ? null : tokenDraft
    if (normalizeAlgodToken(next) === normalizeAlgodToken(storedToken)) return
    setAlgodTokenOverride(next)
  }

  return (
    <section data-testid="settings-privacy-section" className="flex flex-col gap-6">
      <Fieldset title="Relay privacy" aside="Stored only on this device">
        <SettingRow
          inline
          label="Route requests through a relay"
          labelFor="privacy-relay-toggle"
          description={
            <>
              Hides your IP address from the node that answers each request. Off is a little faster,
              but the answering node then sees your IP.{' '}
              <DocsLink
                topic="privacy"
                data-testid="settings-privacy-relay-docs-link"
                className="text-(--zs-accent-soft) hover:underline"
              >
                Learn more
              </DocsLink>
            </>
          }
        >
          <div className="flex items-center gap-2">
            {privacyOverridden ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={clearPrivacyOverride}
                data-testid="settings-privacy-relay-reset"
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                Reset
              </Button>
            ) : null}
            <Switch
              id="privacy-relay-toggle"
              checked={privacyEnabled}
              onCheckedChange={(v) => setPrivacyEnabled(v === true)}
              data-testid="settings-privacy-relay-toggle"
              aria-label="Route requests through a relay"
            />
          </div>
        </SettingRow>
      </Fieldset>

      {/* Title doubles as the endpoint field's label (no separate label row) so
          the pane stays compact; the input carries an aria-label for a11y. */}
      <Fieldset title="Algorand node" aside="Stored only on this device">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Input
              id="privacy-algod-endpoint"
              data-testid="settings-privacy-algod-input"
              aria-label="Algod endpoint"
              className="flex-1"
              value={draft}
              placeholder={defaultEndpoint}
              inputMode="url"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-invalid={invalid || undefined}
              aria-describedby={invalid ? 'privacy-algod-error' : undefined}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commit()
                }
              }}
            />
            {isOverridden ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setAlgodEndpointOverride(null)}
                data-testid="settings-privacy-algod-reset"
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                Reset
              </Button>
            ) : null}
          </div>
          {invalid ? (
            <span
              id="privacy-algod-error"
              data-testid="settings-privacy-algod-error"
              className="text-[12.5px] text-destructive"
            >
              Enter a node URL like https://my-node.example — no query string, #fragment, or
              username:password.
            </span>
          ) : null}
          <span className="text-[12.5px] leading-[1.55] text-muted-foreground">
            Balance checks and transactions go to a public Algorand node by default, which can see
            your IP. Point this at your own node to keep them private, or leave blank for the
            default.{' '}
            <DocsLink
              topic="privacyNode"
              data-testid="settings-privacy-algod-docs-link"
              className="text-(--zs-accent-soft) hover:underline"
            >
              Learn more
            </DocsLink>
          </span>
        </div>

        {/* Plain text (not a password) on purpose: an algod token isn't a secret
            worth masking here, and type=password makes password managers offer to
            save it. */}
        <div className="flex flex-col gap-2">
          <label htmlFor="privacy-algod-token" className="text-sm font-medium text-foreground">
            Algorand API token
          </label>
          <div className="flex items-center gap-2">
            <Input
              id="privacy-algod-token"
              data-testid="settings-privacy-algod-token-input"
              className="flex-1"
              value={tokenDraft}
              placeholder="Optional — leave blank for public nodes"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => setTokenDraft(e.target.value)}
              onBlur={commitToken}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commitToken()
                }
              }}
            />
            {tokenOverridden ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setAlgodTokenOverride(null)}
                data-testid="settings-privacy-algod-token-reset"
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                Reset
              </Button>
            ) : null}
          </div>
          <span className="text-[12.5px] leading-[1.55] text-muted-foreground">
            Only needed if your node requires an access token. Leave blank for public nodes like the
            default.
          </span>
        </div>
      </Fieldset>

      <p
        data-testid="settings-privacy-vpn-note"
        className="flex items-start gap-2 border-t border-border/60 pt-4 text-[12.5px] leading-[1.55] text-muted-foreground"
      >
        <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <span>
          A relay keeps the node that answers from ever seeing your IP. But something always
          connects to you directly: the relay operator, or the algod node you use - and that first
          hop sees your real IP. For full IP privacy, put your connection behind a VPN (or Tor).
        </span>
      </p>
    </section>
  )
}
