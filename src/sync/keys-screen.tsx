import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ExternalLink, Lock } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Input } from '@/components/ui/input'
import { Checkbox } from '@/components/ui/checkbox'
import { providerById } from '../persistence/mirror/backends/s3/providers'
import type { S3FormValues } from '../persistence/mirror/backends/s3/setup'
import { consoleFor } from './provider-notes'
import { Field } from './provider-screen'

// Screen 6 — the only screen that asks for anything secret, and the shortest
// one it can be: the bucket (already generated), the two keys, and at most one
// more field the preset genuinely cannot supply.

/**
 * Which single extra field this provider needs.
 *
 * Everything else came from the preset. `null` for Filebase, whose endpoint and
 * region are both fixed — which is what "fewest steps" means in practice — and
 * for "Other", whose fields all live under Advanced on the provider screen.
 *
 * AWS asks for the REGION rather than the endpoint, even though its preset
 * supplies neither: the endpoint is `https://s3.<region>.amazonaws.com` and is
 * derived below. Asking for both is asking the user to keep two copies of one
 * value in agreement, and the failure when they drift is a 301 or an
 * `AuthorizationHeaderMalformed` that names neither field.
 */
function missingField(providerId: S3FormValues['providerId']): 'endpoint' | 'region' | null {
  if (providerId === 'aws') return 'region'
  if (providerId === 'other') return null
  return providerById(providerId).endpoint === null ? 'endpoint' : null
}

/** AWS's endpoint is a function of its region, so it is never asked for. */
export function awsEndpointFor(region: string): string {
  const trimmed = region.trim()
  return trimmed ? `https://s3.${trimmed}.amazonaws.com` : ''
}

