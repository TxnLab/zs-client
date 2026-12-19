/**
 * The onboarding modal's left rail — a sibling of src/recover/recovery-rail.tsx,
 * reusing its node/connector/timeline + responsive segmented-meter patterns so
 * the funding flow reads as the same family as recovery/migration. Brand
 * wordmark, the "GETTING STARTED" header, and a 3-step vertical timeline
 * (Account created · Add funds · Start chatting). Below md the rail collapses
 * to wordmark + a compact "Step N of 3" segmented meter at the top of the
 * single-column layout (matching the modal's md two-pane switch).
 */
import { Check, Coins, CreditCard, MessageSquare, type LucideIcon } from 'lucide-react'

import { cn } from '@/lib/utils'
import { ZeroSignalWordmark } from '@/components/zerosignal-logo'

import type { OnboardingRailState } from './onboarding-context'

interface RailStep {
  icon: LucideIcon
  title: string
  description: string
}

// Step 2 names the lanes the picker actually offers: with the card lane gated
// off (static build) there is only crypto, and its glyph follows. Titles are
// invariant, so the list keys stay stable across builds.
function railSteps(showCardLane: boolean): readonly RailStep[] {
  return [
    {
      icon: Check,
      title: 'Account created',
      description: 'Your passkey is your account — and the wallet that pays for your chats.',
    },
    {
      icon: showCardLane ? CreditCard : Coins,
      title: 'Add funds',
      description: showCardLane
        ? 'Card or crypto — it lands as dollars.'
        : 'Crypto — it lands as dollars.',
    },
    {
      icon: MessageSquare,
      title: 'Start chatting',
      description: 'Every message pays its own way from your balance — no subscription.',
    },
  ]
}

export function OnboardingRail({
  railState,
  showCardLane,
}: {
  railState: OnboardingRailState
  showCardLane: boolean
}) {
  const STEPS = railSteps(showCardLane)
  const stepIdx = Math.min(railState.active, STEPS.length - 1)
  const meterLabel = `Step ${stepIdx + 1} of ${STEPS.length} · ${STEPS[stepIdx].title}`

  return (
    <aside className="relative z-10 flex flex-col overflow-hidden border-r border-(--zs-line) bg-[color-mix(in_srgb,var(--card)_55%,var(--background))] px-6 py-[26px] xl:px-8 xl:py-[34px] max-md:border-0 max-md:bg-transparent max-md:px-5 max-md:pt-5 max-md:pb-4">
      {/* Rail glow — desktop only. */}
      <div
        aria-hidden
        className="pointer-events-none absolute top-[-150px] left-[-170px] -z-10 size-[440px] rounded-full bg-(--zs-glow-faint) blur-[110px] max-md:hidden"
      />

      <div className="mb-9 flex items-center max-md:mb-4">
        <ZeroSignalWordmark className="h-[20px] w-auto text-foreground" />
      </div>

      {/* Intent header — desktop only. */}
      <div className="mb-7 flex flex-col gap-3 max-md:hidden">
        <span className="font-mono text-[11px] tracking-[0.22em] text-(--zs-accent) uppercase">
          Getting started
        </span>
        <h2 className="font-heading text-[23px] leading-[1.08] font-bold tracking-tight">
          Fund your account.
        </h2>
        <p className="max-w-[230px] text-sm leading-[1.55] text-muted-foreground">
          Add money once. Every message then pays its own way — no subscription.
        </p>
      </div>

      {/* Mobile-only orientation anchor: label + 3-segment meter. */}
      <div className="hidden font-mono text-[11px] tracking-[0.04em] text-muted-foreground max-md:block">
        {meterLabel}
      </div>
      <div className="mt-3 hidden gap-1.5 max-md:flex">
        {STEPS.map((step, i) => (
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
      <ol className="flex flex-col max-md:hidden">
        {STEPS.map((step, i) => {
          const state =
            i < railState.done ? 'done' : i === railState.active ? 'active' : 'incomplete'
          const Icon = state === 'done' ? Check : step.icon
          const isLast = i === STEPS.length - 1
          return (
            <li
              key={step.title}
              className="relative grid grid-cols-[34px_1fr] gap-3.5 pb-[18px] last:pb-0 xl:pb-7"
            >
              {!isLast && (
                <span
                  aria-hidden
                  className={cn(
                    'absolute top-9 bottom-1 left-4 w-0.5 transition-colors duration-300',
                    state === 'done' ? 'bg-primary' : 'bg-(--zs-line)',
                  )}
                />
              )}
              <span
                className={cn(
                  'z-10 grid size-[34px] place-items-center rounded-[9px] border-[1.5px] bg-background transition-all duration-300 [&_svg]:size-[17px]',
                  state === 'incomplete' && 'border-(--zs-line) text-muted-foreground',
                  // Active node uses the brighter --zs-accent for BOTH icon and
                  // border (matching the prototype) so it reads as the current
                  // step — in dark mode plain --primary cyan was dimmer than the
                  // following step's muted icon. In light mode --zs-accent ===
                  // --primary (no-op).
                  state === 'active' &&
                    'border-(--zs-accent) text-(--zs-accent) shadow-[0_0_0_4px_var(--zs-glow-faint)]',
                  // Color-only glow pulse signals "in progress" — suppressed on
                  // the last step, which is only ever active on the terminal
                  // funded screen (the step is done, not pending).
                  state === 'active' && !isLast && 'zs-rail-node-pulse',
                  state === 'done' && 'border-primary bg-primary text-primary-foreground',
                )}
              >
                <Icon />
              </span>
              <div className="min-w-0">
                <div
                  className={cn(
                    'pt-1.5 text-[14px] font-semibold transition-colors duration-300',
                    state === 'incomplete' ? 'text-muted-foreground' : 'text-foreground',
                  )}
                >
                  {step.title}
                </div>
                {state === 'active' && (
                  <p className="mt-1 max-w-[200px] text-[12.5px] leading-normal text-muted-foreground">
                    {step.description}
                  </p>
                )}
              </div>
            </li>
          )
        })}
      </ol>
    </aside>
  )
}
