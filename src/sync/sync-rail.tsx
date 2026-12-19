/**
 * The `/sync` wizard's left rail: wordmark, lane-keyed heading, and the step
 * timeline for the path the user chose. Below 1023px it collapses to the
 * wordmark plus a segmented meter, exactly as `RecoveryRail` does.
 *
 * The collapse classes are written out literally here rather than passed as a
 * breakpoint value — Tailwind v4 resolves variant prefixes at build time, so a
 * composed one emits nothing. That constraint is why `step-rail.tsx` is a
 * primitive taking class strings instead of a rail component taking a config.
 */

import { ZeroSignalWordmark } from '@/components/zerosignal-logo'
import { RailMeter, RailTimeline } from '@/components/step-rail'

import {
  railHeadingFor,
  railStateFor,
  railStepsForLane,
  type SyncLane,
  type SyncStepId,
} from './constants'
import { MarketingLink } from '@/components/marketing-link'

export function SyncRail({ lane, step }: { lane: SyncLane | null; step: SyncStepId }) {
  const heading = railHeadingFor(lane)
  const steps = railStepsForLane(lane)
  const state = railStateFor(lane, step)

  return (
    <aside className="relative z-10 flex flex-col overflow-hidden border-r border-(--zs-line) bg-[color-mix(in_srgb,var(--card)_55%,var(--background))] px-10 pt-10 pb-[34px] @max-[1023px]:overflow-visible @max-[1023px]:border-0 @max-[1023px]:bg-transparent @max-[1023px]:px-[22px] @max-[1023px]:pt-[18px] @max-[1023px]:pb-0">
      {/* Rail glow — desktop only; the collapsed surface uses the shell's. */}
      <div
        aria-hidden
        className="pointer-events-none absolute top-[-160px] left-[-180px] -z-10 size-[460px] rounded-full bg-(--zs-glow-faint) blur-[110px] @max-[1023px]:hidden"
      />

      <div className="mb-11 flex items-center @max-[1023px]:mb-5">
        <MarketingLink
          to="/"
          aria-label="ZeroSignal home"
          className="flex items-center text-foreground"
        >
          <ZeroSignalWordmark className="h-[22px] w-auto" />
        </MarketingLink>
      </div>

      {/* Heading — desktop only. Below the collapse each screen leads with its
          own step title, so a second lead-in would be two headings deep before
          any content. The two title phrases are nowrap so the line breaks only
          where the copy intends it to. */}
      <div className="mb-[34px] flex flex-col gap-3.5 @max-[1023px]:hidden">
        <span className="font-mono text-[11px] tracking-[0.22em] text-(--zs-accent) uppercase">
          Sync your chats
        </span>
        <h1 className="font-heading text-[30px] leading-[1.06] font-bold tracking-[-0.02em]">
          <span className="whitespace-nowrap">{heading.title[0]}</span>{' '}
          <span className="whitespace-nowrap">{heading.title[1]}</span>
        </h1>
        <p className="max-w-[250px] text-sm leading-[1.55] text-muted-foreground">{heading.sub}</p>
      </div>

      <RailMeter steps={steps} state={state} className="hidden @max-[1023px]:block" />

      <RailTimeline
        steps={steps}
        state={state}
        suppressLastPulse
        descriptionClassName="max-w-[230px]"
        className="@max-[1023px]:hidden"
      />
    </aside>
  )
}
