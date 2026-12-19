/**
 * The persistent left rail of the recovery journey: brand wordmark, the
 * intent-keyed header, a vertical 4-step timeline, and footer reassurances.
 * Below lg (container ≤1023px) it collapses into a continuous top section — the
 * intent header, timeline, and footer all drop out, leaving the wordmark + a
 * compact "Step N of 4" meter as the orientation anchor across every step.
 */
import { Check, Lock, Plug } from 'lucide-react'

import { cn } from '@/lib/utils'
import { ZeroSignalWordmark } from '@/components/zerosignal-logo'

import { HEADERS, STEPS, type JourneyStep, type RailState, type RecoveryIntent } from './constants'
import { MarketingLink } from '@/components/marketing-link'

export function RecoveryRail({
  intent,
  railState,
  steps = STEPS,
  homeLinkDisabled = false,
}: {
  intent: RecoveryIntent
  railState: RailState
  // Mode-aware step list (step 1 copy differs phrase vs assertion). Defaults
  // to the phrase-mode list for back-compat.
  steps?: readonly JourneyStep[]
  // While the account move is committing on-chain (minting/sweeping/carrying)
  // the wordmark drops its home link so a stray click can't strand the user
  // mid-sweep. Every other phase is safe to leave.
  homeLinkDisabled?: boolean
}) {
  const header = HEADERS[intent]
  const stepIdx = Math.min(railState.active, steps.length - 1)
  const meterLabel =
    railState.done >= steps.length
      ? 'All steps complete'
      : `Step ${stepIdx + 1} of ${steps.length} · ${steps[stepIdx].title}`

  return (
    <aside className="relative z-10 flex flex-col overflow-hidden border-r border-(--zs-line) bg-[color-mix(in_srgb,var(--card)_55%,var(--background))] px-11 pt-10 pb-[34px] @max-[1023px]:overflow-visible @max-[1023px]:border-0 @max-[1023px]:bg-transparent @max-[1023px]:px-[22px] @max-[1023px]:pt-[18px] @max-[1023px]:pb-0">
      {/* Rail glow — desktop only; the mobile surface uses one shared glow. */}
      <div
        aria-hidden
        className="pointer-events-none absolute top-[-160px] left-[-180px] -z-10 size-[460px] rounded-full bg-(--zs-glow-faint) blur-[110px] @max-[1023px]:hidden"
      />

      <div className="mb-11 flex items-center @max-[1023px]:mb-5">
        {homeLinkDisabled ? (
          <ZeroSignalWordmark className="h-[22px] w-auto text-foreground" />
        ) : (
          <MarketingLink
            to="/"
            aria-label="ZeroSignal home"
            className="flex items-center text-foreground"
          >
            <ZeroSignalWordmark className="h-[22px] w-auto" />
          </MarketingLink>
        )}
      </div>

      {/* Intent header — desktop only. Below lg the intro is dropped entirely
          so every step shares the same compact layout (progress meter → Back →
          task content); step 1 leads with its own "Enter your recovery phrase"
          heading there. The two title phrases are nowrap + space-joined so the
          title breaks only between them in the narrow 408px rail. */}
      <div className="mb-[34px] flex flex-col gap-3.5 @max-[1023px]:hidden">
        <span className="font-mono text-[11px] tracking-[0.22em] text-(--zs-accent) uppercase">
          {header.eyebrow}
        </span>
        <h1 className="font-heading text-[30px] leading-[1.06] font-bold tracking-tight">
          <span className="whitespace-nowrap">{header.title[0]}</span>{' '}
          <span className="whitespace-nowrap">{header.title[1]}</span>
        </h1>
        <p className="max-w-[300px] text-sm leading-[1.55] text-muted-foreground">{header.sub}</p>
      </div>

      {/* Mobile-only orientation anchor: label + 4-segment meter, shown on
          every step (the timeline's stand-in below lg). */}
      <div className="hidden font-mono text-[11px] tracking-[0.04em] text-muted-foreground @max-[1023px]:block">
        {meterLabel}
      </div>
      <div className="mt-3 hidden gap-1.5 @max-[1023px]:flex">
        {steps.map((step, i) => (
          <span
            key={step.title}
            className={cn(
              'h-1 flex-1 rounded-full',
              i < railState.done
                ? 'bg-primary opacity-50'
                : i === railState.active
                  ? 'bg-primary'
                  : 'bg-(--zs-line)',
            )}
          />
        ))}
      </div>

      {/* Desktop vertical timeline. */}
      <ol className="flex flex-col @max-[1023px]:hidden">
        {steps.map((step, i) => {
          const state =
            i < railState.done ? 'done' : i === railState.active ? 'active' : 'incomplete'
          const Icon = state === 'done' ? Check : step.icon
          const isLast = i === steps.length - 1
          return (
            <li
              key={step.title}
              className="relative grid grid-cols-[38px_1fr] gap-4 pb-6 last:pb-0"
            >
              {/* Connector hairline to the next step. */}
              {!isLast && (
                <span
                  aria-hidden
                  className={cn(
                    'absolute top-10 bottom-1 left-[18px] w-0.5 transition-colors duration-300',
                    state === 'done' ? 'bg-primary' : 'bg-(--zs-line)',
                  )}
                />
              )}
              <span
                className={cn(
                  'z-10 grid size-[38px] place-items-center rounded-[11px] border-[1.5px] bg-background transition-all duration-300 [&_svg]:size-[19px]',
                  state === 'incomplete' && 'border-(--zs-line) text-muted-foreground',
                  // Active node uses the brighter --zs-accent for BOTH icon and
                  // border (matching the prototype) so it reads as the current
                  // step — in dark mode plain --primary cyan was dimmer than the
                  // following step's muted icon. In light mode --zs-accent ===
                  // --primary (no-op). Color-only glow pulse on the active node
                  // (zs-rail-node-pulse) signals the step is in progress.
                  state === 'active' &&
                    'zs-rail-node-pulse border-(--zs-accent) text-(--zs-accent) shadow-[0_0_0_4px_var(--zs-glow-faint)]',
                  state === 'done' && 'border-primary bg-primary text-primary-foreground',
                )}
              >
                <Icon />
              </span>
              <div className="min-w-0">
                <div
                  className={cn(
                    'pt-2 text-[15px] font-semibold transition-colors duration-300',
                    state === 'incomplete' ? 'text-muted-foreground' : 'text-foreground',
                  )}
                >
                  {step.title}
                </div>
                {state === 'active' && (
                  <p className="mt-1.5 max-w-[290px] text-[13px] leading-normal text-muted-foreground">
                    {step.description}
                  </p>
                )}
              </div>
            </li>
          )
        })}
      </ol>

      {/* Footer reassurances — desktop only. */}
      <div className="mt-auto flex flex-col gap-[11px] border-t border-(--zs-line) pt-[22px] @max-[1023px]:hidden">
        <Reassurance>Your phrase is verified locally, in this browser.</Reassurance>
        <Reassurance plug>Nothing transits the network in the clear.</Reassurance>
      </div>
    </aside>
  )
}

function Reassurance({ children, plug = false }: { children: React.ReactNode; plug?: boolean }) {
  return (
    <div className="flex items-center gap-2.5 text-[12.5px] text-muted-foreground">
      <ReassuranceIcon plug={plug} />
      {children}
    </div>
  )
}

function ReassuranceIcon({ plug }: { plug: boolean }) {
  const Icon = plug ? Plug : Lock
  return <Icon className="size-[15px] shrink-0 text-(--zs-accent)" />
}