export function KeysScreen({
  draft,
  onDraftChange,
  /** Opened, and the region focused, when the checks blame the region trap. */
  focusField,
  /** Changes on every Fix, so pressing the same one twice refocuses. */
  focusNonce,
}: {
  draft: S3FormValues
  onDraftChange: (patch: Partial<S3FormValues>) => void
  focusField?: 'bucket' | 'accessKeyId' | 'region'
  focusNonce?: number
}) {
  const provider = providerById(draft.providerId)
  // The console page the two keys are copied from. Offered HERE and not only
  // on the console checklist, because this is the screen where they are wanted
  // — one value at a time, with a tab switch between them.
  const keysConsole = consoleFor(draft.providerId).keys
  const extra = missingField(draft.providerId)
  const [advancedOpen, setAdvancedOpen] = useState(focusField === 'region')
  // The region lives behind Advanced, so a Fix aimed at it has to open the
  // disclosure as well as focus the field — including on a second Fix, after
  // the user has shut it again.
  useEffect(() => {
    if (focusField === 'region') setAdvancedOpen(true)
  }, [focusField, focusNonce])
  const regionRef = useRef<HTMLInputElement>(null)
  const bucketRef = useRef<HTMLInputElement>(null)
  const keyRef = useRef<HTMLInputElement>(null)

  // The preset leaves AWS's endpoint empty because it cannot know the region.
  // Seeded here rather than in `applyProvider`, which is shared with the old
  // settings form and asks for both fields.
  const seededEndpoint = useRef(false)
  useEffect(() => {
    if (draft.providerId !== 'aws' || draft.endpoint.trim() || seededEndpoint.current) return
    seededEndpoint.current = true
    onDraftChange({ endpoint: awsEndpointFor(draft.region) })
  }, [draft.providerId, draft.endpoint, draft.region, onDraftChange])

  useEffect(() => {
    if (focusField === 'region') regionRef.current?.focus()
    else if (focusField === 'bucket') bucketRef.current?.focus()
    else if (focusField === 'accessKeyId') keyRef.current?.focus()
  }, [focusField, focusNonce])

  const pill = 'rounded-full font-mono text-[12.5px]'

  return (
    <>
      <div className="flex flex-col gap-3.5">
        <Field label="Bucket">
          <Input
            ref={bucketRef}
            value={draft.bucket}
            onChange={(e) => onDraftChange({ bucket: e.target.value })}
            data-testid="sync-keys-bucket"
            className={pill}
          />
        </Field>

        <Field label={provider.accessKeyLabel}>
          <Input
            ref={keyRef}
            value={draft.accessKeyId}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => onDraftChange({ accessKeyId: e.target.value })}
            data-testid="sync-keys-access"
            className={pill}
          />
        </Field>

        <Field label={provider.secretKeyLabel}>
          <Input
            type="password"
            value={draft.secretAccessKey}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => onDraftChange({ secretAccessKey: e.target.value })}
            data-testid="sync-keys-secret"
            className={pill}
          />
        </Field>

        {keysConsole ? (
          <a
            href={keysConsole}
            target="_blank"
            rel="noreferrer noopener"
            data-testid="sync-keys-console"
            className="flex items-center gap-1 self-start text-[12px] text-(--zs-accent) hover:underline"
          >
            Open {provider.label} keys
            <ExternalLink aria-hidden className="size-3" />
          </a>
        ) : null}

        {extra === 'endpoint' ? (
          <Field label="Account endpoint">
            <Input
              value={draft.endpoint}
              placeholder={provider.endpointPlaceholder}
              onChange={(e) => onDraftChange({ endpoint: e.target.value })}
              data-testid="sync-keys-endpoint"
              className={pill}
            />
          </Field>
        ) : null}

        {extra === 'region' ? (
          <Field label="Region">
            <Input
              ref={regionRef}
              value={draft.region}
              onChange={(e) =>
                onDraftChange({
                  region: e.target.value,
                  endpoint: awsEndpointFor(e.target.value),
                })
              }
              data-testid="sync-keys-region"
              className={pill}
            />
            <span className="font-mono text-[11.5px] text-muted-foreground">
              {awsEndpointFor(draft.region) || 'endpoint follows the region'}
            </span>
          </Field>
        ) : null}
      </div>

      <div className="flex flex-col gap-3">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          aria-expanded={advancedOpen}
          data-testid="sync-keys-advanced"
          className="flex items-center gap-1.5 self-start text-[13px] text-muted-foreground transition-colors hover:text-foreground"
        >
          Advanced
          <span className="text-[12px]">
            {draft.prefix || 'no prefix'} · {draft.forcePathStyle ? 'path-style' : 'virtual-host'}
          </span>
          <ChevronDown
            aria-hidden
            className={cn(
              'size-3.5 transition-transform duration-200',
              advancedOpen && 'rotate-180',
            )}
          />
        </button>
        {advancedOpen ? (
          <div className="flex flex-col gap-3">
            <Field label="Folder inside the bucket">
              <Input
                value={draft.prefix}
                placeholder="chats"
                onChange={(e) => onDraftChange({ prefix: e.target.value })}
                data-testid="sync-keys-prefix"
                className={pill}
              />
            </Field>
            {/* The region lives here for every provider whose preset supplies
                one, and it is where the Fix from a rejected signature lands:
                `AuthorizationHeaderMalformed` reads as a credential problem and
                is not one. */}
            {extra !== 'region' ? (
              <Field label="Region">
                <Input
                  ref={regionRef}
                  value={draft.region}
                  onChange={(e) => onDraftChange({ region: e.target.value })}
                  data-testid="sync-keys-region"
                  className={pill}
                />
              </Field>
            ) : null}
            <label className="flex items-center gap-2.5 text-[13px] text-foreground">
              <Checkbox
                checked={draft.forcePathStyle}
                onCheckedChange={(v) => onDraftChange({ forcePathStyle: v === true })}
                data-testid="sync-keys-path-style"
              />
              Address the bucket as part of the path
            </label>
          </div>
        ) : null}
      </div>

      <p className="flex items-center gap-1.5 font-mono text-[11px] tracking-[0.02em] text-muted-foreground">
        <Lock aria-hidden className="size-3.5 shrink-0 text-(--zs-accent)" />
        Stored in this browser, encrypted under your passkey
      </p>

      <p className="text-[12.5px] text-muted-foreground" data-testid="sync-keys-footnote">
        The checks talk to your bucket from this browser. Nothing is saved until they pass.
      </p>
    </>
  )
}
