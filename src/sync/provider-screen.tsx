import { useState } from 'react'
import { ChevronDown } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import {
  providerById,
  providersInCategory,
  S3_PROVIDER_CATEGORIES,
  type S3ProviderId,
} from '../persistence/mirror/backends/s3/providers'
import type { S3FormValues } from '../persistence/mirror/backends/s3/setup'

// Screen 4 — commit endpoint, region and path-style WITHOUT showing those
// fields. Picking a provider is the whole interaction; the three values it
// settles are shown as a summary strip so the user can see what was decided
// without being asked to decide it.

export function ProviderScreen({
  draft,
  onChooseProvider,
  onDraftChange,
}: {
  draft: S3FormValues
  onChooseProvider: (id: S3ProviderId) => void
  onDraftChange: (patch: Partial<S3FormValues>) => void
}) {
  const provider = providerById(draft.providerId)
  const [advancedOpen, setAdvancedOpen] = useState(false)

  return (
    <>
      <div className="flex flex-col gap-4">
        {S3_PROVIDER_CATEGORIES.map((category) => (
          <div key={category.id} className="flex flex-col gap-2">
            <span className="text-[13px] text-muted-foreground">{category.label}</span>
            <div className="flex flex-wrap gap-2">
              {providersInCategory(category.id).map((p) => {
                const selected = p.id === draft.providerId
                return (
                  <button
                    key={p.id}
                    type="button"
                    data-testid={`sync-provider-${p.id}`}
                    data-selected={selected}
                    onClick={() => onChooseProvider(p.id)}
                    className={cn(
                      'flex items-center gap-2 rounded-full border px-4 py-2 text-[13.5px] font-medium transition-colors',
                      selected
                        ? 'border-foreground bg-muted text-foreground'
                        : 'border-input text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {p.label}
                    {p.id === 'filebase' ? (
                      <span className="rounded-full border border-[color-mix(in_srgb,var(--zs-accent)_35%,transparent)] bg-[color-mix(in_srgb,var(--zs-accent)_14%,transparent)] px-1.5 py-0.5 font-mono text-[9.5px] tracking-[0.1em] text-(--zs-accent) uppercase">
                        Fewest steps
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          </div>
        ))}
      </div>

      <p className="text-[13px] text-muted-foreground">
        Any of these works — Filebase is the quickest to set up.
      </p>

      {/* The point of the screen: these three are decided, and never appear as
          inputs. Showing them read-only is what makes that legible rather than
          merely absent.

          Labelled rows, not a run-on strip. The strip put three values on one
          line separated by `·`, which asked the reader to already know what each
          one was — `auto` and `path-style` name nothing on their own. It also had
          to wrap on every provider but Filebase, and a wrap in the middle of a
          list of values reads as damage. A row per value answers both: the
          label says what the value IS, and an endpoint too long for its column
          wraps inside that column without moving anything else. */}
      <dl
        className="grid grid-cols-[92px_1fr] gap-x-4 gap-y-2 rounded-[14px] bg-muted px-4 py-3.5"
        data-testid="sync-preset-summary"
      >
        <dt className="col-span-2 mb-0.5 font-mono text-[10px] tracking-[0.12em] text-muted-foreground uppercase">
          Set by the preset
        </dt>
        {(
          [
            // Host only. The scheme is never in question — every preset is
            // https — and it is the half of the value that says nothing about
            // which provider this is.
            [
              'Endpoint',
              (provider.endpoint ?? provider.endpointPlaceholder).replace(/^https?:\/\//, ''),
            ],
            ['Region', provider.region],
            ['Addressing', provider.forcePathStyle ? 'path-style' : 'virtual-host style'],
          ] as const
        ).map(([label, value]) => (
          // `contents` so both cells join the OUTER grid: the label column stays
          // one width down the whole list, which is the property that keeps a
          // wrapped endpoint from shifting the rows above and below it.
          <div key={label} className="contents">
            <dt className="text-[13px] text-muted-foreground">{label}</dt>
            <dd className="min-w-0 font-mono text-[12.5px] break-words text-foreground">{value}</dd>
          </div>
        ))}
      </dl>

      {/* Advanced exists only for "Other": for every named provider these
          values are the preset, and offering to edit them is offering to break
          them. */}
      {draft.providerId === 'other' ? (
        <div className="flex flex-col gap-3">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            aria-expanded={advancedOpen}
            data-testid="sync-provider-advanced"
            className="flex items-center gap-1.5 self-start text-[13px] text-muted-foreground transition-colors hover:text-foreground"
          >
            Advanced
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
              <Field label="Endpoint">
                <Input
                  value={draft.endpoint}
                  placeholder={provider.endpointPlaceholder}
                  onChange={(e) => onDraftChange({ endpoint: e.target.value })}
                  data-testid="sync-field-endpoint"
                  className="rounded-full font-mono text-[12.5px]"
                />
              </Field>
              <Field label="Region">
                <Input
                  value={draft.region}
                  onChange={(e) => onDraftChange({ region: e.target.value })}
                  data-testid="sync-field-region"
                  className="rounded-full font-mono text-[12.5px]"
                />
              </Field>
              <Field label="Folder inside the bucket">
                <Input
                  value={draft.prefix}
                  placeholder="chats"
                  onChange={(e) => onDraftChange({ prefix: e.target.value })}
                  data-testid="sync-field-prefix"
                  className="rounded-full font-mono text-[12.5px]"
                />
              </Field>
              <label className="flex items-center gap-2.5 text-[13px] text-foreground">
                <Checkbox
                  checked={draft.forcePathStyle}
                  onCheckedChange={(v) => onDraftChange({ forcePathStyle: v === true })}
                  data-testid="sync-field-path-style"
                />
                Address the bucket as part of the path
              </label>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label className="text-[13px] font-medium">{label}</Label>
      {children}
    </div>
  )
}
