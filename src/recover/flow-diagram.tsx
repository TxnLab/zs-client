/**
 * The minting / sweeping status topology: three fixed waypoints (Old account →
 * Atomic sweep → New passkey) joined by hairline wires. These are waypoints,
 * not a progress timeline — every node keeps its own icon. The node currently
 * being worked gets a cyan border + pulsing ring; during the sweep a single
 * packet travels left → right across the two wires in sequence.
 */
import { Fragment } from 'react'
import { ArrowLeftRight, Fingerprint, KeyRound } from 'lucide-react'

import { cn } from '@/lib/utils'

const NODES = [
  { icon: KeyRound, label: 'Old account' },
  { icon: ArrowLeftRight, label: 'Atomic sweep' },
  { icon: Fingerprint, label: 'New passkey' },
] as const

export function FlowDiagram({ stage }: { stage: 'minting' | 'sweeping' }) {
  const sweeping = stage === 'sweeping'
  // minting → the New passkey node is active; sweeping → the Atomic sweep node.
  const activeIndex = sweeping ? 1 : 2

  return (
    <div className="flex w-full max-w-[440px] items-start justify-center @max-[1023px]:max-w-full">
      {NODES.map((node, i) => {
        const Icon = node.icon
        const active = i === activeIndex
        return (
          <Fragment key={node.label}>
            {i > 0 && <Wire run={sweeping} index={i} />}
            <div className="flex w-[116px] shrink-0 flex-col items-center gap-[11px] @max-[1023px]:w-24">
              <div
                className={cn(
                  'grid size-12 place-items-center rounded-[13px] border-[1.5px] bg-card transition-colors duration-300 [&_svg]:size-[22px] @max-[1023px]:size-11',
                  active
                    ? 'rx-node-pulse border-primary text-primary'
                    : 'border-(--zs-line) text-muted-foreground',
                )}
              >
                <Icon />
              </div>
              <span
                className={cn(
                  'text-center font-mono text-[10.5px] tracking-[0.08em] uppercase @max-[1023px]:text-[9.5px]',
                  active ? 'text-foreground' : 'text-muted-foreground',
                )}
              >
                {node.label}
              </span>
            </div>
          </Fragment>
        )
      })}
    </div>
  )
}

function Wire({ run, index }: { run: boolean; index: number }) {
  return (
    <div className="relative mt-[23px] h-0.5 flex-1 overflow-hidden rounded-[2px] bg-(--zs-line)">
      <span
        className={cn(
          'absolute top-0 left-[-26%] h-full w-[26%] bg-[linear-gradient(90deg,transparent,var(--primary),transparent)] opacity-0',
          run && (index === 1 ? 'rx-packet-1' : 'rx-packet-2'),
        )}
      />
    </div>
  )
}
