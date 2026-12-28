// Settings → App accounts' Secrets, for a grant of the user's own: every
// secret it has, each shown again after a passkey check or stopped for good,
// and a new one made. Replacing a secret that got out is making the new one,
// putting it where the old one was, and stopping the old one.

import { Check, Copy } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard'

import { assertUserVerification } from '../../auth/webauthn'
import { agentToken } from '../agent-keys'
import { NO_MORE_SECRETS, newSecretCost, secretLine, secretName } from '../agent-row-copy'
import { AccountChangedError } from '../fund'
import { NO_LIMIT } from '../grant-plan'
import type { AgentGrant, AgentKeyRow } from '../grant-rows'
import {
  type GrantProgress,
  type StartSecretAddArgs,
  startSecretAdd,
  startSecretStop,
} from '../grant-runs'
import { ACCOUNT_CHANGED_COPY } from '../top-up-copy'
import {
  ErrorLine,
  type ExpiryChoice,
  ExpiryField,
  UsdField,
  expiryOf,
  limitOf,
} from './grant-fields'
import { SecretPanel } from './secret-panel'
import { shortAddress } from './shell'

/** The grant and session the dialog was opened with. */
export type SecretsSession = Omit<StartSecretAddArgs, 'limits' | 'onSecret' | 'verify'>

export interface SecretsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  session: SecretsSession | null
  /** The row's grant, as last read. */
  agent: AgentGrant | null
  progress: GrantProgress
  /** A run for the account is under way, or the rows are being read again. */
  busy: boolean
}

