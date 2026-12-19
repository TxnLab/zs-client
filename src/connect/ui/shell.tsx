import { ZeroSignalWordmark } from '@/components/zerosignal-logo'
import { ProfileAvatar } from '../../chat/profile-avatar'

// The popup's frame and the ways it names things, shared by its pages. The
// frame is the window's full height: a header, a body that scrolls, and a
// footer that stays put, so Approve and Cancel are on screen however long the
// sheet gets (its Details open past a 640-high window).

export function Shell({
  account,
  footer,
  children,
}: {
  /** The signed-in account, for the header; omitted when there is none. */
  account?: string | null
  footer?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="bg-background text-foreground flex h-dvh flex-col text-sm">
      <header className="flex h-13 shrink-0 items-center justify-between border-b border-(--zs-line-2) px-5">
        <ZeroSignalWordmark className="text-foreground h-5 w-auto" />
        {account ? (
          <span className="text-muted-foreground flex items-center gap-2 font-mono text-xs">
            {/* The same picture the chat's profile menu draws for this
                account, so the user can tell at a glance which of their
                accounts the window is signed in to. */}
            <span aria-hidden="true" className="flex">
              <ProfileAvatar address={account} className="size-4.5 shrink-0" />
            </span>
            <span>
              <span className="sr-only">Your account </span>
              {shortAddress(account)}
            </span>
          </span>
        ) : null}
      </header>
      <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col px-6 pt-5.5 pb-5">
          {children}
        </div>
      </main>
      {footer ? (
        <footer className="shrink-0 border-t border-(--zs-line-2)">
          <div className="mx-auto w-full max-w-md px-5 pt-4 pb-5">{footer}</div>
        </footer>
      ) : null}
    </div>
  )
}

/** The app asking: its domain, the only identity that is checked, first. */
export function AppIdentity({
  origin,
  appName,
  children,
}: {
  origin: string
  appName: string | null
  children: React.ReactNode
}) {
  return (
    <section aria-label="The app asking" className="flex flex-col items-center text-center">
      <h1 className="text-[22px] leading-7 font-bold tracking-tight wrap-anywhere">
        {hostOf(origin)}
      </h1>
      {appName ? (
        <p className="text-muted-foreground mt-0.5 text-[13px] leading-4.5">
          Calls itself “{appName}”
        </p>
      ) : null}
      <p className="text-foreground/85 mt-2.5 text-sm leading-5">{children}</p>
    </section>
  )
}

/** A screen with nothing left to decide: a dead end, or how it ended. */
export function Outcome({
  icon,
  accent = false,
  title,
  children,
}: {
  icon: React.ReactNode
  accent?: boolean
  title: string
  children?: React.ReactNode
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-2 pb-6 text-center">
      <div
        className={
          accent
            ? 'grid size-14 place-items-center rounded-full border border-(--zs-accent)/50 text-(--zs-accent)'
            : 'border-border text-muted-foreground grid size-14 place-items-center rounded-full border'
        }
      >
        {icon}
      </div>
      <h1 className="mt-4.5 text-[23px] leading-7 font-bold tracking-tight">{title}</h1>
      {children}
    </div>
  )
}

/** The footer of an Outcome: what happens to the window now. */
export function OutcomeFooter({ closes }: { closes: boolean }) {
  return (
    <p
      role={closes ? 'status' : undefined}
      className="text-muted-foreground text-center text-[12.5px] leading-4.5"
    >
      {closes ? 'This window closes by itself.' : 'You can close this window.'}
    </p>
  )
}

export function Origin({ origin }: { origin: string }) {
  return <span className="font-medium break-all">{hostOf(origin)}</span>
}

export function hostOf(origin: string): string {
  return origin.replace(/^https:\/\//, '')
}

export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}
