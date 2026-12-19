import { Button } from '@/components/ui/button'
import { providerById } from '../persistence/mirror/backends/s3/providers'
import type { S3FormValues } from '../persistence/mirror/backends/s3/setup'
import { checkRows, SyncChecks, type CheckFix } from './checks'
import type { BucketProbe } from './use-bucket-probe'

// Screen 7 — five checks, and passing them is connecting. There is no other
// button to find, which is why the run starts on its own from screen 6.

export function ChecksScreen({
  draft,
  probe,
  onFix,
}: {
  draft: S3FormValues
  probe: BucketProbe
  onFix: (fix: CheckFix) => void
}) {
  const { test, inFlight, connecting, error } = probe
  const failed = test !== null && !test.ok

  return (
    <>
      <p
        className="text-right font-mono text-[12.5px] text-muted-foreground"
        data-testid="sync-checks-context"
      >
        {draft.bucket} · {providerById(draft.providerId).label}
      </p>

      <SyncChecks rows={checkRows(test, inFlight)} onFix={onFix} />

      {error ? (
        <p role="alert" className="text-[12.5px] text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-3">
        {failed ? (
          <Button
            type="button"
            variant="outline"
            className="rounded-full"
            data-testid="sync-recheck"
            onClick={probe.recheck}
          >
            Run the checks again
          </Button>
        ) : null}
        <Button
          type="button"
          className="rounded-full @max-[1023px]:min-h-12 @max-[1023px]:w-full"
          disabled={test?.ok !== true || connecting}
          data-testid="sync-bucket-connect"
          onClick={() => void probe.connect()}
        >
          {connecting ? 'Connecting…' : 'Connect'}
        </Button>
      </div>
    </>
  )
}