export function SecretsDialog({
  open,
  onOpenChange,
  title,
  session,
  agent,
  ...rest
}: SecretsDialogProps) {
  const up = open && session !== null && agent !== null
  return (
    <Dialog open={up} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-115"
        data-testid="secrets-dialog"
      >
        {/* Mounted afresh on each open, and gone with every secret it showed. */}
        {up ? (
          <SecretsBody
            title={title}
            session={session}
            agent={agent}
            onClose={() => onOpenChange(false)}
            {...rest}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function SecretsBody({
  title,
  session,
  agent,
  progress,
  busy,
  onClose,
}: Pick<SecretsDialogProps, 'title' | 'progress' | 'busy'> & {
  session: SecretsSession
  agent: AgentGrant
  onClose: () => void
}) {
  const [opened] = useState(session)
  /** The one secret on screen: showing another replaces it. */
  const [shown, setShown] = useState<{ name: string; token: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [stopping, setStopping] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  // What an earlier run on this grant left is not this dialog's to say.
  const [ran, setRan] = useState(false)
  // One passkey prompt at a time, and none that answers into a closed dialog.
  const asking = useRef(false)
  const gone = useRef(false)
  useEffect(() => {
    gone.current = false
    return () => {
      gone.current = true
    }
  }, [])

  const verify = () => assertUserVerification(opened.credentialId)
  const show = async (key: AgentKeyRow) => {
    if (key.index === null || asking.current) return
    asking.current = true
    setError(null)
    setShown(null)
    try {
      try {
        await verify()
      } catch {
        if (!gone.current) setError('Your passkey is needed to show a secret.')
        return
      }
      const token = await agentToken(opened.client, opened.grantId, key.index, key.agent)
      if (!gone.current) setShown({ name: secretName(key), token })
    } catch (err) {
      if (gone.current) return
      setError(
        err instanceof AccountChangedError
          ? ACCOUNT_CHANGED_COPY
          : 'Could not show the secret. Try again.',
      )
    } finally {
      asking.current = false
    }
  }

  const stop = (key: AgentKeyRow) => {
    setStopping(null)
    setShown(null)
    setError(null)
    setRan(true)
    startSecretStop({ ...opened, agent: key.agent })
  }

  const working = ran && progress.kind === 'working' ? progress.label : null
  const failure = ran && progress.kind === 'failed' ? progress.message : null
  const done = ran && progress.kind === 'finished' ? progress.message : null
  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-all">{title}: secrets</DialogTitle>
        <DialogDescription>
          Each one can spend this grant, up to its own limits. Give every agent its own, so you can
          stop one without the others.
        </DialogDescription>
      </DialogHeader>
      {agent.keys.length > 0 ? (
        <ul className="border-border divide-border flex flex-col divide-y rounded-[18px] border">
          {agent.keys.map((key) => {
            const name = secretName(key)
            return (
              <li key={key.agent} className="flex flex-col gap-2 px-4 py-3 text-sm">
                <div className="flex flex-col gap-0.5">
                  <span className="font-medium">{name}</span>
                  <span className="text-muted-foreground text-[12.5px] leading-4.5 tabular-nums">
                    {secretLine(key, agent)}
                  </span>
                  <SecretAddress address={key.agent} />
                </div>
                {key.state === 'revoked' ? null : stopping === key.agent ? (
                  <div className="flex flex-col gap-2">
                    <p className="text-[12.5px] leading-4.5">
                      Whatever uses {name} stops working at once. This can’t be undone.
                    </p>
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setStopping(null)}
                      >
                        Cancel
                      </Button>
                      <Button type="button" size="sm" disabled={busy} onClick={() => stop(key)}>
                        Stop it
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    {key.index !== null ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Show ${name}`}
                        onClick={() => void show(key)}
                      >
                        Show
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`Stop ${name}`}
                      disabled={busy}
                      onClick={() => setStopping(key.agent)}
                    >
                      Stop
                    </Button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      ) : null}
      {error ? <ErrorLine urgent>{error}</ErrorLine> : null}
      {failure ? <ErrorLine urgent>{failure}</ErrorLine> : null}
      {(working ?? done) ? (
        <p role="status" className="text-muted-foreground text-[12.5px]">
          {working ?? done}
        </p>
      ) : null}
      {shown ? <SecretPanel token={shown.token} label={shown.name} /> : null}
      {adding && agent.nextKey !== null ? (
        <NewSecretForm
          disabled={busy}
          onCancel={() => setAdding(false)}
          onCreate={(limits) => {
            setAdding(false)
            setShown(null)
            setError(null)
            setRan(true)
            startSecretAdd({
              ...opened,
              limits,
              verify,
              onSecret: ({ token }) => setShown({ name: 'New secret', token }),
            })
          }}
        />
      ) : null}
      <DialogFooter>
        {agent.nextKey === null ? (
          <p className="text-muted-foreground mr-auto self-center text-[12.5px]">
            {NO_MORE_SECRETS}
          </p>
        ) : !adding ? (
          <Button
            type="button"
            variant="outline"
            className="sm:mr-auto"
            disabled={busy}
            onClick={() => setAdding(true)}
          >
            New secret
          </Button>
        ) : null}
        <Button type="button" onClick={onClose}>
          Done
        </Button>
      </DialogFooter>
    </>
  )
}

/**
 * The address a secret has on chain. zs-proxy lists a grant's keys by it and
 * takes it whole to change one, and it is all that tells apart two secrets made
 * with another tool.
 */
function SecretAddress({ address }: { address: string }) {
  const { copied, copy } = useCopyToClipboard(address)
  const short = shortAddress(address)
  return (
    <span className="text-muted-foreground flex items-center gap-1 text-[12.5px] leading-4.5">
      Address {short}
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={copied ? `Copied address ${short}` : `Copy address ${short}`}
        onClick={() => void copy()}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </Button>
    </span>
  )
}

function NewSecretForm({
  disabled,
  onCancel,
  onCreate,
}: {
  disabled: boolean
  onCancel: () => void
  onCreate: (limits: StartSecretAddArgs['limits']) => void
}) {
  const id = useId()
  const [expiry, setExpiry] = useState<ExpiryChoice>('never')
  const [daily, setDaily] = useState('')
  const [total, setTotal] = useState('')
  const dailyLimit = limitOf(daily)
  const totalLimit = limitOf(total)
  const create = () => {
    if (dailyLimit === null || totalLimit === null || disabled) return
    onCreate({ expiresAt: expiryOf(expiry, NO_LIMIT, Date.now()), dailyLimit, totalLimit })
  }
  return (
    <form
      aria-label="New secret"
      className="border-border flex flex-col gap-4 rounded-[18px] border px-4 py-3.5"
      onSubmit={(e) => {
        e.preventDefault()
        create()
      }}
    >
      <p className="text-muted-foreground text-[12.5px] leading-4.5">
        The grant’s own limits hold for every secret. These are for this one, on top.
      </p>
      <div className="flex flex-wrap gap-4">
        <UsdField
          id={`${id}-daily`}
          label="Daily limit"
          value={daily}
          onChange={setDaily}
          invalid={dailyLimit === null}
          placeholder="None"
        />
        <UsdField
          id={`${id}-total`}
          label="Limit in all"
          value={total}
          onChange={setTotal}
          invalid={totalLimit === null}
          placeholder="None"
        />
      </div>
      <ExpiryField id={`${id}-expiry`} label="Ends" value={expiry} onChange={setExpiry} />
      <p className="text-muted-foreground text-[12.5px] leading-4.5">{newSecretCost()}</p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={disabled || dailyLimit === null || totalLimit === null}
        >
          Make secret
        </Button>
      </div>
    </form>
  )
}
