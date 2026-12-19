/**
 * The "Ready to move your account?" confirmation, built on the shared
 * AlertDialog primitive. Opening it is the commit point: confirming kicks off
 * the passkey ceremony + atomic sweep. The PRF-manager list is supplied by the
 * route from `suggestedPrfManagers()`.
 */
import {
  ArrowLeftRight,
  ArrowRight,
  Fingerprint,
  Lock,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react'

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

export function RecoveryConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
  managers,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
  managers: string
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className="gap-4 p-[26px] sm:max-w-[460px]">
        <AlertDialogHeader className="gap-4">
          <div className="flex items-center gap-[11px]">
            <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-[color-mix(in_srgb,var(--zs-accent)_12%,transparent)] text-(--zs-accent) [&_svg]:size-[19px]">
              <ShieldCheck />
            </span>
            <AlertDialogTitle className="font-heading text-[19px] font-bold tracking-[-0.015em]">
              Ready to move your account?
            </AlertDialogTitle>
          </div>
          <AlertDialogDescription className="text-[13.5px] leading-[1.6]">
            You&rsquo;ll be asked to create a{' '}
            <strong className="font-semibold text-foreground">new passkey</strong> &mdash; use a
            manager that supports PRF, such as {managers}.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="flex flex-col gap-[9px] rounded-xl border border-(--zs-line) p-4">
          <SummaryRow icon={Fingerprint}>A fresh passkey is minted on this device</SummaryRow>
          <SummaryRow icon={ArrowLeftRight}>Every asset moves to the new account</SummaryRow>
          <SummaryRow icon={Lock}>The old account is closed when it confirms</SummaryRow>
        </div>

        <p className="text-[12.5px] text-muted-foreground">
          This can&rsquo;t be undone once it confirms on-chain.
        </p>

        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => {
              e.preventDefault()
              onConfirm()
            }}
          >
            Continue
            <ArrowRight data-icon="inline-end" aria-hidden />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function SummaryRow({ icon: Icon, children }: { icon: LucideIcon; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2.5 text-[13px] text-[color-mix(in_srgb,var(--foreground)_85%,transparent)]">
      <Icon className="size-[15px] shrink-0 text-(--zs-accent)" aria-hidden />
      {children}
    </div>
  )
}
