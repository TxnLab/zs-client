import { Toaster } from 'sonner'
import { useVersionCheck } from '../lib/version-check'

export function VersionToasterMount() {
  useVersionCheck()
  return (
    <Toaster
      position="bottom-right"
      toastOptions={{
        unstyled: true,
        classNames: {
          toast:
            'flex w-full items-center gap-4 rounded-4xl bg-popover p-4 pl-5 text-sm text-popover-foreground ring-1 ring-foreground/5 shadow-lg font-sans',
          content: 'flex min-w-0 flex-1 flex-col gap-0.5',
          title: 'text-sm font-medium leading-tight',
          description: 'text-sm leading-snug text-muted-foreground',
          actionButton:
            'inline-flex h-8 shrink-0 items-center justify-center rounded-4xl bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/80',
        },
      }}
    />
  )
}
